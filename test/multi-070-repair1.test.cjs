"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const { atomicJSON, readJSON } = require("../src/state.cjs");
const { fixture, assertIsolated, api, row } = require("./multi-070-repair1-fixture.cjs");
for (const filename of ["controls.json", "legacy-config.json"]) {
  test(`repair1: malformed default ${filename} isolates account; persisted unpaused sibling and root HTTP survive`, async t => {
    const x = await fixture(t), file = path.join(x.legacy, filename);
    fs.writeFileSync(file, "broken-json");
    const s = await x.start();
    await assertIsolated(x, s);
    assert.equal(fs.readFileSync(file, "utf8"), "broken-json");
  });
}
test("repair1: invalid local legacy config schema isolates account", async t => {
  const x = await fixture(t), file = path.join(x.legacy, "legacy-config.json");
  atomicJSON(file, {mode: "invalid-mode"});
  const before = fs.readFileSync(file);
  await assertIsolated(x, await x.start());
  assert.deepEqual(fs.readFileSync(file), before);
});
test("repair1: unreadable local legacy config isolates account (real nonroot filesystem)",
  {skip: process.getuid?.() === 0 ? "requires nonroot filesystem permissions" : false}, async t => {
    const x = await fixture(t), file = path.join(x.legacy, "legacy-config.json");
    fs.chmodSync(file, 0);
    try {
      assert.throws(() => fs.readFileSync(file), {code: "EACCES"});
      await assertIsolated(x, await x.start());
      assert.equal(fs.statSync(file).mode & 0o777, 0);
    } finally { fs.chmodSync(file, 0o600); }
  });
test("repair1: real invalid create/rename label returns safe HTTP 400 LABEL_INVALID without writes", async t => {
  const x = await fixture(t), s = await x.start(), client = api(s);
  await client.login();
  const before = fs.readFileSync(path.join(x.dir, "registry.json"));
  const dirs = fs.readdirSync(path.join(x.dir, "accounts"));
  for (const route of ["/api/accounts", `/api/accounts/${x.id}/label`]) {
    for (const label of ["", "synthetic-private-label\u0000", "x".repeat(129)]) {
      const r = await client.request(route, {label});
      assert.equal(r.status, 400);
      assert.deepEqual(r.json, {error: "LABEL_INVALID"});
    }
  }
  assert.deepEqual(fs.readFileSync(path.join(x.dir, "registry.json")), before);
  assert.deepEqual(fs.readdirSync(path.join(x.dir, "accounts")), dirs);
});
test("repair1: actual missing account ledger returns safe HTTP 503 ACCOUNT_STORAGE_BLOCKED without regeneration", async t => {
  const x = await fixture(t), file = path.join(x.legacy, "state.json");
  fs.unlinkSync(file);
  const s = await x.start();
  await assertIsolated(x, s);
  const client = api(s); await client.login();
  for (const [suffix, body] of [["control", {action: "resume"}], ["check", {}]]) {
    const r = await client.request(`/api/accounts/default/${suffix}`, body);
    assert.equal(r.status, 503);
    assert.deepEqual(r.json, {error: "ACCOUNT_STORAGE_BLOCKED"});
  }
  assert.equal(fs.existsSync(file), false);
  assert.equal(row(s, "default").ops.status.paused, true);
  assert.equal(row(s, x.id).ops.status.paused, false);
});
