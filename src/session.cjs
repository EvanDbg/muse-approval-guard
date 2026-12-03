"use strict";
const fs = require("node:fs"), path = require("node:path");
const { atomicJSON, readJSON, fault } = require("./state.cjs");
const { mintToken } = require("./transport.cjs");
const { LoginGuard } = require("./auth.cjs");
const storageError = e => ["STATE_WRITE_FAILED", "STATE_INVALID", "STATE_CORRUPT"].includes(e?.code) || /^ARCHIVE_/.test(e?.code || "");
const touchCodes = new Set(["HTTP_401", "HTTP_403", "HTTP_429", "RATE_LIMIT", "CAPTCHA", "NO_MATCH", "NO_SESSION", "LOGIN_TERMINAL", "LOGIN_BREAKER", "LOGIN_OTP_UNCERTAIN", "HTTP_NETWORK", "TIMEOUT", "TOKEN_SCHEMA", "COOKIES_INVALID", "STATE_WRITE_FAILED"]);
class Session {
  constructor({dataDir, config, store, clock = Date.now, onStorageFault = () => {}, mint = mintToken, relogin = null}) {
    Object.assign(this, {config, store, clock, onStorageFault, mint, relogin});
    this.file = path.join(dataDir, "session-state.json");
    this.state = fs.existsSync(this.file) ? readJSON(this.file) : {
      lastTokenMint: null, lastCookieRotation: null, lastTouch: null,
      nextTouchAt: null, lastTouchError: null, touchFailures: 0,
    };
    const s = this.state;
    if (!s || Object.keys(s).some(k => !["lastTokenMint", "lastCookieRotation", "lastTouch", "nextTouchAt", "lastTouchError", "touchFailures"].includes(k)) || ["lastTokenMint", "lastCookieRotation", "lastTouch", "nextTouchAt"].some(k => s[k] !== null && (!Number.isSafeInteger(s[k]) || s[k] < 0)) ||
        !Number.isSafeInteger(s.touchFailures) || s.touchFailures < 0 || (s.lastTouchError !== null && !touchCodes.has(s.lastTouchError) && s.lastTouchError !== "TOUCH_FAILED")) throw fault("STATE_CORRUPT");
    // Restart/pause never catches up missed intervals with a burst.
    this.update({ nextTouchAt: null });
  }
  update(fields) {
    const next = {...this.state, ...fields};
    try { atomicJSON(this.file, next); }
    catch (e) { this.failed = true; this.onStorageFault(); throw e; }
    this.state = next;
  }
  status() { return {enabled: this.config.sessionTouchEnabled === true, intervalMs: this.config.sessionTouchIntervalMs || 300000, ...this.state}; }
  cookies(jar) {
    const value = () => { try { return jar.header(); } catch (e) { if (e.code === "NO_SESSION") return null; throw e; } };
    return {
      header: () => jar.header(),
      rotate: sets => {
        const before = value();
        try { jar.rotate(sets); if (value() !== before) this.update({lastCookieRotation: this.clock()}); }
        catch (e) { if (storageError(e)) { this.failed = true; this.onStorageFault(); } throw e; }
      },
      onTokenMint: () => this.update({lastTokenMint: this.clock()}),
    };
  }
  suspend() { if (this.state.nextTouchAt !== null) this.update({nextTouchAt: null}); }
  schedule() { if (this.state.nextTouchAt === null) this.update({nextTouchAt: this.clock() + this.status().intervalMs}); }
  close() { this.stopped = true; }
  async touch(vm, jar) {
    if (this.failed) throw fault("STATE_WRITE_FAILED");
    if (this.stopped || this.store.state.paused || this.store.state.login.terminal) return;
    this.update({lastTouch: this.clock()});
    try {
      const wrapped = this.cookies(jar);
      try {
        await this.mint(vm, wrapped, this.config.timeoutMs);
      } catch (firstErr) {
        if (
          typeof this.relogin === "function" &&
          ["HTTP_401", "NO_SESSION"].includes(firstErr?.code) &&
          !this.stopped &&
          !this.store.state.paused &&
          !this.store.state.login.terminal
        ) {
          const recovered = await this.relogin(wrapped);
          if (recovered) {
            await this.mint(vm, wrapped, this.config.timeoutMs);
          } else {
            throw firstErr;
          }
        } else {
          throw firstErr;
        }
      }
      this.update({touchFailures: 0, lastTouchError: null, nextTouchAt: this.stopped || this.store.state.paused ? null : this.clock() + this.status().intervalMs});
    } catch (e) {
      if (storageError(e)) { this.failed = true; this.onStorageFault(); throw e; }
      const terminal = ["HTTP_401", "HTTP_403", "HTTP_429", "RATE_LIMIT", "CAPTCHA", "NO_MATCH"].includes(e.code);
      if (terminal) {
        try { new LoginGuard(this.store, this.clock).stop(e.code); }
        catch (failure) { this.failed = true; this.onStorageFault(); throw failure; }
      }
      const failures = Math.min(Number.MAX_SAFE_INTEGER, this.state.touchFailures + 1);
      this.update({touchFailures: failures, lastTouchError: touchCodes.has(e.code) ? e.code : "TOUCH_FAILED",
        nextTouchAt: terminal || this.stopped || this.store.state.paused ? null : this.clock() + Math.min(86400000, this.status().intervalMs * 2 ** Math.min(failures - 1, 8))});
      throw e;
    }
  }
}
module.exports = {Session, storageError};
