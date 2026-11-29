"use strict";
const fs = require("node:fs");
const crypto = require("node:crypto");
const { fault, readJSON } = require("./state.cjs");

function validateTokenMaterial(m) {
  if (
    !m ||
    m.version !== 1 ||
    m.algorithm !== "sha256" ||
    typeof m.salt !== "string" ||
    !/^[a-f0-9]{64}$/.test(m.salt) ||
    typeof m.hash !== "string" ||
    !/^[a-f0-9]{64}$/.test(m.hash) ||
    Object.keys(m).some((k) => !["version", "algorithm", "salt", "hash"].includes(k))
  ) {
    throw fault("AGENT_AUTH_INVALID");
  }
  return m;
}

function hashAgentToken(token) {
  if (typeof token !== "string" || token.length < 24 || Buffer.byteLength(token) > 512) {
    throw fault("AGENT_AUTH_INVALID");
  }
  const salt = crypto.randomBytes(32).toString("hex");
  const hash = crypto
    .createHash("sha256")
    .update(`${salt}:${token}`)
    .digest("hex");
  return { version: 1, algorithm: "sha256", salt, hash };
}

function generateAgentToken() {
  return `mag_${crypto.randomBytes(32).toString("hex")}`;
}

function loadTokenFile(file) {
  if (!file || typeof file !== "string") return null;
  if (!fs.existsSync(file)) return null;
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.isSymbolicLink() || st.size > 4096) {
    throw fault("AGENT_AUTH_INVALID");
  }
  return validateTokenMaterial(readJSON(file));
}

class AgentAuth {
  constructor(material, { clock = Date.now, maxFailures = 256 } = {}) {
    this.material = validateTokenMaterial(material);
    this.clock = clock;
    this.maxFailures = maxFailures;
    this.failures = new Map();
    this.globalFailures = [];
    this.readTimes = [];
    this.writeTimes = [];
  }

  prune() {
    const now = this.clock();
    for (const [k, v] of this.failures) {
      if (now - v.at >= 60000) this.failures.delete(k);
    }
    this.globalFailures = this.globalFailures.filter((at) => now - at < 60000);
    this.readTimes = this.readTimes.filter((at) => now - at < 60000);
    this.writeTimes = this.writeTimes.filter((at) => now - at < 60000);
  }

  verify(authHeader, remote = "unknown") {
    this.prune();
    if (
      (this.failures.get(remote)?.count || 0) >= 10 ||
      this.globalFailures.length >= 40
    ) {
      throw fault("RATE_LIMIT");
    }
    let token = "";
    if (typeof authHeader === "string") {
      const m = /^Bearer\s+([^\s]+)$/.exec(authHeader.trim());
      if (m) token = m[1];
    }
    const validFormat = token.length >= 24 && Buffer.byteLength(token) <= 512;
    const derived = crypto
      .createHash("sha256")
      .update(`${this.material.salt}:${validFormat ? token : "invalid-agent-token"}`)
      .digest();
    const expected = Buffer.from(this.material.hash, "hex");
    const matches = crypto.timingSafeEqual(derived, expected);
    derived.fill(0);
    if (!validFormat || !matches) {
      if (!this.failures.has(remote) && this.failures.size >= this.maxFailures) {
        this.failures.delete(this.failures.keys().next().value);
      }
      const prev = this.failures.get(remote);
      this.failures.set(remote, {
        at: prev?.at ?? this.clock(),
        count: (prev?.count || 0) + 1,
      });
      this.globalFailures.push(this.clock());
      throw fault("UNAUTHORIZED");
    }
    return true;
  }

  budget(kind = "read") {
    this.prune();
    const now = this.clock();
    if (kind === "write") {
      if (this.writeTimes.length >= 60) throw fault("RATE_LIMIT");
      this.writeTimes.push(now);
    } else {
      if (this.readTimes.length >= 180) throw fault("RATE_LIMIT");
      this.readTimes.push(now);
    }
  }
}

module.exports = {
  AgentAuth,
  validateTokenMaterial,
  hashAgentToken,
  generateAgentToken,
  loadTokenFile,
};
