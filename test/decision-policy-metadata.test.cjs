"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { observedShape, PRIVATE } = require("./fixtures/approval-observed-shape.cjs");
const { parsePending, classify, sameAuthorization } = require("../src/policy.cjs");
const { parseConfig } = require("../src/config.cjs");
const { Engine } = require("../src/engine.cjs");
const { Store } = require("../src/state.cjs");
const config = parseConfig({ mode: "approve", vms: [{ id: "vm-a" }], decision: "prefer_always", connectorsEnabled: true, hostnames: null });
function engineFixture(t, shape = observedShape()) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "metadata-policy-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = [], store = new Store(dir);
  const api = {
    list: async () => shape.list,
    detail: async () => ({ approval: { ...shape.detail.approval, status: calls.length ? "approved" : "pending" } }),
    decide: async (id, params) => calls.push({ id, params, intent: new Store(dir).state.submissions["vm-a:" + id] }),
    close() {},
  };
  const engine = new Engine(config, store, () => api);
  t.after(() => engine.close());
  return { shape, dir, store, calls, api, engine };
}
for (const type of ["connector", "network"]) {
  test(`full observed-shape ${type} metadata normalizes without blocking`, () => {
    const f = observedShape(type);
    for (const raw of [f.legacy, f.typed]) assert.equal(classify(raw, config).eligible, true);
    const items = parsePending(f.list);
    assert.equal(items.length, 1);
    assert.equal(classify(items[0], config).eligible, true);
    assert.equal(sameAuthorization(items[0], f.detail.approval), true);
    assert.equal(JSON.stringify(items).includes(PRIVATE), false);
    assert.equal(Object.isFrozen(items[0]), true);
  });
}
test("full observed-shape Engine sends once, reconciles, and omits metadata from caches/disk", async t => {
  const f = engineFixture(t);
  await f.engine.poll(); await f.engine.poll();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0].params, { decision: "allow_once" });
  assert.equal(f.calls[0].intent.status, "uncertain");
  assert.equal(new Store(f.dir).state.submissions["vm-a:policy-a"].status, "approved");
  const restarted = new Engine(config, new Store(f.dir), () => f.api);
  t.after(() => restarted.close()); await restarted.poll();
  assert.equal(f.calls.length, 1);
  const cached = JSON.stringify({ pending: f.engine.pending, state: f.store.state });
  const disk = fs.readFileSync(path.join(f.dir, "state.json"), "utf8");
  for (const value of [PRIVATE, "synthetic-session", "synthetic-ask-policy", "synthetic-subject", "synthetic-requester", "synthetic-agent"]) {
    assert.equal(cached.includes(value), false, value);
    assert.equal(disk.includes(value), false, value);
  }
});
test("observed network metadata preserves advertised always choice", async t => {
  const f = engineFixture(t, observedShape("network", ["allow_once", "allow_always", "deny"]));
  await f.engine.poll(); assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0].params, { decision: "allow_always", always_scope: "destination_domain", allow_always_scope: "destination_domain" });
});
test("observed connector always remains unsupported with no downgrade", async t => {
  const f = engineFixture(t, observedShape("connector", ["allow_once", "allow_always", "deny"]));
  await f.engine.poll(); assert.equal(f.calls.length, 0);
  assert.equal(f.engine.pending[0].reason, "unsupported_always_scope");
});
test("different legacy and typed session identity is a list conflict", () => {
  const f = observedShape(); f.typed.scope.session_scope_id = "other-session";
  assert.throws(() => parsePending(f.list), { code: "LIST_CONFLICT" });
});
test("typed root session alias cannot conflict with typed scope", () => {
  const f = observedShape(); f.typed.session_scope_id = "other-session";
  assert.equal(classify(f.typed, config).eligible, false);
});
for (const field of ["session_scope_id", "matched_policy"]) {
  test(`duplicate legacy ${field} conflict is rejected`, () => {
    const f = observedShape(); f.list.pending.push({ ...f.legacy, [field]: "other" });
    assert.throws(() => parsePending(f.list), { code: "LIST_CONFLICT" });
  });
  for (const change of ["changed", "missing"]) test(`detail ${change} ${field} prevents send`, async t => {
    const f = engineFixture(t);
    if (change === "missing") delete f.shape.detail.approval[field];
    else f.shape.detail.approval[field] = "other";
    assert.equal(sameAuthorization(parsePending(f.shape.list)[0], f.shape.detail.approval), false);
    await f.engine.poll(); assert.equal(f.calls.length, 0);
    assert.deepEqual(f.store.state.submissions, {});
  });
}
for (const [name, mutate] of [
  ["unknown root grant", f => { f.legacy.extra_grant = false; }],
  ["unknown root permission tree", f => { f.legacy.permissions = { arbitrary: true }; }],
  ["unknown nested scope permission", f => { f.typed.scope.permissions = { grant: true }; }],
  ["unknown nested scope container", f => { f.typed.scope.extra = { permissions: true }; }],
  ["unknown nested payload permission", f => { f.typed.payload.connector_payload.permissions = { grant: true }; }],
  ["nonempty applied rules", f => { f.legacy.applied_rule_entries = [{ allow: true }]; }],
  ["malformed applied rules", f => { f.legacy.applied_rule_entries = false; }],
  ["malformed matched policy", f => { f.legacy.matched_policy = { grant: PRIVATE }; }],
  ["empty matched policy", f => { f.legacy.matched_policy = ""; }],
  ["malformed legacy session", f => { f.legacy.session_scope_id = { permissions: PRIVATE }; }],
  ["malformed typed session", f => { f.typed.scope.session_scope_id = { permissions: PRIVATE }; }],
  ["empty session", f => { f.typed.scope.session_scope_id = ""; }],
  ["nonobject scope", f => { f.typed.scope = []; }],
  ["scope missing session identity", f => { delete f.typed.scope.session_scope_id; }],
]) test(`${name} stays manual without leaking trees`, async t => {
  const f = engineFixture(t); mutate(f.shape);
  const raw = name.includes("typed") || name.includes("scope") || name.includes("payload") || name === "empty session" ? f.shape.typed : f.shape.legacy;
  assert.equal(classify(raw, config).eligible, false);
  const single = parsePending({ pending: [raw] });
  assert.equal(JSON.stringify(single).includes(PRIVATE), false);
  await f.engine.poll(); assert.equal(f.calls.length, 0);
});
for (const flag of ["feed_reader_grant_eligible", "space_reader_grant_eligible"]) {
  test(`true ${flag} still blocks observed metadata`, async t => {
    const f = engineFixture(t); f.shape.legacy[flag] = true;
    await f.engine.poll(); assert.equal(f.calls.length, 0);
    assert.equal(f.engine.pending[0].reason, "reader_grant");
  });
  test(`conflicting dual ${flag} still rejects`, () => {
    const f = observedShape(); f.typed.payload.connector_payload[flag] = true;
    assert.throws(() => parsePending(f.list), { code: "LIST_CONFLICT" });
  });
}
test("known turn flags retain authorization semantics on detail", async t => {
  const f = engineFixture(t); f.shape.detail.approval.turn_grant_eligible = true;
  await f.engine.poll(); assert.equal(f.calls.length, 0);
});
test("typed-only session identity survives deduplication", () => {
  const f = observedShape(); delete f.legacy.session_scope_id;
  const a = parsePending(f.list)[0];
  assert.equal(sameAuthorization(a, f.detail.approval), true);
  delete f.detail.approval.session_scope_id;
  assert.equal(sameAuthorization(a, f.detail.approval), false);
});
