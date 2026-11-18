"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { atomicJSON, readJSON } = require("./state.cjs");

const VALID_CODES = new Set([
  "STORAGE_FAILED", "AUTH_BLOCKED", "RATE_LIMITED", "UNCERTAIN_OLD",
  "CAPACITY_WARNING", "UPSTREAM_FAILED", "READBACK_FAILED",
  "TOUCH_FAILED", "TOUCH_STALE",
]);

class NotificationPrefs {
  constructor(dataDir) {
    this.file = dataDir ? path.join(dataDir, "notification-prefs.json") : null;
    this.data = { version: 1, globalPushEnabled: true, accounts: {} };
    if (this.file && fs.existsSync(this.file)) {
      try {
        const raw = readJSON(this.file);
        if (raw && raw.version === 1 && typeof raw.globalPushEnabled === "boolean" &&
            raw.accounts && typeof raw.accounts === "object" && !Array.isArray(raw.accounts)) {
          const accounts = {};
          for (const [k, v] of Object.entries(raw.accounts)) {
            if (/^(?:default|[a-f0-9]{32})$/.test(k) && typeof v === "boolean") accounts[k] = v;
          }
          this.data = { version: 1, globalPushEnabled: raw.globalPushEnabled, accounts };
        }
      } catch {
        // Keep safe default (enabled) if optional pref file is unreadable.
      }
    }
  }
  save() {
    if (this.file) atomicJSON(this.file, this.data);
  }
  globalEnabled() {
    return this.data.globalPushEnabled !== false;
  }
  setGlobal(enabled) {
    this.data = { ...this.data, globalPushEnabled: Boolean(enabled) };
    this.save();
  }
  accountEnabled(accountId = "default") {
    const key = accountId || "default";
    return Object.hasOwn(this.data.accounts, key) ? this.data.accounts[key] !== false : true;
  }
  setAccount(accountId = "default", enabled) {
    const key = accountId || "default";
    this.data = {
      ...this.data,
      accounts: { ...this.data.accounts, [key]: Boolean(enabled) },
    };
    this.save();
  }
  effective(accountId = "default") {
    return this.globalEnabled() && this.accountEnabled(accountId);
  }
}

class AlertHistory {
  constructor(dataDir, { clock = Date.now, maxEntries = 100 } = {}) {
    this.file = dataDir ? path.join(dataDir, "alert-history.json") : null;
    this.clock = clock;
    this.maxEntries = maxEntries;
    this.state = { version: 1, seq: 0, items: [] };
    if (this.file && fs.existsSync(this.file)) {
      try {
        const raw = readJSON(this.file);
        if (raw && raw.version === 1 && Number.isSafeInteger(raw.seq) && Array.isArray(raw.items)) {
          this.state = {
            version: 1,
            seq: raw.seq,
            items: raw.items.filter(x =>
              x && VALID_CODES.has(x.code) && Number.isFinite(x.since) &&
              ["active", "resolved"].includes(x.status)
            ).slice(0, maxEntries),
          };
        }
      } catch {
        // Non-critical view log never blocks core approval engine.
      }
    }
  }
  save() {
    if (!this.file) return;
    try { atomicJSON(this.file, this.state); } catch {}
  }
  sync(activeList = []) {
    const now = this.clock();
    if (typeof now !== "number" || !Number.isFinite(now)) return;
    const activeByCode = new Map();
    for (const item of activeList) {
      if (item && VALID_CODES.has(item.code) && Number.isFinite(item.since)) {
        activeByCode.set(item.code, item.since);
      }
    }
    let changed = false;
    const items = this.state.items.map(x => ({ ...x }));

    // Resolve any previously active episode whose code is no longer active
    for (const entry of items) {
      if (entry.status === "active") {
        const currentSince = activeByCode.get(entry.code);
        if (currentSince === undefined || currentSince !== entry.since) {
          entry.status = "resolved";
          entry.resolvedAt = Math.max(entry.since, now);
          entry.durationMs = Math.max(0, entry.resolvedAt - entry.since);
          changed = true;
        }
      }
    }

    // Add newly active episodes
    for (const [code, since] of activeByCode.entries()) {
      const exists = items.some(x => x.code === code && x.since === since && x.status === "active");
      if (!exists) {
        items.unshift({
          id: ++this.state.seq,
          code,
          since,
          resolvedAt: null,
          durationMs: null,
          status: "active",
        });
        changed = true;
      }
    }

    if (changed) {
      this.state = {
        version: 1,
        seq: this.state.seq,
        items: items.slice(0, this.maxEntries),
      };
      this.save();
    }
  }
  clearResolved() {
    const activeOnly = this.state.items.filter(x => x.status === "active");
    if (activeOnly.length !== this.state.items.length) {
      this.state = { ...this.state, items: activeOnly };
      this.save();
    }
  }
  list() {
    return this.state.items.map(x => ({ ...x }));
  }
}

module.exports = { NotificationPrefs, AlertHistory };
