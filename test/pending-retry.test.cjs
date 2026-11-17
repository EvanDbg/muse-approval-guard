"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const { EventEmitter } = require("node:events");
const { Engine } = require("../src/engine.cjs");
const { Store, fault } = require("../src/state.cjs");
const { parseConfig } = require("../src/config.cjs");
const { RpcClient, Inbox } = require("../src/transport.cjs");
const PRIVATE = "PRIVATE_cookie_recipient_subject_token";
const once = { decision: "allow_once" };
const always = scope => ({ decision: "allow_always", always_scope: scope, allow_always_scope: scope });
const card = (extra = {}) => ({ approval_id: "a", status: "pending", ...extra });
const offer = scope => card({ payload: { type: "unrecognized", private: PRIVATE }, decision_options: [{ kind: "allow_always", label: { kind: "allow_always_scoped", scope } }] });
function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pending-retry-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let record = card(), detailCount = 0, listCount = 0;
  const store = new Store(dir), sends = [], connections = [], events = [];
  // Bypass only the new config key here so RED reaches the real old Engine.
  const config = { ...parseConfig({ mode: "approve", approvalStrategy: "upstream", decision: "allow_always", vms: [{ id: "vm-a" }], ...options.config }), upstreamRetryPending: true };
  let engine;
  const factory = async (vm, opts) => {
    connections.push(opts);
    return {
      list: async () => { events.push("list"); listCount++; return options.list?.(listCount) || { pending: [card()], pending_approvals: options.offers || [] }; },
      detail: async id => { events.push("detail:" + id); detailCount++; return options.detail ? options.detail(detailCount, record, engine) : { approval: record }; },
      decide: async (id, params) => {
        events.push("send:" + id); sends.push(params);
        assert.equal(new Store(dir).state.submissions["vm-a:" + id].attempts.at(-1).decision, params.decision);
        if (options.send) return options.send(params, sends.length, value => { record = value; }, engine);
        if (sends.length === 1) throw Object.assign(fault("HTTP_500"), { httpStatus: 500 });
        record = card({ status: "approved", ...params });
      },
      close() {},
    };
  };
  engine = new Engine(config, store, factory);
  const f = { dir, store, config, factory, engine, sends, connections, events, setRecord: v => { record = v; } };
  t.after(() => f.engine.close());
  return f;
}
const saved = f => new Store(f.dir).state.submissions["vm-a:a"];
function restart(f) { f.engine.close(); f.store = new Store(f.dir); f.engine = new Engine(f.config, f.store, f.factory); }
function seed(f, decision = "allow_always", scope = "destination_domain", outcome) {
  f.store.state.submissions["vm-a:a"] = { status: "uncertain", approvalStrategy: "upstream", at: Date.now(), decision,
    ...(decision === "allow_always" ? { expectedScope: scope } : {}), attempts: [{ at: Date.now(), decision, ...(decision === "allow_always" ? { expectedScope: scope } : {}), ...(outcome ? { outcome } : {}) }] };
  f.store.save();
}
test("retry config is default-off and strictly boolean", () => {
  assert.equal(parseConfig({}).upstreamRetryPending, false);
  assert.equal(parseConfig({ upstreamRetryPending: true }).upstreamRetryPending, true);
  assert.throws(() => parseConfig({ upstreamRetryPending: "true" }), { code: "CONFIG_INVALID" });
});
for (const code of ["HTTP_500", "TIMEOUT", "RPC_REJECTED"]) test(`retry ${code} pending authorizes once without definite rejection`, async t => {
  const f = fixture(t, { send: (params, n, set) => { if (n === 1) throw fault(code); set(card({ status: "approved", ...params })); } });
  await f.engine.poll();
  assert.deepEqual(f.sends, [always("destination_domain"), once]);
  assert.equal(saved(f).status, "approved");
  assert.equal(f.connections.at(-1).allowLogin, false);
  assert.equal(f.connections.every(x => x.allowLogin === false), true);
  await f.engine.poll(); assert.equal(f.sends.length, 2);
});
test("retry forces always-first even when legacy configured once", async t => {
  const f = fixture(t, { config: { decision: "allow_once" } }); await f.engine.poll();
  assert.deepEqual(f.sends, [always("destination_domain"), once]);
});
for (const status of ["approved", "allowed", "denied", "cancelled", "timed_out", "expired"]) test(`retry authoritative ${status} after error stops`, async t => {
  const f = fixture(t, { send: (params, n, set) => { set(card({ status, decision: "allow_always", always_scope: "recipient", allow_always_scope: "recipient" })); throw fault("TIMEOUT"); } });
  await f.engine.poll(); await f.engine.poll();
  assert.equal(f.sends.length, 1); assert.equal(saved(f).status, ["approved", "allowed"].includes(status) ? "approved" : status);
  if (["approved", "allowed"].includes(status)) assert.equal(saved(f).scopeConformity, "mismatch");
});
for (const status of ["approved", "denied", "timed_out"]) test(`retry fresh ${status} defeats stale pending before any send`, async t => {
  const f = fixture(t); f.setRecord(card({ status })); await f.engine.poll(); assert.equal(f.sends.length, 0);
});
test("retry unavailable readback waits durably and later resumes once", async t => {
  let unavailable = true;
  const f = fixture(t, { detail: (n, record) => { if (n > 1 && unavailable) throw fault("TIMEOUT"); return { approval: record }; } });
  await f.engine.poll(); assert.equal(f.sends.length, 1);
  const s = saved(f); assert.equal(s.retryWaiting, true); assert.equal(s.lastRetryReason, "detail_unavailable");
  assert.equal(f.engine.pending[0].retryWaiting, true); assert.equal(f.engine.pending[0].eligible, false);
  restart(f); unavailable = false;
  await f.engine.poll(); assert.equal(f.sends.length, 1);
  t.mock.method(Date, "now", () => s.nextRetryAt);
  await f.engine.poll(); assert.deepEqual(f.sends, [always("destination_domain"), once]); assert.equal(saved(f).status, "approved");
});
test("retry malformed initial detail waits without creating a wire intent", async t => {
  const f = fixture(t, { detail: () => ({ approval: card({ approval_id: "other" }) }) });
  await f.engine.poll(); assert.equal(f.sends.length, 0); assert.equal(saved(f).attempts.length, 0); assert.equal(saved(f).retryWaiting, true);
});
for (const outcome of [undefined, { stage: "rpc", code: "HTTP_500" }]) test(`retry old global uncertainty resumes once ${!!outcome}`, async t => {
  const f = fixture(t, { send: (params, n, set) => set(card({ status: "approved", ...params })) }); seed(f, "allow_always", "destination_domain", outcome);
  restart(f); await f.engine.poll(); assert.deepEqual(f.sends, [once]); assert.equal(saved(f).totalAttempts, 2);
});
for (const scope of ["recipient", "destination"]) test(`retry once failure uses only literal current typed offer ${scope}`, async t => {
  const f = fixture(t, { offers: [offer(scope)], send: (params, n, set) => { if (n < 3) throw fault("HTTP_500"); set(card({ status: "approved", ...params })); } });
  await f.engine.poll(); assert.deepEqual(f.sends, [always("destination_domain"), once, always(scope)]);
  assert.equal(f.events.filter(x => x === "list").length, 2);
  assert.equal(saved(f).scopeConformity, "verified"); assert.equal(JSON.stringify(f.store.state).includes(PRIVATE), false);
});
test("retry old once intent resumes current offered scope, not global", async t => {
  const f = fixture(t, { offers: [offer("recipient")], send: (params, n, set) => set(card({ status: "approved", ...params })) });
  seed(f, "allow_once"); restart(f); await f.engine.poll(); assert.deepEqual(f.sends, [always("recipient")]);
});
for (const [name, offers] of [
  ["missing", []], ["ambiguous", [offer("recipient"), offer("destination")]],
  ["invalid token", [offer("recipient/private")]], ["duplicate global", [offer("destination_domain")]],
  ["wrong target", [ { ...offer("recipient"), approval_id: "other" } ]],
  ["raw-only", [ { ...offer("recipient"), payload: undefined } ]],
  ["not offered always", [ { ...offer("recipient"), decision_options: [{ kind: "deny", label: { kind: "allow_always_scoped", scope: "recipient" } }] } ]],
]) test(`retry no invented third request for ${name}`, async t => {
  const f = fixture(t, { offers, send: () => { throw fault("HTTP_500"); } }); await f.engine.poll();
  assert.deepEqual(f.sends, [always("destination_domain"), once]); assert.equal(saved(f).retryWaiting, true);
});
test("retry refreshes offer instead of reusing original typed list", async t => {
  const f = fixture(t, { list: n => ({ pending: [card()], pending_approvals: [offer(n === 1 ? "recipient" : "destination")] }), send: (p, n, set) => { if (n < 3) throw fault("TIMEOUT"); set(card({ status: "approved", ...p })); } });
  await f.engine.poll(); assert.deepEqual(f.sends, [always("destination_domain"), once, always("destination")]);
});
test("retry cycles survive restart with 10/30/60 capped backoff and bounded attempts", async t => {
  let now = Date.now(); t.mock.method(Date, "now", () => now);
  const f = fixture(t, { send: () => { throw fault("HTTP_500"); } });
  for (let cycle = 1; cycle <= 7; cycle++) {
    await f.engine.poll(); const s = saved(f);
    assert.equal(s.totalCycles, cycle); assert.equal(s.totalAttempts, cycle * 2); assert.ok(s.attempts.length <= 8);
    assert.equal(s.nextRetryAt - now, cycle === 1 ? 10000 : cycle === 2 ? 30000 : 60000);
    restart(f); await f.engine.poll(); assert.equal(f.sends.length, cycle * 2);
    now = s.nextRetryAt;
  }
  assert.equal(JSON.stringify(saved(f)).includes(PRIVATE), false);
});
for (const gate of ["readOnly", "observe", "paused", "stopping"]) test(`retry respects ${gate}`, async t => {
  const f = fixture(t); if (gate === "observe") f.config.mode = "observe";
  if (gate === "paused") f.store.state.paused = true;
  if (gate === "stopping") f.engine.close();
  await f.engine.poll({ readOnly: gate === "readOnly" }); assert.equal(f.sends.length, 0);
});
for (const gate of ["paused", "stopping", "observe"]) test(`retry checks ${gate} after detail await`, async t => {
  const f = fixture(t, { detail: (n, record, engine) => { if (gate === "paused") engine.store.state.paused = true; if (gate === "stopping") engine.close(); if (gate === "observe") engine.config.mode = "observe"; return { approval: record }; } });
  await f.engine.poll(); assert.equal(f.sends.length, 0);
});
for (const where of ["list", "detail"]) test(`retry known expired ${where} never sends`, async t => {
  const f = fixture(t, { ...(where === "list" ? { list: () => ({ pending: [card({ request_expires_at_ms: 1 })] }) } : { detail: () => ({ approval: card({ request_expires_at_ms: 1 }) }) }) });
  await f.engine.poll(); assert.equal(f.sends.length, 0);
});
for (const code of ["HTTP_401", "HTTP_403", "HTTP_429", "RATE_LIMIT", "CAPTCHA", "NO_MATCH"]) test(`retry ${code} durably blocks periodic decisions`, async t => {
  const f = fixture(t, { send: () => { throw fault(code); } });
  await f.engine.poll(); restart(f); await f.engine.poll(); assert.equal(f.sends.length, 1); assert.equal(f.engine.upstream, "blocked");
});
for (const code of ["HTTP_401", "HTTP_403", "HTTP_429", "RATE_LIMIT", "CAPTCHA", "NO_MATCH"]) test(`retry recovered durable fatal outcome ${code} cannot bypass breaker`, async t => {
  const f = fixture(t); seed(f, "allow_always", "destination_domain", { code, fallbackReason: "terminal" }); restart(f);
  await f.engine.poll(); assert.equal(f.sends.length, 0); assert.equal(f.engine.upstream, "blocked");
});
test("retry explicit paused breaker reset allows recovered auth intent after fresh pending", async t => {
  const { LoginGuard } = require("../src/auth.cjs");
  const f = fixture(t, { send: (p, n, set) => set(card({ status: "approved", ...p })) });
  seed(f, "allow_always", "destination_domain", { code: "HTTP_403", fallbackReason: "terminal" });
  f.store.state.paused = true; new LoginGuard(f.store).reset();
  assert.ok(Number.isFinite(f.store.state.login.resetAt));
  f.store.state.paused = false; f.store.save(); restart(f); await f.engine.poll(); assert.deepEqual(f.sends, [once]);
});
test("retry fresh expired detail at third stage cannot send offered scope", async t => {
  const f = fixture(t, { offers: [offer("recipient")], detail: n => ({ approval: card(n === 4 ? { request_expires_at_ms: 1 } : {}) }), send: () => { throw fault("HTTP_500"); } });
  await f.engine.poll(); assert.deepEqual(f.sends, [always("destination_domain"), once]); assert.equal(saved(f).status, "expired");
});
test("retry expired during intent fsync never sends", async t => {
  let now = Date.now(); const deadline = now + 1000; t.mock.method(Date, "now", () => now);
  const f = fixture(t, { detail: () => ({ approval: card({ request_expires_at_ms: deadline }) }) }); const event = f.store.event.bind(f.store);
  f.store.event = (name, extra) => { const out = event(name, extra); if (name === "submission_intent") now = deadline; return out; };
  await f.engine.poll(); assert.equal(f.sends.length, 0);
});
for (const failureEvent of ["submission_intent", "submission_outcome", "submission_readback"]) test(`retry ${failureEvent} storage failure closes all writes`, async t => {
  const f = fixture(t); const event = f.store.event.bind(f.store);
  f.store.event = (name, extra) => { if (name === failureEvent) throw fault("STATE_WRITE_FAILED"); return event(name, extra); };
  await f.engine.poll(); await f.engine.poll(); assert.equal(f.engine.stopping, true); assert.equal(f.engine.reason, "STATE_WRITE_FAILED"); assert.equal(f.sends.length, failureEvent === "submission_intent" ? 0 : 1);
});
test("retry real nonroot outcome write denial latches closed after permissions recover", async t => {
  assert.notEqual(process.getuid(), 0, "permission proof requires nonroot runtime");
  const f = fixture(t, { send: () => { fs.chmodSync(f.dir, 0o500); throw fault("HTTP_500"); } });
  try { await f.engine.poll(); } finally { fs.chmodSync(f.dir, 0o700); }
  assert.equal(f.engine.stopping, true); assert.equal(f.engine.reason, "STATE_WRITE_FAILED");
  assert.equal(saved(f).attempts.length, 1); assert.equal(saved(f).attempts[0].outcome, undefined);
  await f.engine.poll(); assert.equal(f.sends.length, 1);
});
test("retry overlap is still single writer", async t => {
  let release; const wait = new Promise(resolve => { release = resolve; });
  const f = fixture(t, { detail: async (n, record) => { if (n === 1) await wait; return { approval: record }; } });
  const first = f.engine.poll(); await f.engine.poll(); release(); await first; assert.equal(f.sends.length, 2);
});
test("retry terminal readback updates the durable last outcome", async t => {
  const f = fixture(t); await f.engine.poll(); assert.equal(saved(f).attempts.at(-1).outcome.readback, "approved");
});
test("retry known list expiry survives missing detail, disappearance and restart", async t => {
  let now = Date.now(), available = false; t.mock.method(Date, "now", () => now);
  const f = fixture(t, { list: () => ({ pending: available ? [] : [card({ request_expires_at_ms: now + 5000 })] }), detail: () => { if (!available) throw fault("TIMEOUT"); return { approval: card() }; } });
  await f.engine.poll(); const wait = saved(f); restart(f); available = true; now = wait.nextRetryAt;
  await f.engine.poll(); assert.equal(f.sends.length, 0); assert.equal(saved(f).status, "expired");
});
test("retry fresh typed detail conflicting with list offer prevents third send", async t => {
  const f = fixture(t, { offers: [offer("recipient")], detail: () => ({ approval: offer("destination") }), send: () => { throw fault("HTTP_500"); } });
  await f.engine.poll(); assert.deepEqual(f.sends, [always("destination_domain"), once]);
});
test("retry auth-blocked cache is not eligible", async t => {
  const f = fixture(t, { send: () => { throw fault("HTTP_403"); } }); await f.engine.poll();
  assert.equal(f.engine.pending[0].eligible, false); assert.equal(f.engine.pending[0].reason, "blocked_auth");
});
test("retry strict strategy ignores the opt-in flag", async t => {
  const f = fixture(t, { config: { approvalStrategy: "strict" } }); await f.engine.poll(); assert.equal(f.sends.length, 0);
});
test("retry retains operator history metadata without resending approved ID", async t => {
  const f = fixture(t); seed(f, "allow_once"); const s = f.store.state.submissions["vm-a:a"];
  s.status = "approved"; s.attempts[0].operator = "owner_pending_retry"; f.store.save(); restart(f);
  await f.engine.poll(); assert.equal(f.sends.length, 0); assert.equal(saved(f).attempts[0].operator, "owner_pending_retry");
});
test("retry initial state ceiling prohibits new intent", async t => {
  const f = fixture(t); for (let i = 0; i < 10000; i++) f.store.state.submissions["other:x" + i] = { status: "approved", at: 1 };
  f.store.save(); await f.engine.poll(); assert.equal(f.sends.length, 0); assert.equal(Object.keys(f.store.state.submissions).length, 10000);
});
test("retry service status exposes durable retry waiting and deadline", async t => {
  const { startService } = require("../src/service.cjs");
  const f = fixture(t, { send: () => { throw fault("HTTP_500"); } }); await f.engine.poll(); f.engine.close();
  const service = await startService({ dataDir: f.dir, config: f.config, clientFactory: f.factory });
  try { const status = service.status(); assert.equal(status.retryWaiting, 1); assert.equal(status.nextRetryAt, saved(f).nextRetryAt); }
  finally { await service.stop(); }
});
for (const failure of ["HTTP500", "TIMEOUT", "contradictory"]) test(`retry real RpcClient ${failure} -> fresh pending -> once approved`, async t => {
  const f = fixture(t); let record = card(); const wire = [], login = [];
  f.engine.close();
  f.engine = new Engine(f.config, f.store, async (vm, opts) => {
    login.push(opts.allowLogin);
    const ws = new EventEmitter(); ws.terminate = () => ws.emit("close"); let sid = 0, req;
    const noise = { encryptHttpRequest: async r => { req = r; return { streamId: ++sid, frames: [Buffer.from("fixture")] }; }, decryptFrame: b => JSON.parse(b.toString()) };
    const frame = (status, body) => ws.emit("message", Buffer.from(JSON.stringify({ streamId: sid, type: "response", status, endBody: true, body: [...Buffer.from(JSON.stringify(body))] })), true);
    ws.send = () => {
      if (req.httpMethod === "POST") {
        const params = JSON.parse(req.body); wire.push(params);
        if (wire.length === 1) {
          if (failure === "TIMEOUT") return; // Real RPC deadline destroys this transport.
          return failure === "HTTP500" ? frame(500, { error: { message: PRIVATE } }) :
            frame(200, { ok: false, approval: { status: "approved", decision: "allow_always" }, error: { message: PRIVATE } });
        }
        record = card({ status: "approved", ...params }); return frame(200, { ok: true });
      }
      frame(200, req.path === "/approvals" ? { pending: [card()] } : { approval: record });
    };
    return new RpcClient(ws, noise, new Inbox(ws, 40), 45);
  });
  await f.engine.poll(); assert.deepEqual(wire, [always("destination_domain"), once]);
  const s = saved(f); assert.equal(s.status, "approved"); assert.equal(s.attempts[0].outcome.httpStatus, failure === "HTTP500" ? 500 : failure === "contradictory" ? 200 : null); assert.equal(s.attempts[0].outcome.definiteRejection, false);
  assert.equal(login.every(x => x === false), true); assert.equal(JSON.stringify(f.store.state).includes(PRIVATE), false);
});
