"use strict";
const crypto = require("node:crypto");
const { promisify } = require("node:util");
const { fault } = require("./state.cjs");
const scrypt = promisify(crypto.scrypt);
const params = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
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
class AdminAuth {
  constructor(
    material,
    { clock = Date.now, sessionTtlMs = 1800000, maxSessions = 128,
      maxFailures = 256, limiter = { inflight: 0 } } = {},
  ) {
    this.material = validateHash(material);
    this.clock = clock;
    this.ttl = sessionTtlMs;
    this.maxSessions = maxSessions;
    this.maxFailures = maxFailures;
    this.limiter = limiter;
    this.sessions = new Map();
    this.failures = new Map();
    this.globalFailures = [];
    this.inflight = 0;
    this.epoch = 0;
    this.blocked = false;
  }
  invalidate(material) {
    this.epoch++;
    this.sessions.clear();
    if (material) this.material = validateHash(material);
    else this.blocked = true;
    // Failure budgets deliberately survive rotations and write failures.
  }
  prune() {
    const now = this.clock();
    for (const [key, s] of this.sessions)
      if (now >= s.expires) this.sessions.delete(key);
    for (const [key, s] of this.failures)
      if (now - s.at >= 60000) this.failures.delete(key);
    this.globalFailures = this.globalFailures.filter((at) => now - at < 60000);
  }
  async verifyPassword(password, remote, expectedEpoch = this.epoch) {
    if (this.blocked) throw fault("ADMIN_AUTH_WRITE_FAILED");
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
    this.prune();
    while (this.sessions.size >= this.maxSessions)
      this.sessions.delete(this.sessions.keys().next().value);
    const id = crypto.randomBytes(32).toString("hex"),
      csrf = crypto.randomBytes(32).toString("hex");
    this.sessions.set(id, { csrf, expires: this.clock() + this.ttl });
    return { id, csrf };
  }
  get(id) {
    this.prune();
    return this.blocked ? undefined : this.sessions.get(id);
  }
  logout(id) {
    this.sessions.delete(id);
  }
}
module.exports = { AdminAuth, hashPassword, validateHash };
