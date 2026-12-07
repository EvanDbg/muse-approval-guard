"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { promisify } = require("node:util");
const { atomicJSON, fault } = require("./state.cjs");
const scrypt = promisify(crypto.scrypt);
const params = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const YEAR_MS = 365 * 24 * 60 * 60 * 1000;
const SLIDE_PERSIST_INTERVAL_MS = 60 * 60 * 1000;

function validateHash(a) {
  if (
    !a ||
    a.version !== 1 ||
    a.algorithm !== "scrypt" ||
    a.N !== params.N ||
    a.r !== 8 ||
    a.p !== 1 ||
    typeof a.salt !== "string" ||
    !/^[a-f0-9]{64}$/.test(a.salt) ||
    typeof a.hash !== "string" ||
    !/^[a-f0-9]{64}$/.test(a.hash) ||
    Object.keys(a).some(
      (k) =>
        !["version", "algorithm", "N", "r", "p", "salt", "hash"].includes(k),
    )
  )
    throw fault("ADMIN_AUTH_INVALID");
  return a;
}

function fingerprint(material) {
  return crypto
    .createHash("sha256")
    .update(`${material.salt}:${material.hash}`)
    .digest("hex");
}

async function hashPassword(password) {
  if (
    typeof password !== "string" ||
    !password ||
    Buffer.byteLength(password) > 1024
  )
    throw fault("ADMIN_AUTH_INVALID");
  const salt = crypto.randomBytes(32);
  const hash = await scrypt(password, salt, 32, params);
  return {
    version: 1,
    algorithm: "scrypt",
    N: params.N,
    r: 8,
    p: 1,
    salt: salt.toString("hex"),
    hash: hash.toString("hex"),
  };
}

class AdminSessionStore {
  constructor(file) {
    this.file = typeof file === "string" && file ? path.resolve(file) : null;
    this.doc = { version: 1, credentialFingerprint: "", authorities: {} };
    if (this.file && fs.existsSync(this.file)) {
      try {
        const st = fs.lstatSync(this.file);
        if (st.isFile() && !st.isSymbolicLink() && st.size <= 262144) {
          const parsed = JSON.parse(fs.readFileSync(this.file, "utf8"));
          if (
            parsed &&
            parsed.version === 1 &&
            typeof parsed.credentialFingerprint === "string" &&
            parsed.authorities &&
            typeof parsed.authorities === "object" &&
            !Array.isArray(parsed.authorities)
          ) {
            this.doc = parsed;
          }
        }
      } catch {
        this.doc = { version: 1, credentialFingerprint: "", authorities: {} };
      }
    }
  }
  load(authorityKey, materialFingerprint, now, maxSessions) {
    if (!this.file || !authorityKey || this.doc.credentialFingerprint !== materialFingerprint)
      return [];
    const list = this.doc.authorities[authorityKey];
    if (!Array.isArray(list)) return [];
    return list
      .filter(
        (x) =>
          x &&
          typeof x.id === "string" &&
          /^[a-f0-9]{64}$/.test(x.id) &&
          typeof x.csrf === "string" &&
          /^[a-f0-9]{64}$/.test(x.csrf) &&
          typeof x.expires === "number" &&
          Number.isFinite(x.expires) &&
          x.expires > now,
      )
      .slice(-maxSessions);
  }
  save(authorityKey, materialFingerprint, sessionsMap) {
    if (!this.file || !authorityKey) return;
    if (this.doc.credentialFingerprint !== materialFingerprint) {
      this.doc = { version: 1, credentialFingerprint: materialFingerprint, authorities: {} };
    }
    this.doc.authorities[authorityKey] = [...sessionsMap.entries()].map(([id, s]) => ({
      id,
      csrf: s.csrf,
      expires: s.expires,
      renewedAt: s.renewedAt || 0,
    }));
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      atomicJSON(this.file, this.doc);
    } catch {
      // Session persistence failure degrades gracefully to in-memory without blocking admin ops.
    }
  }
  clearAll(materialFingerprint = "") {
    if (!this.file) return;
    this.doc = { version: 1, credentialFingerprint: materialFingerprint, authorities: {} };
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      atomicJSON(this.file, this.doc);
    } catch {}
  }
}

class AdminAuth {
  constructor(
    material,
    {
      clock = Date.now,
      sessionTtlMs = YEAR_MS,
      maxSessions = 128,
      maxFailures = 256,
      limiter = { inflight: 0 },
      sessionStore = null,
      authorityKey = "",
      allowSetup = false,
    } = {},
  ) {
    this.material = material === null && allowSetup ? null : validateHash(material);
    this.clock = clock;
    this.ttl = sessionTtlMs;
    this.maxSessions = maxSessions;
    this.maxFailures = maxFailures;
    this.limiter = limiter;
    this.sessionStore = sessionStore;
    this.authorityKey = authorityKey;
    this.sessions = new Map();
    this.failures = new Map();
    this.globalFailures = [];
    this.inflight = 0;
    this.epoch = 0;
    this.blocked = false;
    if (this.material && this.sessionStore && this.authorityKey) {
      const loaded = this.sessionStore.load(
        this.authorityKey,
        fingerprint(this.material),
        this.clock(),
        this.maxSessions,
      );
      for (const entry of loaded) {
        this.sessions.set(entry.id, {
          csrf: entry.csrf,
          expires: entry.expires,
          renewedAt: entry.renewedAt || this.clock(),
          cookieNeedsRefresh: false,
        });
      }
    }
  }
  get setupRequired() {
    return this.material === null && !this.blocked;
  }
  #persist() {
    if (this.material && this.sessionStore && this.authorityKey && !this.blocked) {
      this.sessionStore.save(this.authorityKey, fingerprint(this.material), this.sessions);
    }
  }
  createSession() {
    if (this.blocked || !this.material) throw fault("UNAUTHORIZED");
    this.prune();
    while (this.sessions.size >= this.maxSessions)
      this.sessions.delete(this.sessions.keys().next().value);
    const now = this.clock();
    const id = crypto.randomBytes(32).toString("hex"),
      csrf = crypto.randomBytes(32).toString("hex");
    this.sessions.set(id, {
      csrf,
      expires: now + this.ttl,
      renewedAt: now,
      cookieNeedsRefresh: false,
    });
    this.#persist();
    return { id, csrf };
  }
  invalidate(material) {
    this.epoch++;
    this.sessions.clear();
    if (material) {
      this.material = validateHash(material);
      this.sessionStore?.clearAll(fingerprint(this.material));
    } else {
      this.blocked = true;
      this.sessionStore?.clearAll("");
    }
    // Failure budgets deliberately survive rotations and write failures.
  }
  prune() {
    const now = this.clock();
    let removed = false;
    for (const [key, s] of this.sessions) {
      if (now >= s.expires) {
        this.sessions.delete(key);
        removed = true;
      }
    }
    if (removed) this.#persist();
    for (const [key, s] of this.failures)
      if (now - s.at >= 60000) this.failures.delete(key);
    this.globalFailures = this.globalFailures.filter((at) => now - at < 60000);
  }
  async verifyPassword(password, remote, expectedEpoch = this.epoch) {
    if (this.blocked) throw fault("ADMIN_AUTH_WRITE_FAILED");
    if (!this.material) throw fault("SETUP_REQUIRED");
    if (expectedEpoch !== this.epoch) throw fault("UNAUTHORIZED");
    const material = this.material;
    this.prune();
    if (
      this.limiter.inflight >= 2 ||
      (this.failures.get(remote)?.count || 0) >= 5 ||
      this.globalFailures.length >= 20
    )
      throw fault("RATE_LIMIT");
    this.inflight++;
    this.limiter.inflight++;
    try {
      const valid =
        typeof password === "string" &&
        password.length > 0 &&
        Buffer.byteLength(password) <= 1024;
      const derived = await scrypt(
        valid ? password : "invalid-empty-input",
        Buffer.from(material.salt, "hex"),
        32,
        params,
      );
      const matches = crypto.timingSafeEqual(
        derived,
        Buffer.from(material.hash, "hex"),
      );
      derived.fill(0);
      if (this.blocked || expectedEpoch !== this.epoch || material !== this.material)
        throw fault("UNAUTHORIZED");
      if (!valid || !matches) {
        if (!this.failures.has(remote) && this.failures.size >= this.maxFailures)
          this.failures.delete(this.failures.keys().next().value);
        const previous = this.failures.get(remote);
        this.failures.set(remote, {
          at: previous?.at ?? this.clock(),
          count: (previous?.count || 0) + 1,
        });
        this.globalFailures.push(this.clock());
        throw fault("UNAUTHORIZED");
      }
      return expectedEpoch;
    } finally {
      this.inflight--;
      this.limiter.inflight--;
    }
  }
  async login(password, remote, expectedEpoch = this.epoch) {
    await this.verifyPassword(password, remote, expectedEpoch);
    if (this.blocked || expectedEpoch !== this.epoch) throw fault("UNAUTHORIZED");
    this.failures.delete(remote);
    return this.createSession();
  }
  get(id) {
    this.prune();
    if (this.blocked || !this.material) return undefined;
    const s = this.sessions.get(id);
    if (!s) return undefined;
    // Sliding session expiration: extend TTL on active access
    const now = this.clock();
    s.expires = now + this.ttl;
    if (now - (s.renewedAt || 0) >= SLIDE_PERSIST_INTERVAL_MS) {
      s.renewedAt = now;
      s.cookieNeedsRefresh = true;
      this.#persist();
    }
    return s;
  }
  logout(id) {
    if (this.sessions.delete(id)) this.#persist();
  }
}

module.exports = { AdminAuth, AdminSessionStore, hashPassword, validateHash, YEAR_MS };
