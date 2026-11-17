"use strict";
// Test definitions only during implementation; the parent runs the unified suite.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { Store } = require("../src/state.cjs");
const { Archive } = require("../src/archive.cjs");
const DAY = 86400000;
const NOW = 2000000000000;
const terminal = (at = NOW - 8 * DAY, extra = {}) => ({ status: "approved", at, decision: "allow_once", ...extra });
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "archive-060-"));
  const store = new Store(dir);
  const opened = [];
  const open = (s = store) => {
    const archive = new Archive({ dataDir: dir, store: s, clock: () => NOW });
    opened.push(archive);
    return archive;
  };
  t.after(() => {
    for (const a of opened) a.close();
    fs.chmodSync(dir, 0o700);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store, open, dbFile: path.join(dir, "archive.sqlite") };
}
function add(store, count, at = NOW - 8 * DAY) {
  for (let i = 0; i < count; i++) store.state.submissions[`vm:id_${String(i).padStart(5, "0")}`] = terminal(at + i);
  store.save();
}
function errorCode(fn, code) {
  assert.throws(fn, e => e.code === code && e.message === code && !e.cause);
}
function archiveError(fn) {
  assert.throws(fn, e => /^ARCHIVE_[A-Z_]+$/.test(e.code) && e.message === e.code && !e.cause);
}

test("normal retention: age seven days and newest 500 terminals are protected", t => {
  const { store, open } = fixture(t);
  add(store, 601);
  store.state.submissions["vm:young"] = terminal(NOW - DAY);
  store.state.submissions["vm:uncertain"] = { status: "uncertain", at: 1 };
  store.save();
  const a = open();
  assert.deepEqual(a.compact(), { moved: 102, remaining: 501, archivedCount: 102 });
  assert.equal(a.has("vm:id_00000"), true);
  assert.equal(a.has("vm:id_00102"), false);
  assert.equal(a.has("vm:young"), false);
  assert.ok(store.state.submissions["vm:uncertain"]);
  assert.equal(a.compact().moved, 0);
  assert.equal(store.state.archiveRequired, true);
  assert.match(store.state.archiveId, /^[a-f0-9-]{36}$/);
});

test("age boundary is inclusive but never removes a terminal in newest 500", t => {
  const { store, open } = fixture(t);
  add(store, 500, NOW);
  store.state.submissions["vm:boundary"] = terminal(NOW - 7 * DAY);
  store.state.submissions["vm:not_yet"] = terminal(NOW - 7 * DAY + 1);
  store.save();
  const a = open();
  assert.equal(a.compact().moved, 1);
  assert.equal(a.has("vm:boundary"), true);
  assert.equal(a.has("vm:not_yet"), false);
});

test("a fresh private database is not required until the first hot prune", t => {
  const { store, open, dbFile } = fixture(t);
  const a = open();
  assert.equal(a.metrics().count, 0);
  assert.equal(a.metrics().healthy, true);
  assert.ok(a.metrics().bytes > 0);
  assert.equal(fs.statSync(dbFile).mode & 0o777, 0o600);
  assert.equal(store.state.archiveRequired, undefined);
  assert.deepEqual(a.compact(), { moved: 0, remaining: 0, archivedCount: 0 });
});

test("force uses batches of at most 500 and never moves uncertainty", t => {
  const { store, open } = fixture(t);
  add(store, 1201, NOW);
  store.state.submissions["vm:uncertain"] = { status: "uncertain", at: 0, retryWaiting: true };
  store.save();
  const a = open();
  assert.equal(a.compact().moved, 0);
  assert.deepEqual(a.compact({ force: true }), { moved: 500, remaining: 702, archivedCount: 500 });
  assert.deepEqual(a.compact({ force: true }), { moved: 500, remaining: 202, archivedCount: 1000 });
  assert.deepEqual(a.compact({ force: true }), { moved: 201, remaining: 1, archivedCount: 1201 });
  assert.equal(a.compact({ force: true }).moved, 0);
  assert.equal(store.state.submissions["vm:uncertain"].status, "uncertain");
  assert.equal(a.has("vm:uncertain"), false);
});

test("7000-entry pressure archives younger terminal rows without touching uncertainty", t => {
  const { store, open } = fixture(t);
  add(store, 6999, NOW);
  store.state.submissions["vm:uncertain"] = { status: "uncertain", at: 0 };
  store.save();
  const a = open();
  assert.equal(a.compact().moved, 500);
  assert.ok(store.state.submissions["vm:uncertain"]);
});

test("five-MiB JSON pressure permits early terminal compaction", t => {
  const { store, open } = fixture(t);
  add(store, 501, NOW);
  store.state.submissions["vm:uncertain"] = { status: "uncertain", at: 0, opaque: "x".repeat(5 * 1024 * 1024) };
  store.save();
  const a = open();
  assert.equal(a.compact().moved, 500);
  assert.ok(store.state.submissions["vm:uncertain"]);
});

test("all terminal statuses are durable exact tombstones; IDs are case sensitive and VM scoped", t => {
  const { store, open } = fixture(t);
  for (const status of ["approved", "denied", "cancelled", "expired", "timed_out"])
    store.state.submissions[`vm:${status}`] = terminal(NOW, { status });
  const maxId = "A".repeat(128);
  store.state.submissions[`vm:${maxId}`] = terminal();
  store.state.submissions["vm:Case"] = terminal();
  store.state.submissions["vm:case"] = terminal();
  store.state.submissions["other:Case"] = terminal();
  store.save();
  const a = open();
  assert.equal(a.compact({ force: true }).moved, 9);
  assert.equal(a.has(`vm:${maxId}`), true);
  assert.equal(a.has("vm:CASE"), false);
  assert.equal(a.has("other:Case"), true);
  assert.equal(a.has("another:Case"), false);
  assert.equal(a.has("vm:Case_extra"), false);
  a.close();
  const b = open(new Store(path.dirname(store.file)));
  assert.equal(b.has("vm:Case"), true);
  assert.equal(b.has("vm:timed_out"), true);
  assert.equal(b.metrics().count, 9);
});

test("DB commit precedes a single atomic hot save; state save failure restores memory and restart dedupes", t => {
  const { dir, store, open, dbFile } = fixture(t);
  add(store, 2, NOW);
  const a = open();
  const before = JSON.stringify(store.state);
  const submissions = store.state.submissions;
  const originalSave = store.save;
  let saves = 0, committedDuringSave = 0, snapshot;
  store.save = () => {
    saves++;
    const reader = new DatabaseSync(dbFile, { readOnly: true });
    try { committedDuringSave = reader.prepare("SELECT count(*) AS n FROM archive_entries").get().n; }
    finally { reader.close(); }
    snapshot = structuredClone(store.state);
    throw new Error("private path/key/record must not escape");
  };
  errorCode(() => a.compact({ force: true }), "STATE_WRITE_FAILED");
  assert.equal(saves, 1);
  assert.equal(committedDuringSave, 2);
  assert.equal(snapshot.archiveRequired, true);
  assert.equal(Object.keys(snapshot.submissions).length, 0);
  assert.equal(JSON.stringify(store.state), before);
  assert.equal(store.state.submissions, submissions);
  assert.equal(a.metrics().healthy, false);
  assert.equal(a.metrics().healthy, false); // status polling must not clear the latch
  store.save = originalSave;
  a.close();
  const restartedStore = new Store(dir);
  assert.equal(Object.keys(restartedStore.state.submissions).length, 2);
  const b = open(restartedStore);
  assert.equal(b.has("vm:id_00000"), true);
  assert.equal(b.metrics().count, 2);
  assert.deepEqual(b.compact({ force: true }), { moved: 2, remaining: 0, archivedCount: 2 });
});

test("failed prune restores existing required/identity markers too", t => {
  const { store, open } = fixture(t);
  add(store, 1);
  const a = open();
  a.compact({ force: true });
  store.state.submissions["vm:new"] = terminal();
  store.save();
  const previous = structuredClone(store.state);
  store.save = () => { throw new Error("disk full"); };
  errorCode(() => a.compact({ force: true }), "STATE_WRITE_FAILED");
  assert.deepEqual(store.state, previous);
});

for (const damage of ["missing", "corrupt", "empty", "schema", "identity"]) {
  test(`required archive ${damage} fails closed and cannot create replacement schema`, t => {
    const { dir, store, open, dbFile } = fixture(t);
    add(store, 1);
    const a = open();
    a.compact({ force: true });
    a.close();
    if (damage === "missing") fs.unlinkSync(dbFile);
    if (damage === "corrupt") fs.writeFileSync(dbFile, "not a database");
    if (damage === "empty") fs.truncateSync(dbFile, 0);
    if (damage === "schema") {
      const db = new DatabaseSync(dbFile);
      db.exec("DROP TABLE archive_entries");
      db.close();
    }
    if (damage === "identity") store.state.archiveId = "11111111-1111-4111-8111-111111111111";
    archiveError(() => open(store));
    if (damage === "missing") assert.equal(fs.existsSync(dbFile), false);
    if (damage === "empty") assert.equal(fs.statSync(dbFile).size, 0);
    assert.equal(store.state.archiveRequired, true);
    assert.equal(Object.keys(store.state.submissions).length, 0);
    assert.ok(fs.existsSync(path.join(dir, "state.json")));
  });
}

test("an unrelated initialized empty archive cannot replace required history", t => {
  const f = fixture(t), g = fixture(t);
  add(f.store, 1);
  const a = f.open();
  a.compact({ force: true });
  a.close();
  g.open().close();
  fs.copyFileSync(g.dbFile, f.dbFile);
  archiveError(() => f.open());
});

test("startup rejects rogue schema objects and CHECK-corrupt ledger rows", t => {
  const f = fixture(t), g = fixture(t);
  add(f.store, 1);
  const a = f.open();
  a.compact({ force: true });
  a.close();
  const db = new DatabaseSync(f.dbFile);
  db.exec("PRAGMA ignore_check_constraints = ON; UPDATE archive_entries SET status = 'uncertain'; PRAGMA ignore_check_constraints = OFF;");
  db.close();
  archiveError(() => f.open());
  g.open().close();
  const other = new DatabaseSync(g.dbFile);
  // 'sqliteX' is not SQLite's reserved 'sqlite_' prefix; it must not be hidden
  // by an SQL LIKE expression that treats underscore as a wildcard.
  other.exec("CREATE TABLE sqliteXextra (payload TEXT)");
  other.close();
  archiveError(() => g.open());
});

test("pre-existing empty database without a marker is not silently initialized", t => {
  const { open, dbFile } = fixture(t);
  fs.writeFileSync(dbFile, "", { mode: 0o600 });
  archiveError(() => open());
  assert.equal(fs.statSync(dbFile).size, 0);
});

test("missing DB during a live session is latched; diagnostics stay safe", t => {
  const { store, open, dbFile } = fixture(t);
  add(store, 1);
  const a = open();
  a.compact({ force: true });
  fs.unlinkSync(dbFile);
  archiveError(() => a.has("vm:id_00000"));
  assert.equal(a.metrics().healthy, false);
  archiveError(() => a.has("vm:not_archived"));
  archiveError(() => a.compact({ force: true }));
  assert.equal(fs.existsSync(dbFile), false);
});

test("duplicate tombstones cannot overwrite existing ledger counters", t => {
  const { store, open } = fixture(t);
  store.state.submissions["vm:a"] = terminal(NOW, { totalAttempts: 9, totalCycles: 3, scopeConformity: "mismatch" });
  store.save();
  const a = open();
  a.compact({ force: true });
  store.state.submissions["vm:a"] = terminal(NOW + 1, { totalAttempts: 999 });
  store.save();
  a.compact({ force: true });
  assert.equal(a.metrics().count, 1);
  assert.equal(a.metrics().approvedScopeMismatch, 1);
  assert.equal(a.recent()[0].totalAttempts, 9);
});

test("metrics/recent use only allowlisted primitive ledger fields, never opaque payloads", t => {
  const { store, open, dbFile } = fixture(t);
  store.state.submissions["private-vm:public_id"] = terminal(NOW, {
    decision: "allow_always", scopeConformity: "mismatch", totalAttempts: 17, totalCycles: 4,
    expectedScope: "private_scope", opaque: { token: "SECRET_PAYLOAD_060", nested: { cookie: "private" } },
    attempts: [{ at: NOW, secret: "SECRET_PAYLOAD_060" }], returnedScopes: { arbitrary: "SECRET_PAYLOAD_060" },
  });
  store.state.submissions["vm:denied"] = terminal(NOW - 1, { status: "denied", scopeConformity: "mismatch" });
  store.save();
  const a = open();
  a.compact({ force: true });
  const m = a.metrics();
  assert.equal(m.count, 2);
  assert.equal(m.approvedScopeMismatch, 1);
  assert.deepEqual(m.byStatus, { approved: 1, denied: 1, cancelled: 0, expired: 0, timed_out: 0 });
  assert.equal(m.lastArchiveAt, NOW);
  assert.equal(m.healthy, true);
  assert.equal(m.bytes, fs.statSync(dbFile).size);
  assert.deepEqual(a.recent(1), [{ id: "public_id", status: "approved", decision: "allow_always", scopeConformity: "mismatch", at: NOW, totalAttempts: 17, totalCycles: 4, archived: true }]);
  assert.equal(JSON.stringify(a.recent()).includes("private-vm"), false);
  assert.equal(fs.readFileSync(dbFile).includes(Buffer.from("SECRET_PAYLOAD_060")), false);
  // Returned statistics must not expose a mutable cache.
  m.byStatus.approved = 999;
  assert.equal(a.metrics().byStatus.approved, 1);
});

test("recent defaults to 50, caps at 100, accepts zero, rejects malformed limits", t => {
  const { store, open } = fixture(t);
  add(store, 150);
  const a = open();
  a.compact({ force: true });
  assert.equal(a.recent().length, 50);
  assert.equal(a.recent(10000).length, 100);
  assert.equal(a.recent(0).length, 0);
  for (const limit of [-1, 1.5, "50", Infinity, null]) archiveError(() => a.recent(limit));
});

test("legacy attempts yield numeric counts without archiving their private contents", t => {
  const { store, open } = fixture(t);
  store.state.submissions["vm:legacy"] = terminal(NOW, { attempts: [{}, {}, {}] });
  store.state.submissions["vm:minimal"] = { status: "expired", at: NOW - 1 };
  store.save();
  const a = open();
  a.compact({ force: true });
  assert.equal(a.recent()[0].totalAttempts, 3);
  assert.equal(a.recent()[1].totalAttempts, 0);
  assert.equal(a.recent()[1].decision, null);
  assert.equal(a.recent()[1].scopeConformity, "unknown");
});

for (const [label, mutate] of [
  ["bad key", s => { s["vm:a';DROP TABLE archive_entries;--"] = terminal(); }],
  ["overlong ID", s => { s[`vm:${"a".repeat(129)}`] = terminal(); }],
  ["wrong status", s => { s["vm:a"] = terminal(NOW, { status: "allowed" }); }],
  ["nonfinite at", s => { s["vm:a"] = terminal(NaN); }],
  ["negative at", s => { s["vm:a"] = terminal(-1); }],
  ["object decision", s => { s["vm:a"] = terminal(NOW, { decision: { token: "secret" } }); }],
  ["unknown decision", s => { s["vm:a"] = terminal(NOW, { decision: "SECRET_PAYLOAD_060" }); }],
  ["object scope", s => { s["vm:a"] = terminal(NOW, { scopeConformity: { token: "secret" } }); }],
  ["unknown scope", s => { s["vm:a"] = terminal(NOW, { scopeConformity: "SECRET_PAYLOAD_060" }); }],
  ["negative attempts", s => { s["vm:a"] = terminal(NOW, { totalAttempts: -1 }); }],
  ["fractional cycles", s => { s["vm:a"] = terminal(NOW, { totalCycles: 1.5 }); }],
  ["unsafe count", s => { s["vm:a"] = terminal(NOW, { totalAttempts: Number.MAX_SAFE_INTEGER + 1 }); }],
  ["nonarray attempts", s => { s["vm:a"] = terminal(NOW, { attempts: { length: 42 } }); }],
  ["null record", s => { s["vm:a"] = null; }],
]) {
  test(`malformed records fail closed before any hot removal: ${label}`, t => {
    const { store, open } = fixture(t);
    const a = open();
    store.state.submissions["vm:valid"] = terminal();
    mutate(store.state.submissions);
    const keys = Object.keys(store.state.submissions);
    archiveError(() => a.compact({ force: true }));
    assert.deepEqual(Object.keys(store.state.submissions), keys);
    assert.equal(store.state.archiveRequired, undefined);
    assert.equal(a.metrics().count, 0);
    assert.equal(a.metrics().healthy, false);
  });
}

test("lookup rejects malformed keys rather than sanitizing or fuzzy-matching them", t => {
  const { open } = fixture(t);
  const a = open();
  for (const key of ["vm:", "VM:a", "vm:a:b", "vm:a\n", "vm:a' OR 1=1 --", "vm:a b", "vm:a\0", "vm:" + "a".repeat(129), null, {}, 1])
    errorCode(() => a.has(key), "ARCHIVE_KEY_INVALID");
  assert.equal(a.has("vm:A_-0"), false);
});

test("no database or journal symlinks are followed", t => {
  const { dir, open, dbFile } = fixture(t);
  const target = path.join(dir, "unrelated");
  fs.writeFileSync(target, "untouched", { mode: 0o600 });
  fs.symlinkSync(target, dbFile);
  archiveError(() => open());
  assert.equal(fs.readFileSync(target, "utf8"), "untouched");
  fs.unlinkSync(dbFile);
  fs.symlinkSync(target, dbFile + "-journal");
  archiveError(() => open());
  assert.equal(fs.readFileSync(target, "utf8"), "untouched");
});

test("symlinked data directory and nonregular database paths fail closed", t => {
  const { dir, store, open, dbFile } = fixture(t);
  const alias = path.join(dir, "alias");
  fs.symlinkSync(dir, alias);
  archiveError(() => new Archive({ dataDir: alias, store }));
  fs.mkdirSync(dbFile);
  archiveError(() => open());
});

test("unsafe file mode fails closed instead of exposing a private archive", t => {
  const { open, dbFile } = fixture(t);
  open().close();
  fs.chmodSync(dbFile, 0o644);
  archiveError(() => open());
});

test("database lock/write failure leaves hot rows and markers intact", t => {
  const { store, open, dbFile } = fixture(t);
  add(store, 1);
  const a = open();
  const before = structuredClone(store.state);
  const locker = new DatabaseSync(dbFile);
  locker.exec("BEGIN IMMEDIATE");
  try { archiveError(() => a.compact({ force: true })); }
  finally { locker.exec("ROLLBACK"); locker.close(); }
  assert.deepEqual(store.state, before);
  assert.equal(a.metrics().healthy, false);
});

test("simulated SQLITE_FULL rolls back the transaction and exposes no driver message", t => {
  const { store, open, dbFile } = fixture(t);
  add(store, 2);
  const a = open();
  const before = structuredClone(store.state);
  const observer = new DatabaseSync(dbFile);
  const proto = Object.getPrototypeOf(observer.prepare("SELECT 1"));
  const original = proto.run;
  let attempted = 0;
  proto.run = function (...args) {
    // The archive's first .run in compact is an INSERT. Fail the second INSERT
    // after a real first INSERT so ROLLBACK (not just no-op failure) is exercised.
    attempted++;
    if (attempted === 2) throw Object.assign(new Error("disk full /secret/path vm:key private payload"), { code: "SQLITE_FULL" });
    return original.apply(this, args);
  };
  try { errorCode(() => a.compact({ force: true }), "ARCHIVE_WRITE_FAILED"); }
  finally { proto.run = original; }
  try { assert.equal(observer.prepare("SELECT count(*) AS n FROM archive_entries").get().n, 0); }
  finally { observer.close(); }
  assert.equal(attempted, 2);
  assert.deepEqual(store.state, before);
  assert.equal(a.metrics().healthy, false);
});

test("directory write permission failure is sanitized without hot deletion", { skip: process.getuid?.() === 0 }, t => {
  const { dir, store, open } = fixture(t);
  add(store, 1);
  const a = open();
  const before = structuredClone(store.state);
  fs.chmodSync(dir, 0o500);
  try { archiveError(() => a.compact({ force: true })); }
  finally { fs.chmodSync(dir, 0o700); }
  assert.deepEqual(store.state, before);
  assert.equal(a.metrics().healthy, false);
});

test("close is idempotent; lookup/compaction/recent never work against a closed database", t => {
  const { open } = fixture(t);
  const a = open();
  a.close();
  a.close();
  errorCode(() => a.has("vm:a"), "ARCHIVE_CLOSED");
  errorCode(() => a.compact(), "ARCHIVE_CLOSED");
  errorCode(() => a.recent(), "ARCHIVE_CLOSED");
  assert.equal(a.metrics().healthy, false);
});
