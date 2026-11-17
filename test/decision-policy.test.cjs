"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { legacy, typed } = require("./fixtures/approval-policy.cjs");
const { parseConfig } = require("../src/config.cjs");
const { classify, parsePending } = require("../src/policy.cjs");
const { Engine } = require("../src/engine.cjs");
const { Store, fault } = require("../src/state.cjs");
const { makeOnboardingCheck } = require("../src/provider.cjs");
const { Onboarding } = require("../src/onboarding.cjs");
const config = (extra = {}) => ({ ...parseConfig({ mode: "approve", vms: [{ id: "vm-a" }] }), decision: "prefer_always", connectorsEnabled: true, ...extra });
function fixture(t, a = legacy(), extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "decision-policy-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir), calls = [];
  const api = {
    list: async () => ({ schema_version: 1, pending: [a], pending_approvals: [typed(a)] }),
    detail: async () => ({ approval: { ...a, status: calls.length ? "approved" : "pending" } }),
    decide: async (id, params) => { calls.push({ id, params, disk: new Store(dir).state.submissions["vm-a:" + id] }); },
    close() {},
  };
  const cfg = config(extra), engine = new Engine(cfg, store, () => api);
  t.after(() => engine.close());
  return { dir, store, calls, api, cfg, engine };
}
test("config exposes priority and opt-in connectors while keeping safe defaults and VM guard", () => {
  const c = parseConfig({ decision: "prefer_always", connectorsEnabled: true });
  assert.equal(c.decision, "prefer_always"); assert.equal(c.intervalMs, 10000); assert.equal(c.hostnames, null);
  assert.equal(parseConfig({}).connectorsEnabled, false); assert.equal(parseConfig({}).decision, "allow_once");
  assert.throws(() => parseConfig({ mode: "approve", decision: "prefer_always" }), { code: "CONFIG_INVALID" });
  assert.throws(() => parseConfig({ connectorsEnabled: "true" }), { code: "CONFIG_INVALID" });
});
for (const type of ["network", "connector"]) {
  test(`dual ${type} views deduplicate semantically and discard presentation/private context`, () => {
    const a = legacy(type, ["allow_once", "deny"]), b = typed(a);
    a.workload = { trace: "PRIVATE_SENTINEL" }; a.payload_preview = "PRIVATE_SENTINEL";
    b.payload[type + "_payload"].payload_preview = "PRIVATE_SENTINEL";
    b.decision_options.reverse();
    const items = parsePending({ schema_version: 1, pending: [a], pending_approvals: [b], recent: [{ private: "PRIVATE_SENTINEL" }] });
    assert.equal(items.length, 1); assert.equal(classify(items[0], config()).eligible, true);
    assert.equal(JSON.stringify(items).includes("PRIVATE_SENTINEL"), false);
  });
}
test("dual view may enrich a legacy missing optional path, but detail cannot silently omit it", async t => {
  const a = legacy("connector", ["allow_once", "deny"]), b = typed(a);
  delete a.path;
  const items = parsePending({ pending: [a], pending_approvals: [b] });
  assert.equal(items.length, 1); assert.equal(classify(items[0], config()).eligible, true);
  const f = fixture(t, a); f.api.list = async () => ({ pending: [a], pending_approvals: [b] });
  await f.engine.poll(); assert.equal(f.calls.length, 0);
});
for (const field of ["host", "method", "port", "scheme", "path", "policy_subject", "requester_policy_subject"]) {
  test(`dual conflicting authorization ${field} is rejected`, () => {
    const a = legacy(), b = typed(a); b.payload.network_payload[field] = field === "port" ? 80 : "different";
    assert.throws(() => parsePending({ pending: [a], pending_approvals: [b] }), { code: "LIST_CONFLICT" });
  });
}
for (const field of ["status", "decision_options", "request_expires_at_ms"]) {
  test(`dual conflicting ${field} is rejected`, () => {
    const a = legacy(), b = typed(a);
    b[field] = field === "status" ? "approved" : field === "decision_options" ? [{ kind: "deny" }] : 4102444800001;
    assert.throws(() => parsePending({ pending: [a], pending_approvals: [b] }), { code: "LIST_CONFLICT" });
  });
}
test("dual conflicting type and reader eligibility stay closed", () => {
  const a = legacy(), b = typed(a); b.payload.type = "reader";
  assert.throws(() => parsePending({ pending: [a], pending_approvals: [b] }), { code: "LIST_CONFLICT" });
  const c = typed(a); c.payload.network_payload.feed_reader_grant_eligible = true;
  assert.equal(classify(parsePending({ pending: [a], pending_approvals: [c] })[0], config()).eligible, false);
});
for (const [label, mutate] of [
  ["reader type", a => { a.payload.type = "reader"; }],
  ["unknown type", a => { a.payload.type = "future"; }],
  ["feed reader", a => { a.payload.network_payload.feed_reader_grant_eligible = true; }],
  ["space reader", a => { a.payload.network_payload.space_reader_grant_eligible = true; }],
  ["unknown permission", a => { a.payload.network_payload.permissions = ["all"]; }],
  ["unknown root grant", a => { a.reader_grant = {}; }],
  ["missing options", a => { delete a.decision_options; }],
  ["unsupported options", a => { a.decision_options = [{ kind: "allow_session" }, { kind: "deny" }]; }],
  ["deny only", a => { a.decision_options = [{ kind: "deny" }]; }],
  ["malformed option", a => { a.decision_options = [{ kind: "allow_once", scope: "all" }]; }],
  ["expired", a => { a.request_expires_at_ms = 1; }],
  ["nonpending", a => { a.status = "approved"; }],
  ["unknown scope", a => { a.always_scope = "entity"; }],
]) test(`${label} is never eligible`, () => {
  const a = typed(); mutate(a); assert.equal(classify(a, config()).eligible, false);
});
test("old minimal synthetic schema and unadvertised decisions never grant", () => {
  assert.equal(classify({ approval_id: "a", type: "network", status: "pending", destination: { hostname: "example.com" } }, config()).eligible, false);
  const a = legacy(); delete a.decision_options; assert.equal(classify(a, config()).eligible, false);
});
for (const [policy, options, chosen] of [
  ["prefer_always", ["allow_once", "allow_always", "deny"], "allow_always"],
  ["prefer_always", ["allow_once", "deny"], "allow_once"],
  ["prefer_always", ["deny"], null],
  ["prefer_always", ["allow_session"], null],
  ["allow_once", ["allow_once", "allow_always"], "allow_once"],
  ["allow_once", ["allow_always"], null],
  ["allow_always", ["allow_once"], null],
  ["allow_always", ["allow_always"], "allow_always"],
]) test(`engine ${policy} ${options.join("+")} => ${chosen}`, async t => {
  const f = fixture(t, legacy("network", options), { decision: policy });
  await f.engine.poll();
  assert.equal(f.calls.length, chosen ? 1 : 0);
  if (chosen) {
    assert.deepEqual(f.calls[0].params, chosen === "allow_always" ? { decision: chosen, always_scope: "destination_domain", allow_always_scope: "destination_domain" } : { decision: chosen });
    assert.equal(f.calls[0].disk.status, "uncertain"); assert.equal(f.calls[0].disk.decision, chosen);
    assert.equal(f.engine.pending[0].decision, chosen);
    assert.equal(new Store(f.dir).state.submissions["vm-a:policy-a"].status, "approved");
    await new Engine(f.cfg, new Store(f.dir), () => f.api).poll(); assert.equal(f.calls.length, 1);
  }
});
test("connector files.upload selects advertised once and cached API/ledger omit raw data", async t => {
  const a = legacy("connector", ["allow_once", "deny"]); a.workload = { trace: "PRIVATE_SENTINEL" };
  const f = fixture(t, a); await f.engine.poll();
  assert.equal(f.calls.length, 1); assert.deepEqual(f.calls[0].params, { decision: "allow_once" });
  assert.equal(JSON.stringify({ pending: f.engine.pending, state: f.store.state }).includes("PRIVATE_SENTINEL"), false);
  assert.equal(JSON.stringify(f.engine.pending).includes("synthetic-subject"), false);
});
test("connector requires opt-in; unknown permanent scope is manual, never guessed or downgraded", async t => {
  for (const [options, enabled] of [[["allow_once"], false], [["allow_always", "allow_once"], true], [["allow_always"], true]]) {
    const f = fixture(t, legacy("connector", options), { connectorsEnabled: enabled });
    await f.engine.poll(); assert.equal(f.calls.length, 0);
    if (enabled) assert.equal(f.engine.pending[0].reason, "unsupported_always_scope");
  }
});
for (const field of ["host", "method", "scheme", "port", "path", "policy_subject", "requester_policy_subject", "decision_options", "request_expires_at_ms", "status"]) {
  test(`detail change ${field} prevents sending/broadening`, async t => {
    const f = fixture(t, legacy("network", ["allow_once", "deny"]));
    f.api.detail = async () => ({ approval: { ...legacy("network", ["allow_once", "deny"]), [field]: field === "port" ? 80 : field === "request_expires_at_ms" ? 1 : field === "decision_options" ? ["allow_once", "allow_always", "deny"] : "changed" } });
    await f.engine.poll(); assert.equal(f.calls.length, 0);
  });
}
test("detail new reader eligibility and permission scopes prevent send", async t => {
  for (const extra of [{ feed_reader_grant_eligible: true }, { always_scope: "entity" }, { permissions: ["all"] }]) {
    const f = fixture(t); f.api.detail = async () => ({ approval: { ...legacy(), ...extra } });
    await f.engine.poll(); assert.equal(f.calls.length, 0);
  }
});
test("detail elapsed expiration is revalidated even with unchanged fields", async t => {
  const a = legacy(); a.request_expires_at_ms = Date.now() + 60000;
  const f = fixture(t, a); const realNow = Date.now;
  f.api.detail = async () => { Date.now = () => a.request_expires_at_ms + 1; return { approval: a }; };
  try { await f.engine.poll(); assert.equal(f.calls.length, 0); } finally { Date.now = realNow; }
});
test("failed always send never falls back, durable uncertain survives restart", async t => {
  const f = fixture(t); f.api.detail = async () => ({ approval: legacy() });
  f.api.decide = async (id, params) => { f.calls.push({ id, params }); throw fault("TIMEOUT"); };
  await f.engine.poll(); await f.engine.poll(); await new Engine(f.cfg, new Store(f.dir), () => f.api).poll();
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].params.decision, "allow_always");
  assert.equal(new Store(f.dir).state.submissions["vm-a:policy-a"].status, "uncertain");
});
test("real onboarding controller accepts nonempty typed connector lists read-only", async t => {
  const f = fixture(t, legacy("connector", ["allow_once", "deny"]));
  f.store.state.paused = true; f.store.save();
  const check = makeOnboardingCheck({ store: f.store, http: async () => ({ json: { vms: [{ vm_id: "vm-a" }] }, cookies: [] }), connectImpl: async () => f.api });
  const repo = new Onboarding({ dataDir: f.dir, store: f.store, check, config: { mode: "observe", autoLogin: false, vms: [] } });
  await repo.save("synthetic"); await repo.check(); await repo.select("vm-a", repo.status().revision); await repo.check();
  assert.equal(repo.status().vmChecked, true); await repo.finish();
  assert.equal(f.calls.length, 0); assert.equal(f.store.state.paused, true);
});
