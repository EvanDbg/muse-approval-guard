"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { atomicJSON, readJSON, fault } = require("./state.cjs");
const { credentialsValid } = require("./auth.cjs");

function maskEmail(email) {
  if (typeof email !== "string" || !email.includes("@")) return null;
  const [local, domain] = email.split("@");
  if (!local || !domain) return null;
  if (local.length <= 2) return `${local[0]}***@${domain}`;
  if (local.length <= 4) return `${local.slice(0, 1)}***${local.slice(-1)}@${domain}`;
  return `${local.slice(0, 2)}***${local.slice(-2)}@${domain}`;
}

class AccountCredentials {
  constructor(dataDir, { clock = Date.now } = {}) {
    this.file = dataDir ? path.join(dataDir, "muse-credentials.json") : null;
    this.clock = clock;
    this.data = null;
    if (this.file && fs.existsSync(this.file)) {
      try {
        const st = fs.lstatSync(this.file);
        if (!st.isFile() || st.isSymbolicLink() || st.size > 16384) throw fault("STATE_CORRUPT");
        const raw = readJSON(this.file);
        if (
          raw &&
          raw.version === 1 &&
          credentialsValid(raw) &&
          typeof raw.autoRelogin === "boolean"
        ) {
          this.data = {
            version: 1,
            email: raw.email,
            password: raw.password,
            autoRelogin: raw.autoRelogin,
            updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : null,
            lastLoginAt: Number.isFinite(raw.lastLoginAt) ? raw.lastLoginAt : null,
            lastLoginError: typeof raw.lastLoginError === "string" ? raw.lastLoginError : null,
          };
        }
      } catch {
        this.data = null;
      }
    }
  }

  #save() {
    if (!this.file || !this.data) return;
    atomicJSON(this.file, this.data);
  }

  configured() {
    return Boolean(this.data && credentialsValid(this.data));
  }

  canAutoRelogin() {
    return this.configured() && this.data.autoRelogin === true;
  }

  get() {
    if (!this.configured()) return null;
    return { email: this.data.email, password: this.data.password };
  }

  save({ email, password, autoRelogin = true }) {
    const cleanEmail = typeof email === "string" ? email.trim() : "";
    const cred = { email: cleanEmail, password };
    if (!credentialsValid(cred)) throw fault("CREDENTIALS_INVALID");
    const now = this.clock();
    this.data = {
      version: 1,
      email: cleanEmail,
      password,
      autoRelogin: Boolean(autoRelogin),
      updatedAt: now,
      lastLoginAt: this.data?.lastLoginAt ?? null,
      lastLoginError: null,
    };
    this.#save();
  }

  setAutoRelogin(enabled) {
    if (!this.configured()) throw fault("NO_CREDENTIALS");
    this.data = { ...this.data, autoRelogin: Boolean(enabled), updatedAt: this.clock() };
    this.#save();
  }

  recordSuccess(at = this.clock()) {
    if (!this.configured()) return;
    this.data = { ...this.data, lastLoginAt: at, lastLoginError: null };
    try { this.#save(); } catch {}
  }

  recordFailure(code) {
    if (!this.configured()) return;
    this.data = {
      ...this.data,
      lastLoginError: typeof code === "string" && /^[A-Z0-9_]{1,64}$/.test(code) ? code : "LOGIN_FAILED",
    };
    try { this.#save(); } catch {}
  }

  clear() {
    this.data = null;
    if (this.file && fs.existsSync(this.file)) {
      fs.unlinkSync(this.file);
    }
  }

  publicStatus() {
    if (!this.configured()) {
      return {
        configured: false,
        emailMasked: null,
        autoRelogin: false,
        updatedAt: null,
        lastLoginAt: null,
        lastLoginError: null,
      };
    }
    return {
      configured: true,
      emailMasked: maskEmail(this.data.email),
      autoRelogin: this.data.autoRelogin === true,
      updatedAt: this.data.updatedAt,
      lastLoginAt: this.data.lastLoginAt,
      lastLoginError: this.data.lastLoginError,
    };
  }
}

module.exports = { AccountCredentials, maskEmail };
