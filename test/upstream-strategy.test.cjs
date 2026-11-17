"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { parseConfig } = require("../src/config.cjs");
const { Engine } = require("../src/engine.cjs");
const { Store, fault } = require("../src/state.cjs");
const { makeOnboardingCheck } = require("../src/provider.cjs");
const always = scope => ({ decision: "allow_always", always_scope: scope, allow_always_scope: scope });
const rejection = (code = "HTTP_400") => Object.assign(fault(code), { definiteRejection: true, httpStatus: Number(code.slice(5)) });
const card = (id = "a", extra = {}) => ({ approval_id: id, status: "pending", ...extra });
function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "upstream-strategy-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = parseConfig({ mode: "approve", vms: [{ id: "vm-a" }], approvalStrategy: "upstream", decision: "allow_always", ...options.config });
  const store = new Store(dir), sends = [], connections = [], details = [];
  const records = new Map();
  let engine;
  const factory = async (vm, opts) => {
    const connection = { ...opts, closed: false };
    connections.push(connection);
    options.connect?.(engine, connections.length);
    return {
      list: async () => options.list || { pending: [card()] },
      detail: async id => {
        details.push(id);
        return options.detail ? options.detail(id, details.length, records, engine) : { approval: records.get(id) || card(id) };
      },
      decide: async (id, params) => {
        assert.equal(connection.closed, false, "must reconnect closed transport");
        sends.push({ id, params: { ...params } });
        if (options.decide) return options.decide(id, params, sends.length, records, engine);
        records.set(id, { ...card(id), status: "approved", ...params });
      },
      close() { connection.closed = true; },
    };
  };
  engine = new Engine(config, store, factory);
  t.after(() => engine.close());
  return { engine, store, sends, connections, details, records, dir, factory, config };
}
test("strategy configuration is explicit, bounded and strict by default", () => {
  const defaults = parseConfig({});
  assert.equal(defaults.approvalStrategy, "strict");
  assert.equal(defaults.upstreamScope, "destination_domain");
  assert.equal(defaults.upstreamFallbackOnce, true);
  assert.equal(parseConfig({ approvalStrategy: "upstream", upstreamScope: "recipient" }).upstreamScope, "recipient");
  for (const raw of [
    { approvalStrategy: "other" }, { upstreamScope: "" }, { upstreamScope: " recipient" },
    { upstreamScope: "x".repeat(65) }, { upstreamScope: {} }, { upstreamFallbackOnce: "true" },
    { approvalStrategy: "upstream", decision: "prefer_always" },
    { approvalStrategy: "upstream", hostnames: [] }, { approvalStrategy: "upstream", hostnames: ["example.test"] },
  ]) assert.throws(() => parseConfig(raw), { code: "CONFIG_INVALID" });
});
test("upstream merges six raw and three typed IDs, ignoring schemas, options and labels", async t => {
  const raw = Array.from({ length: 6 }, (_, i) => card("id" + i, { type: "arbitrary", metadata: { secret: "PRIVATE_SENTINEL" } }));
  const typed = raw.slice(0, 3).map(a => ({ ...a, payload: { type: "unknown" }, decision_options: ["deny"] }));
  const f = fixture(t, { list: { pending: raw, pending_approvals: typed } });
  await f.engine.poll();
  assert.equal(f.sends.length, 6);
  for (const send of f.sends) assert.deepEqual(send.params, always("destination_domain"));
  assert.equal(new Set(f.sends.map(s => s.id)).size, 6);
  assert.equal(Object.values(f.store.state.submissions).filter(s => s.status === "approved").length, 6);
  assert.equal(JSON.stringify([f.engine.pending, f.store.state]).includes("PRIVATE_SENTINEL"), false);
});
for (const extra of [
  { payload: { type: "gmail_recipient", gmail_recipient_payload: { recipient: "PRIVATE_SENTINEL" } }, decision_options: [{ kind: "allow_always", label: { kind: "allow_always_scoped", scope: "recipient" } }] },
  { type: "network", host: "changed.test", decision_options: [{ kind: "allow_always", label: { kind: "allow_always_scoped", scope: "destination" } }] },
  { type: "future_type", feed_reader_grant_eligible: true, space_reader_grant_eligible: true, permission_unknown: {} },
]) test("upstream ignores target shape and scoped labels: " + (extra.type || "gmail"), async t => {
  const f = fixture(t, { list: { pending_approvals: [card("a", extra)] } });
  await f.engine.poll();
  assert.deepEqual(f.sends, [{ id: "a", params: always("destination_domain") }]);
});
test("configured global scope is literal and not inferred from card type", async t => {
  const f = fixture(t, { config: { upstreamScope: "recipient" } });
  await f.engine.poll();
  assert.deepEqual(f.sends[0].params, always("recipient"));
  assert.equal(f.store.state.submissions["vm-a:a"].expectedScope, "recipient");
});
test("once sends no scopes and never falls back", async t => {
  const f = fixture(t, { config: { decision: "allow_once" }, decide: async () => { throw rejection(); } });
  await f.engine.poll();
  assert.deepEqual(f.sends, [{ id: "a", params: { decision: "allow_once" } }]);
});
for (const code of ["HTTP_400", "HTTP_422"]) test("definite " + code + " on once-only connector reconnects and falls back once", async t => {
  const f = fixture(t, {
    list: { pending: [card("a", { type: "connector", decision_options: ["allow_once"] })] },
    decide: async (id, params, n, records) => {
      if (n === 1) throw rejection(code);
      records.set(id, { ...card(id), status: "approved", ...params });
    },
  });
  await f.engine.poll();
  assert.deepEqual(f.sends.map(s => s.params), [always("destination_domain"), { decision: "allow_once" }]);
  assert.equal(f.connections[0].closed, true);
  assert.equal(f.connections[1].allowLogin, false);
  const s = f.store.state.submissions["vm-a:a"];
  assert.equal(s.status, "approved");
  assert.equal(s.decision, "allow_once");
  assert.equal(s.expectedScope, undefined);
  assert.equal(s.approvalStrategy, "upstream");
  assert.deepEqual(s.attempts.map(a => a.decision), ["allow_always", "allow_once"]);
  await f.engine.poll();
  assert.equal(f.sends.length, 2);
});
for (const code of ["TIMEOUT", "RPC_RESET", "WS_CLOSED", "HTTP_500", "HTTP_401", "HTTP_403", "HTTP_429", "RATE_LIMIT", "CAPTCHA", "NO_MATCH", "RPC_SCHEMA", "HTTP_400"]) {
  test("no blind fallback or restart resend for " + code, async t => {
    const f = fixture(t, { decide: async () => { throw fault(code); } });
    await f.engine.poll();
    assert.equal(f.sends.length, 1);
    assert.equal(f.store.state.submissions["vm-a:a"].status, "uncertain");
    f.engine.close();
    const reloaded = new Engine(f.config, new Store(f.dir), f.factory);
    await reloaded.poll(); reloaded.close();
    assert.equal(f.sends.length, 1);
  });
}
test("disabled fallback never sends once", async t => {
  const f = fixture(t, { config: { upstreamFallbackOnce: false }, decide: async () => { throw rejection(); } });
  await f.engine.poll(); assert.equal(f.sends.length, 1);
});
test("ambiguous send may reconcile confirmed permanent approval but never sends twice", async t => {
  const f = fixture(t, { decide: async (id, params, n, records) => {
    records.set(id, { ...card(id), status: "approved", ...params }); throw fault("TIMEOUT");
  } });
  await f.engine.poll();
  assert.equal(f.sends.length, 1);
  assert.equal(f.store.state.submissions["vm-a:a"].status, "approved");
});
for (const after of [
  card("changed"), card("a", { status: "approved" }), card("a", { request_expires_at_ms: 1 }),
  card("a", { decision: "allow_always" }), card("a", { always_scope: "destination_domain" }),
  card("a", { allow_always_scope: "destination_domain" }),
]) test("rejected send does not fall back when fresh detail is not uncommitted pending: " + JSON.stringify(after), async t => {
  const f = fixture(t, { decide: async () => { throw rejection(); }, detail: async (id, n) => ({ approval: n === 1 ? card(id) : after }) });
  await f.engine.poll(); assert.equal(f.sends.length, 1);
});
for (const patch of [
  {}, { decision: "allow_once" }, { decision: "allow_always" },
  { ...always("recipient") }, { decision: "allow_always", always_scope: "destination_domain" },
]) test("approved action keeps permanence unverified without exact decision and both scope aliases: " + JSON.stringify(patch), async t => {
  const f = fixture(t, { decide: async (id, params, n, records) => records.set(id, { ...card(id), status: "approved", ...patch }) });
  await f.engine.poll(); assert.equal(f.sends.length, 1);
  // v0.4.1: action approval and grant conformity are independent facts.
  assert.equal(f.store.state.submissions["vm-a:a"].status, "approved");
  assert.notEqual(f.store.state.submissions["vm-a:a"].scopeConformity, "verified");
});
for (const attempt of [1, 2]) test("restart quarantines uncertain attempt " + attempt, async t => {
  const f = fixture(t, { decide: async (id, params, n) => { throw n === 1 && attempt === 2 ? rejection() : fault("TIMEOUT"); } });
  await f.engine.poll(); assert.equal(f.sends.length, attempt);
  f.engine.close();
  const reloaded = new Engine(f.config, new Store(f.dir), f.factory);
  await reloaded.poll(); await reloaded.poll(); reloaded.close();
  assert.equal(f.sends.length, attempt);
});
for (const attempt of [1, 2]) test("failed durable intent " + attempt + " latches closed before send", async t => {
  const f = fixture(t, { decide: async () => { throw rejection(); } });
  const event = f.store.event.bind(f.store); let intents = 0;
  f.store.event = (name, extra) => {
    if (name === "submission_intent" && ++intents === attempt) throw fault("STATE_WRITE_FAILED");
    return event(name, extra);
  };
  await f.engine.poll();
  assert.equal(f.sends.length, attempt - 1);
  assert.equal(f.engine.stopping, true);
  assert.equal(f.store.state.paused, true);
  assert.equal(f.engine.reason, "STATE_WRITE_FAILED");
});
for (const gate of ["paused", "readOnly", "observe", "stopping", "terminal"]) test("gate " + gate + " blocks upstream sends", async t => {
  const f = fixture(t, { config: gate === "observe" ? { mode: "observe" } : {} });
  if (gate === "paused") f.store.state.paused = true;
  if (gate === "stopping") f.engine.close();
  if (gate === "terminal") f.store.state.login.terminal = "CAPTCHA";
  await f.engine.poll({ readOnly: gate === "readOnly" });
  assert.equal(f.sends.length, 0);
});
for (const stage of ["detail", "intent1", "freshDetail", "intent2", "reconnect"]) {
  for (const gate of ["paused", "stopping"]) test(gate + " arriving during " + stage + " blocks next send", async t => {
    const stop = e => gate === "paused" ? e.store.state.paused = true : e.close();
    const f = fixture(t, {
      decide: async () => { throw rejection(); },
      connect: (engine, n) => { if (stage === "reconnect" && n === 2) stop(engine); },
      detail: async (id, n, records, engine) => {
        if ((stage === "detail" && n === 1) || (stage === "freshDetail" && n === 2)) stop(engine);
        return { approval: card(id) };
      },
    });
    const event = f.store.event.bind(f.store); let n = 0;
    f.store.event = (name, extra) => { event(name, extra); if (name === "submission_intent" && stage === "intent" + (++n)) stop(f.engine); };
    await f.engine.poll();
    assert.equal(f.sends.length, ["detail", "intent1"].includes(stage) ? 0 : 1);
  });
}
test("invalid IDs are skipped literally without normalizing or poisoning valid entries", async t => {
  const f = fixture(t, { list: { pending: [null, 1, {}, ...[1, " a", "a ", "a/b", "a%2Fb", "", "x".repeat(129)].map(approval_id => ({ approval_id })), card("Good_ID-1")] } });
  await f.engine.poll();
  assert.deepEqual(f.sends.map(s => s.id), ["Good_ID-1"]);
});
for (const list of [{}, [], { pending: {} }, { pending: [], pending_approvals: null }, { schema_version: 2, pending: [] }, { pending: Array(2001).fill(card()) }]) {
  test("malformed or oversized root fails closed: " + JSON.stringify(list).slice(0, 70), async t => {
    const f = fixture(t, { list }); await f.engine.poll();
    assert.equal(f.sends.length, 0); assert.equal(f.engine.upstream, "degraded");
  });
}
for (const where of ["list", "detail", "intent"]) test("known expiration at " + where + " blocks send", async t => {
  const expires = Date.now() + 60000, realNow = Date.now;
  const f = fixture(t, {
    list: { pending: [card("a", { request_expires_at_ms: where === "list" ? 1 : expires })] },
    detail: async id => ({ approval: card(id, { request_expires_at_ms: where === "detail" ? 1 : expires }) }),
  });
  if (where === "intent") {
    const event = f.store.event.bind(f.store);
    f.store.event = (...args) => { event(...args); Date.now = () => expires + 1; };
  }
  try { await f.engine.poll(); assert.equal(f.sends.length, 0); }
  finally { Date.now = realNow; }
});

test("upstream read-only onboarding uses ID union rather than strict view comparison", async t => {
  const f = fixture(t);
  let closed = false, sends = 0;
  const check = makeOnboardingCheck({
    store: f.store, approvalStrategy: "upstream",
    http: async () => ({ json: { vms: [{ id: "vm-a" }] }, cookies: [] }),
    connectImpl: async () => ({
      list: async () => ({ pending: [card("a", { type: "old", host: "old.test" })], pending_approvals: [card("a", { type: "new", host: "new.test" })] }),
      decide: async () => { sends++; }, close: () => { closed = true; },
    }),
  });
  const result = await check("synthetic-session", { id: "vm-a" });
  assert.equal(result.vmChecked, true);
  assert.equal(sends, 0);
  assert.equal(closed, true);
});
test("legacy permanent ledger missing expected scope records approval but unknown conformity", async t => {
  const f = fixture(t);
  f.store.state.submissions["vm-a:a"] = { status: "uncertain", at: Date.now(), decision: "allow_always" };
  f.store.save();
  f.records.set("a", { ...card(), status: "approved", ...always("destination_domain") });
  await f.engine.poll();
  assert.equal(f.sends.length, 0);
  assert.equal(f.store.state.submissions["vm-a:a"].status, "approved");
  assert.equal(f.store.state.submissions["vm-a:a"].scopeConformity, "unknown");
});
for (const attempt of [1, 2]) test("crash after committed intent " + attempt + " cannot resend on restart", async t => {
  const f = fixture(t, { decide: async () => { throw rejection(); } });
  let intents = 0;
  const event = f.store.event.bind(f.store);
  f.store.event = (name, extra) => { event(name, extra); if (name === "submission_intent" && ++intents === attempt) f.engine.close(); };
  await f.engine.poll();
  assert.equal(f.sends.length, attempt - 1);
  const reloaded = new Engine(f.config, new Store(f.dir), f.factory);
  await reloaded.poll(); reloaded.close();
  assert.equal(f.sends.length, attempt - 1);
  assert.equal(new Store(f.dir).state.submissions["vm-a:a"].attempts.length, attempt);
});
for (const attempt of [1, 2]) test("real filesystem rejection at intent " + attempt + " stops before write", async t => {
  if (process.getuid?.() === 0) return t.skip("requires nonroot filesystem permissions");
  const f = fixture(t, { decide: async () => { throw rejection(); } });
  let intents = 0;
  const event = f.store.event.bind(f.store);
  f.store.event = (name, extra) => {
    if (name === "submission_intent" && ++intents === attempt) fs.chmodSync(f.dir, 0o500);
    event(name, extra);
  };
  try {
    await f.engine.poll();
    assert.equal(f.sends.length, attempt - 1);
    assert.equal(f.engine.reason, "STATE_WRITE_FAILED");
    assert.equal(f.engine.stopping, true);
  } finally { fs.chmodSync(f.dir, 0o700); }
  await f.engine.poll();
  assert.equal(f.sends.length, attempt - 1);
  if (attempt === 2) {
    const reloaded = new Engine(f.config, new Store(f.dir), f.factory);
    await reloaded.poll(); reloaded.close();
    assert.equal(f.sends.length, 1);
  }
});
test("failed reconciliation commit never reports approved from memory", async t => {
  const f = fixture(t);
  const event = f.store.event.bind(f.store);
  f.store.event = (name, extra) => { if (name === "reconciled") throw fault("STATE_WRITE_FAILED"); return event(name, extra); };
  await f.engine.poll();
  assert.equal(f.sends.length, 1);
  assert.equal(f.store.state.submissions["vm-a:a"].status, "uncertain");
  assert.equal(f.engine.reason, "STATE_WRITE_FAILED");
  assert.equal(f.engine.stopping, true);
});
test("legacy intent records approval without claiming a missing decision is verified", async t => {
  const f = fixture(t);
  f.store.state.submissions["vm-a:a"] = { status: "uncertain", at: Date.now() };
  f.store.save(); f.records.set("a", { ...card(), status: "approved" });
  await f.engine.poll();
  assert.equal(f.sends.length, 0);
  assert.equal(f.store.state.submissions["vm-a:a"].status, "approved");
  assert.equal(f.store.state.submissions["vm-a:a"].scopeConformity, "unknown");
});
test("expiration during durable fallback transition leaves second intent unsent", async t => {
  const expires = Date.now() + 60000, realNow = Date.now;
  const f = fixture(t, { decide: async () => { throw rejection(); }, detail: async id => ({ approval: card(id, { request_expires_at_ms: expires }) }) });
  let n = 0; const event = f.store.event.bind(f.store);
  f.store.event = (name, extra) => { event(name, extra); if (name === "submission_intent" && ++n === 2) Date.now = () => expires + 1; };
  try { await f.engine.poll(); assert.equal(f.sends.length, 1); }
  finally { Date.now = realNow; }
  assert.equal(f.store.state.submissions["vm-a:a"].attempts.length, 2);
});
for (const approval of [card("wrong"), card("a", { status: "approved" }), card("a", { status: "denied" }), { approval_id: "a" }]) {
  test("light authoritative preflight rejects changed ID or nonpending: " + JSON.stringify(approval), async t => {
    const f = fixture(t, { detail: async () => ({ approval }) }); await f.engine.poll();
    assert.equal(f.sends.length, 0);
    assert.equal(Object.keys(f.store.state.submissions).length, 0);
  });
}
test("approved permanent readback after definite rejection never falls back", async t => {
  const f = fixture(t, { decide: async (id, params, n, records) => { records.set(id, { ...card(id), status: "approved", ...params }); throw rejection(); } });
  await f.engine.poll(); assert.equal(f.sends.length, 1);
  assert.equal(f.store.state.submissions["vm-a:a"].status, "approved");
});
test("existing upstream intent keeps separate conformity reporting after strategy change", async t => {
  const f = fixture(t, { decide: async () => { throw fault("TIMEOUT"); } });
  await f.engine.poll();
  f.engine.config.approvalStrategy = "strict";
  f.records.set("a", { ...card(), status: "approved" });
  await f.engine.reconcile(await f.engine.client({ id: "vm-a" }, false), "vm-a:a", "a");
  assert.equal(f.store.state.submissions["vm-a:a"].status, "approved");
  assert.equal(f.store.state.submissions["vm-a:a"].decisionConformity, "unknown");
  assert.equal(f.store.state.submissions["vm-a:a"].scopeConformity, "unknown");
});
