"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { legacy, typed } = require("./fixtures/approval-policy.cjs");
const { parsePending, classify } = require("../src/policy.cjs");
const { parseConfig } = require("../src/config.cjs");
const { Engine } = require("../src/engine.cjs");
const { Store } = require("../src/state.cjs");
test("normalization never retains malformed raw field trees", () => {
  for (const field of ["host", "method", "scheme", "port", "path", "policy_subject", "requester_policy_subject", "status", "type", "request_expires_at_ms", "requested_at_ms", "always_scope", "turn_grant_eligible"]) {
    const a = { ...legacy(), [field]: { private: "PRIVATE_SENTINEL" } };
    const items = parsePending({ pending: [a] });
    assert.equal(JSON.stringify(items).includes("PRIVATE_SENTINEL"), false, field);
    assert.equal(classify(items[0], parseConfig({})).eligible, false, field);
  }
});
test("unknown legacy permission knobs are manual rather than metadata", () => {
  for (const field of ["allow_all", "capabilities", "policy_override", "authorization", "roles"]) {
    assert.equal(classify({ ...legacy(), [field]: true }, parseConfig({})).eligible, false, field);
  }
});
test("expired during durable intent write never sends", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "policy-deadline-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const a = legacy(); a.request_expires_at_ms = Date.now() + 60000;
  const store = new Store(dir); let sends = 0;
  const cfg = parseConfig({ mode: "approve", vms: [{ id: "vm-a" }] });
  const engine = new Engine(cfg, store, () => ({
    list: async () => ({ pending: [a], pending_approvals: [typed(a)] }),
    detail: async () => ({ approval: a }),
    decide: async () => { sends++; }, close() {},
  }));
  const event = store.event.bind(store), realNow = Date.now;
  store.event = (...args) => { event(...args); Date.now = () => a.request_expires_at_ms + 1; };
  try { await engine.poll(); assert.equal(sends, 0); }
  finally { Date.now = realNow; engine.close(); }
});
