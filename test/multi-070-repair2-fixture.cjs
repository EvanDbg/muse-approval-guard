"use strict";
// Reuse the real migration/SQLite/HTTP fixture; only upstream IO is synthetic.
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const { Store, readJSON } = require("../src/state.cjs");
const { fixture, api, row } = require("./multi-070-repair1-fixture.cjs");
const marker = "synthetic-private-repair2-document";
async function isolatedDocument(t, raw, nondefault = false) {
  const x = await fixture(t);
  let badId = "default", badDir = x.legacy;
  if (nondefault) {
    const preparing = await x.start();
    ({id: badId} = await preparing.accounts.create("Bad document sibling"));
    badDir = path.join(x.dir, "accounts", badId);
    await preparing.stop();
    x.calls.connects.length = x.calls.lists.length = x.calls.decisions.length = 0;
  }
  new Store(badDir).event("synthetic-repair2-retained-history");
  const file = path.join(badDir, "onboarding.json");
  fs.writeFileSync(file, raw);
  // Retain nonempty ledger bytes and DB identity: no blank history replacement.
  const retained = ["onboarding.json", "state.json", "archive.sqlite"].map(name => {
    const filename = path.join(badDir, name);
    return {filename, bytes: fs.readFileSync(filename), ino: fs.statSync(filename).ino};
  });
  const s = await x.start();
  for (let i = 0; i < 1000 && (!x.calls.lists.length || row(s, x.id).ops.status.busy); i++)
    await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(x.calls.lists.length > 0);
  assert.equal(row(s, x.id).ops.status.busy, false);
  assert.equal(s.status().storageBlocked, false);
  assert.equal(row(s, badId).ops.status.upstream, "blocked");
  assert.equal(row(s, badId).ops.status.reason, "STATE_CORRUPT");
  assert.equal(row(s, badId).ops.status.paused, true);
  assert.equal(row(s, x.id).ops.status.paused, false);
  assert.equal(readJSON(path.join(x.sibling, "state.json")).paused, false);
  assert.deepEqual(x.calls.connects, ["healthy-vm"]);
  assert.deepEqual(x.calls.decisions, []);
  assert.equal(s.admin.healthy(), true);
  const client = api(s);
  assert.equal((await client.request("/api/accounts")).status, 401);
  await client.login();
  const result = await client.request("/api/accounts");
  assert.equal(result.status, 200);
  assert.equal(result.json.accounts.length, nondefault ? 3 : 2);
  assert.equal(result.text.includes(marker), false);
  assert.equal(result.text.includes("synthetic-healthy-cookie"), false);
  assert.equal(result.text.includes(badDir), false);
  for (const [suffix, body] of [["control", {action: "resume"}], ["check", {}]]) {
    const response = await client.request(`/api/accounts/${badId}/${suffix}`, body);
    assert.equal(response.status, 503);
    assert.deepEqual(response.json, {error: "ACCOUNT_STORAGE_BLOCKED"});
  }
  assert.equal(fs.existsSync(path.join(badDir, "control.sock")), false);
  for (const {filename, bytes, ino} of retained) {
    assert.deepEqual(fs.readFileSync(filename), bytes, filename);
    // Store constructor normally atomically rewrites the unchanged ledger.
    if (path.basename(filename) !== "state.json")
      assert.equal(fs.statSync(filename).ino, ino, filename);
  }
  assert.deepEqual(x.calls.connects, ["healthy-vm"]);
  assert.deepEqual(x.calls.decisions, []);
}
module.exports = {isolatedDocument, marker};
