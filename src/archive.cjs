"use strict";
// Permanent exact tombstones. No timers or network IO: the service owns the gate.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

const STATUSES = Object.freeze(["approved", "denied", "cancelled", "expired", "timed_out"]);
const DECISIONS = Object.freeze(["allow_once", "allow_always", "allow_session", "auto_allow", "allow_today", "deny", "deny_always"]);
const CONFORMITY = Object.freeze(["unknown", "verified", "mismatch", "not_applicable"]);
const MAX = Number.MAX_SAFE_INTEGER;
const WEEK = 7 * 86400000;
const PRESSURE_BYTES = 5 * 1024 * 1024;
const APP_ID = 0x4d415230;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const fault = code => Object.assign(new Error(code), { code });
const plain = value => value !== null && typeof value === "object" &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
const timestamp = value => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX;
const count = value => Number.isSafeInteger(value) && value >= 0;
const own = (object, key) => Object.hasOwn(object, key);
// Match the ENTIRE original key, including rejecting a final newline (JS '$'
// alone would accept that). Preserve the existing state's exact VM:key grammar.
function keyID(key) {
  if (typeof key !== "string") throw fault("ARCHIVE_KEY_INVALID");
  const match = /^[a-z0-9-]+:([A-Za-z0-9_-]{1,128})/.exec(key);
  if (!match || match[0] !== key) throw fault("ARCHIVE_KEY_INVALID");
  return match[1];
}
function value(record, field) {
  const descriptor = Object.getOwnPropertyDescriptor(record, field);
  if (descriptor && !own(descriptor, "value")) throw fault("ARCHIVE_RECORD_INVALID");
  return descriptor?.value;
}
function ledger(key, record) {
  const id = keyID(key);
  if (!plain(record)) throw fault("ARCHIVE_RECORD_INVALID");
  const status = value(record, "status"), at = value(record, "at");
  if (![...STATUSES, "uncertain"].includes(status) || !timestamp(at)) throw fault("ARCHIVE_RECORD_INVALID");
  if (status === "uncertain") return null; // Never inspect, mutate, or archive retry internals.
  const decision = value(record, "decision") ?? null;
  const scopeConformity = value(record, "scopeConformity") ?? "unknown";
  const attempts = value(record, "attempts");
  // Validate the shape before reading .length; no accessor on an opaque object
  // gets to run merely because it masquerades as an attempts array.
  if (attempts !== undefined && !Array.isArray(attempts)) throw fault("ARCHIVE_RECORD_INVALID");
  const savedAttempts = value(record, "totalAttempts"), savedCycles = value(record, "totalCycles");
  const totalAttempts = savedAttempts === undefined ? (attempts?.length ?? (decision ? 1 : 0)) : savedAttempts;
  const totalCycles = savedCycles === undefined ? 0 : savedCycles;
  if ((decision !== null && !DECISIONS.includes(decision)) || !CONFORMITY.includes(scopeConformity) ||
      !count(totalAttempts) || !count(totalCycles))
    throw fault("ARCHIVE_RECORD_INVALID");
  // Deliberately construct primitives: never spread, stringify or persist record,
  // attempts, outcomes, scope objects, cookies, VM labels, or arbitrary extras.
  return { key, id, status, decision, scopeConformity, at, totalAttempts, totalCycles };
}

// All identifiers and DDL are constants; untrusted keys are bound parameters.
// SQL CHECKs also let integrity_check validate every ledger row in bounded memory.
const SCHEMA = Object.freeze({
  archive_meta: `CREATE TABLE archive_meta (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    version INTEGER NOT NULL CHECK (version = 1),
    identity TEXT NOT NULL CHECK (length(identity) = 36),
    lastArchiveAt REAL CHECK (lastArchiveAt IS NULL OR (lastArchiveAt >= 0 AND lastArchiveAt <= 9007199254740991))
  ) STRICT`,
  archive_entries: `CREATE TABLE archive_entries (
    key TEXT PRIMARY KEY NOT NULL COLLATE BINARY,
    id TEXT NOT NULL COLLATE BINARY,
    status TEXT NOT NULL CHECK (status IN ('approved','denied','cancelled','expired','timed_out')),
    decision TEXT CHECK (decision IS NULL OR decision IN ('allow_once','allow_always','allow_session','auto_allow','allow_today','deny','deny_always')),
    scopeConformity TEXT NOT NULL CHECK (scopeConformity IN ('unknown','verified','mismatch','not_applicable')),
    at REAL NOT NULL CHECK (at >= 0 AND at <= 9007199254740991),
    totalAttempts INTEGER NOT NULL CHECK (totalAttempts >= 0 AND totalAttempts <= 9007199254740991),
    totalCycles INTEGER NOT NULL CHECK (totalCycles >= 0 AND totalCycles <= 9007199254740991),
    CHECK (instr(key, ':') > 1 AND substr(key, 1, instr(key, ':') - 1) NOT GLOB '*[^a-z0-9-]*'
      AND id = substr(key, instr(key, ':') + 1) AND length(id) BETWEEN 1 AND 128
      AND id NOT GLOB '*[^A-Za-z0-9_-]*' AND instr(key, char(0)) = 0)
  ) STRICT, WITHOUT ROWID`,
  archive_recent: "CREATE INDEX archive_recent ON archive_entries(at DESC, key ASC)",
  archive_status: "CREATE INDEX archive_status ON archive_entries(status, scopeConformity)",
});
const normalizeSQL = sql => sql.replace(/\s+/g, " ").trim().replace(/;$/, "");
const emptyStats = () => ({ count: 0, bytes: 0, byStatus: Object.fromEntries(STATUSES.map(s => [s, 0])), approvedScopeMismatch: 0, lastArchiveAt: null, healthy: false });

class Archive {
  #db;
  #store;
  #clock;
  #dir;
  #file;
  #inode;
  #identity;
  #failure = null;
  #closed = false;
  #stats = emptyStats();
  #lookup;
  #insert;
  #recent;
  constructor({ dataDir, store, clock = Date.now }) {
    try {
      if (typeof dataDir !== "string" || !dataDir || !store || !plain(store.state) ||
          !plain(store.state.submissions) || typeof store.save !== "function" || typeof clock !== "function")
        throw fault("ARCHIVE_STATE_INVALID");
      this.#store = store;
      this.#clock = clock;
      this.#dir = path.resolve(dataDir);
      this.#file = path.join(this.#dir, "archive.sqlite");
      this.#markers();
      this.#directory();
      this.#sidecars();
      let existing;
      try { existing = fs.lstatSync(this.#file); }
      catch (e) { if (e.code !== "ENOENT") throw e; }
      if (!existing && (store.state.archiveRequired === true || store.state.archiveId !== undefined))
        throw fault("ARCHIVE_MISSING");
      const fresh = !existing;
      if (fresh) {
        // Exclusive, no-follow creation pins mode before SQLite opens the path.
        const fd = fs.openSync(this.#file, fs.constants.O_CREAT | fs.constants.O_EXCL |
          fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        existing = fs.lstatSync(this.#file);
      } else if (existing.size === 0) {
        throw fault("ARCHIVE_SCHEMA_INVALID"); // Even an unmarked pre-existing empty file is suspicious.
      }
      this.#regular(existing);
      this.#inode = { dev: existing.dev, ino: existing.ino };
      this.#db = new DatabaseSync(this.#file, { enableForeignKeyConstraints: true, enableDoubleQuotedStringLiterals: false });
      this.#db.exec("PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 0; PRAGMA cache_size = -2048; PRAGMA synchronous = FULL; PRAGMA fullfsync = ON;");
      const journal = this.#db.prepare("PRAGMA journal_mode = DELETE").get();
      if (journal.journal_mode !== "delete" || this.#db.prepare("PRAGMA synchronous").get().synchronous !== 2)
        throw fault("ARCHIVE_DURABILITY_INVALID");
      if (fresh) this.#initialize();
      this.#validate();
      this.#lookup = this.#db.prepare("SELECT 1 AS found FROM archive_entries WHERE key = ?");
      this.#insert = this.#db.prepare(`INSERT INTO archive_entries
        (key,id,status,decision,scopeConformity,at,totalAttempts,totalCycles)
        VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(key) DO NOTHING`);
      this.#recent = this.#db.prepare(`SELECT id,status,decision,scopeConformity,at,totalAttempts,totalCycles
        FROM archive_entries ORDER BY at DESC, key ASC LIMIT ?`);
      this.#guard();
      this.#syncDirectory();
      this.#refresh();
    } catch (e) {
      try { this.#db?.close(); } catch {}
      this.#db = undefined;
      this.#failure = this.#code(e, "ARCHIVE_OPEN_FAILED");
      throw fault(this.#failure);
    }
  }
  #code(error, fallback) {
    // Never forward SQLite messages, paths, keys, records, or a raw Error cause.
    const codes = ["ARCHIVE_STATE_INVALID", "ARCHIVE_RECORD_INVALID", "ARCHIVE_KEY_INVALID", "ARCHIVE_MISSING",
      "ARCHIVE_SCHEMA_INVALID", "ARCHIVE_IDENTITY_MISMATCH", "ARCHIVE_CORRUPT", "ARCHIVE_PATH_INVALID",
      "ARCHIVE_PERMISSION_INVALID", "ARCHIVE_DURABILITY_INVALID", "ARCHIVE_REPLACED", "STATE_WRITE_FAILED"];
    return codes.includes(error?.code) ? error.code : fallback;
  }
  #markers() {
    const s = this.#store.state;
    if (!plain(s) || !plain(s.submissions) ||
        (s.archiveRequired !== undefined && typeof s.archiveRequired !== "boolean") ||
        (s.archiveId !== undefined && (typeof s.archiveId !== "string" || !UUID.test(s.archiveId))) ||
        (s.archiveRequired === true && s.archiveId === undefined)) throw fault("ARCHIVE_STATE_INVALID");
    if (this.#identity && s.archiveId !== undefined && s.archiveId !== this.#identity)
      throw fault("ARCHIVE_IDENTITY_MISMATCH");
  }
  #directory() {
    const stat = fs.lstatSync(this.#dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw fault("ARCHIVE_PATH_INVALID");
  }
  #regular(stat) {
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw fault("ARCHIVE_PATH_INVALID");
    if ((stat.mode & 0o7777) !== 0o600) throw fault("ARCHIVE_PERMISSION_INVALID");
  }
  #sidecars() {
    for (const suffix of ["-journal", "-wal", "-shm"]) {
      try { this.#regular(fs.lstatSync(this.#file + suffix)); }
      catch (e) { if (e.code !== "ENOENT") throw e; }
    }
  }
  #guard() {
    if (this.#closed) throw fault("ARCHIVE_CLOSED");
    if (this.#failure) throw fault(this.#failure);
    this.#markers();
    this.#directory();
    let stat;
    try { stat = fs.lstatSync(this.#file); }
    catch (e) { if (e.code === "ENOENT") throw fault("ARCHIVE_MISSING"); throw e; }
    this.#regular(stat);
    if (stat.ino !== this.#inode.ino || stat.dev !== this.#inode.dev) throw fault("ARCHIVE_REPLACED");
    if (stat.size === 0) throw fault("ARCHIVE_CORRUPT");
    this.#sidecars();
  }
  #syncDirectory() {
    const fd = fs.openSync(this.#dir, "r");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
  #initialize() {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      for (const ddl of Object.values(SCHEMA)) this.#db.exec(ddl);
      this.#db.exec("PRAGMA user_version = 1; PRAGMA application_id = 0x4d415230;");
      this.#db.prepare("INSERT INTO archive_meta(singleton,version,identity,lastArchiveAt) VALUES (1,1,?,NULL)").run(crypto.randomUUID());
      this.#db.exec("COMMIT");
    } catch (e) {
      try { this.#db.exec("ROLLBACK"); } catch {}
      throw e;
    }
  }
  #validate() {
    if (this.#db.prepare("PRAGMA application_id").get().application_id !== APP_ID ||
        this.#db.prepare("PRAGMA user_version").get().user_version !== 1) throw fault("ARCHIVE_SCHEMA_INVALID");
    const schema = this.#db.prepare("SELECT name,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 5").all();
    if (schema.length !== Object.keys(SCHEMA).length || schema.some(row => !own(SCHEMA, row.name) ||
        typeof row.sql !== "string" || normalizeSQL(row.sql) !== normalizeSQL(SCHEMA[row.name])))
      throw fault("ARCHIVE_SCHEMA_INVALID");
    // integrity_check's argument caps error output, not the pages checked.
    const checks = this.#db.prepare("PRAGMA integrity_check(1)").all();
    if (checks.length !== 1 || checks[0].integrity_check !== "ok") throw fault("ARCHIVE_CORRUPT");
    const rows = this.#db.prepare("SELECT singleton,version,identity,lastArchiveAt FROM archive_meta").all();
    if (rows.length !== 1 || rows[0].singleton !== 1 || rows[0].version !== 1 || !UUID.test(rows[0].identity) ||
        (rows[0].lastArchiveAt !== null && !timestamp(rows[0].lastArchiveAt))) throw fault("ARCHIVE_SCHEMA_INVALID");
    this.#identity = rows[0].identity;
    this.#markers();
  }
  #refresh() {
    // Bounded aggregates: no global key set and no full database materialization.
    const stats = emptyStats();
    for (const row of this.#db.prepare(`SELECT status, count(*) AS n,
      sum(CASE WHEN status = 'approved' AND scopeConformity = 'mismatch' THEN 1 ELSE 0 END) AS mismatch
      FROM archive_entries GROUP BY status`).all()) {
      if (!STATUSES.includes(row.status) || !count(row.n) || !count(row.mismatch)) throw fault("ARCHIVE_CORRUPT");
      stats.byStatus[row.status] = row.n;
      stats.count += row.n;
      stats.approvedScopeMismatch += row.mismatch;
    }
    if (!count(stats.count)) throw fault("ARCHIVE_CORRUPT");
    stats.lastArchiveAt = this.#db.prepare("SELECT lastArchiveAt FROM archive_meta WHERE singleton = 1").get().lastArchiveAt;
    stats.bytes = this.#bytes();
    stats.healthy = true;
    this.#stats = stats;
  }
  #bytes() {
    let bytes = 0;
    for (const suffix of ["", "-journal", "-wal", "-shm"]) {
      try { bytes += fs.lstatSync(this.#file + suffix).size; }
      catch (e) { if (suffix === "" || e.code !== "ENOENT") throw e; }
    }
    return bytes;
  }
  #operation(fn, fallback) {
    // A storage failure is sticky until a new, fully validated Archive instance.
    if (this.#closed) throw fault("ARCHIVE_CLOSED");
    if (this.#failure) throw fault(this.#failure);
    try { this.#guard(); return fn(); }
    catch (e) { this.#failure = this.#code(e, fallback); throw fault(this.#failure); }
  }
  has(key) {
    keyID(key);
    return this.#operation(() => !!this.#lookup.get(key), "ARCHIVE_READ_FAILED");
  }
  compact({ force = false } = {}) {
    if (typeof force !== "boolean") throw fault("ARCHIVE_ARGUMENT_INVALID");
    return this.#operation(() => {
      const state = this.#store.state;
      const hot = state.submissions;
      const terminals = [];
      let remaining = 0;
      // Hot state already has a fixed 10,000-entry / 8-MiB bound in Store.
      // Validate *every* row before committing any batch, not only its prefix.
      for (const [key, record] of Object.entries(hot)) {
        remaining++;
        const row = ledger(key, record);
        if (row) terminals.push(row);
      }
      const now = this.#clock();
      if (!timestamp(now)) throw fault("ARCHIVE_STATE_INVALID");
      const pressure = remaining >= 7000 || Buffer.byteLength(JSON.stringify(state)) >= PRESSURE_BYTES;
      terminals.sort((a, b) => a.at - b.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      const eligible = force || pressure ? terminals : terminals.slice(0, Math.max(0, terminals.length - 500)).filter(row => row.at <= now - WEEK);
      const batch = eligible.slice(0, 500);
      if (!batch.length) return { moved: 0, remaining, archivedCount: this.#stats.count };
      this.#db.exec("BEGIN IMMEDIATE");
      try {
        for (const row of batch) this.#insert.run(row.key, row.id, row.status, row.decision,
          row.scopeConformity, row.at, row.totalAttempts, row.totalCycles);
        this.#db.prepare("UPDATE archive_meta SET lastArchiveAt = ? WHERE singleton = 1").run(now);
        // FULL rollback-journal COMMIT is the prerequisite for deleting hot rows.
        this.#db.exec("COMMIT");
      } catch (e) {
        try { this.#db.exec("ROLLBACK"); } catch {}
        throw e;
      }
      this.#syncDirectory();
      this.#guard();
      this.#refresh();
      const hadRequired = own(state, "archiveRequired"), previousRequired = state.archiveRequired;
      const hadId = own(state, "archiveId"), previousId = state.archiveId;
      const next = { ...hot };
      for (const row of batch) delete next[row.key];
      try {
        state.submissions = next;
        state.archiveRequired = true;
        state.archiveId = this.#identity;
        // Exactly one atomic Store.save: no Store.event (which would save twice).
        this.#store.save();
      } catch {
        state.submissions = hot;
        if (hadRequired) state.archiveRequired = previousRequired; else delete state.archiveRequired;
        if (hadId) state.archiveId = previousId; else delete state.archiveId;
        // Leave committed DB duplicates intact. On restart either the old hot
        // snapshot or the new required snapshot is safe, even after rename/fsync.
        throw fault("STATE_WRITE_FAILED");
      }
      return { moved: batch.length, remaining: remaining - batch.length, archivedCount: this.#stats.count };
    }, "ARCHIVE_WRITE_FAILED");
  }
  metrics() {
    // Status endpoints remain usable after a latched fault or close. Return the
    // last validated counters marked unhealthy, never a fabricated empty archive.
    if (!this.#closed && !this.#failure) {
      try { this.#guard(); this.#stats.bytes = this.#bytes(); }
      catch (e) { this.#failure = this.#code(e, "ARCHIVE_READ_FAILED"); }
    }
    return { ...this.#stats, byStatus: { ...this.#stats.byStatus }, healthy: !this.#closed && !this.#failure };
  }
  recent(limit = 50) {
    if (!Number.isSafeInteger(limit) || limit < 0) throw fault("ARCHIVE_ARGUMENT_INVALID");
    return this.#operation(() => this.#recent.all(Math.min(limit, 100)).map(row => ({
      id: row.id, status: row.status, decision: row.decision, scopeConformity: row.scopeConformity,
      at: row.at, totalAttempts: row.totalAttempts, totalCycles: row.totalCycles, archived: true,
    })), "ARCHIVE_READ_FAILED");
  }
  close() {
    if (this.#closed) return;
    this.#closed = true;
    try { this.#db?.close(); }
    catch { this.#failure = "ARCHIVE_CLOSE_FAILED"; }
    this.#db = undefined;
  }
}
module.exports = { Archive };
