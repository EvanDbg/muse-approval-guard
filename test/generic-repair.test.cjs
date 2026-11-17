"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const { Inbox, RpcClient } = require("../src/transport.cjs");
const { Engine } = require("../src/engine.cjs");
const { Store, fault } = require("../src/state.cjs");
const { parseConfig } = require("../src/config.cjs");
const PRIVATE = "PRIVATE_CANARY_cookie_recipient_subject_signed_url";
const always = { decision: "allow_always", always_scope: "destination_domain", allow_always_scope: "destination_domain" };
const pending = () => ({ approval_id: "a", status: "pending" });
function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "generic-repair-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir), sends = [], connections = [], wire = [];
  const config = parseConfig({ mode: "approve", approvalStrategy: "upstream", decision: "allow_always", vms: [{ id: "vm-a" }], ...options.config });
  let record = pending(), details = 0, engine;
  const factory = async (vm, opts) => {
    connections.push(opts);
    const ws = new EventEmitter(); let sid = 0, request;
    ws.terminate = () => ws.emit("close");
    const noise = {
      encryptHttpRequest: async req => { request = req; wire.push(req.path); return { streamId: ++sid, frames: [Buffer.from("fixture")] }; },
      decryptFrame: b => JSON.parse(b.toString()),
    };
    const frame = (status, text, endBody = true, type = "response") => ws.emit("message", Buffer.from(JSON.stringify({ streamId: sid, type, status, body: [...Buffer.from(text)], endBody })), true);
    ws.send = () => {
      if (request.httpMethod === "POST") {
        const params = JSON.parse(request.body); sends.push(params);
        options.onSend?.(sends.length, engine);
        if (sends.length === 1 || options.rejectBoth) {
          if (options.after) record = options.after;
          if (options.reset) return frame(null, "", true, "reset");
          frame(options.status ?? 400, options.body ?? JSON.stringify({ error: { code: "invalid_scope", message: PRIVATE } }), !options.incomplete);
        } else { record = { ...pending(), status: "approved", ...params }; frame(200, '{"ok":true}'); }
      } else if (request.path === "/approvals") frame(200, JSON.stringify({ pending: [pending()] }));
      else {
        details++;
        options.onDetail?.(details, engine);
        if (options.readbackFails && details > 1) frame(503, "Unavailable");
        else frame(200, JSON.stringify({ approval: record }));
      }
    };
    return new RpcClient(ws, noise, new Inbox(ws, 40), 45);
  };
  engine = new Engine(config, store, factory);
  t.after(() => engine.close());
  return { dir, store, engine, config, factory, sends, connections, wire, setRecord: value => { record = value; } };
}
const loaded = f => new Store(f.dir).state.submissions["vm-a:a"];
for (const [label, status, body, envelope] of [
  ["plain human rejection", 400, "Always scope is not supported. " + PRIVATE, "text"],
  ["JSON human message", 422, JSON.stringify({ message: "Unsupported always scope. " + PRIVATE }), "json_object"],
  ["JSON error string", 400, JSON.stringify({ error: "Always scope is not supported. " + PRIVATE }), "json_object"],
  ["JSON string", 422, JSON.stringify("Unsupported scope. " + PRIVATE), "json_string"],
  ["application ok false", 200, JSON.stringify({ ok: false, message: PRIVATE }), "json_object"],
  ["application explicit error", 200, JSON.stringify({ error: { code: "invalid_scope", message: PRIVATE } }), "json_object"],
  ["application nested error", 200, JSON.stringify({ result: { ok: false, error: { message: PRIVATE } } }), "json_object"],
]) test("generic rejection to once via real RPC: " + label, async t => {
  const f = fixture(t, { status, body }); await f.engine.poll();
  assert.deepEqual(f.sends, [always, { decision: "allow_once" }]);
  const s = loaded(f), d = s.attempts[0].outcome;
  assert.equal(s.status, "approved"); assert.equal(s.expectedScope, undefined);
  assert.equal(d.httpStatus, status); assert.equal(d.envelope, envelope);
  assert.equal(d.definiteRejection, true); assert.equal(d.fallbackReason, "eligible");
  assert.equal(d.readback, "pending_uncommitted"); assert.equal(d.stage, "response");
  assert.equal(s.attempts[1].outcome.readback, "approved");
  assert.equal(f.connections[1].allowLogin, false);
  assert.equal(JSON.stringify([s, f.store.state.history, f.engine.pending]).includes(PRIVATE), false);
  f.engine.close(); const restart = new Engine(f.config, new Store(f.dir), f.factory);
  await restart.poll(); restart.close(); assert.equal(f.sends.length, 2);
});
for (const [label, patch, scopeConformity, decisionConformity] of [
  ["scope mismatch", { ...always, always_scope: "destination", allow_always_scope: "destination" }, "mismatch", "verified"],
  ["missing alias", { decision: "allow_always", always_scope: "destination_domain" }, "unknown", "verified"],
  ["different aliases", { ...always, allow_always_scope: "recipient" }, "mismatch", "verified"],
  ["missing decision", { always_scope: "destination_domain", allow_always_scope: "destination_domain" }, "unknown", "unknown"],
  ["different decision", { ...always, decision: "allow_once" }, "unknown", "mismatch"],
  ["matching", always, "verified", "verified"],
]) test("approved independent of conformity: " + label, async t => {
  const f = fixture(t, { after: { ...pending(), status: "approved", ...patch } });
  await f.engine.poll(); const s = loaded(f);
  assert.equal(f.sends.length, 1); assert.equal(s.status, "approved");
  assert.equal(s.scopeConformity, scopeConformity); assert.equal(s.decisionConformity, decisionConformity);
  assert.equal(s.expectedScope, "destination_domain");
  assert.equal(s.returnedScopes.always_scope, patch.always_scope ?? null);
  assert.equal(s.returnedScopes.allow_always_scope, patch.allow_always_scope ?? null);
  assert.equal(s.attempts[0].outcome.fallbackReason, "already_resolved");
  await f.engine.poll(); assert.equal(f.sends.length, 1);
});
for (const [label, options] of [
  ["success contradiction", { status: 200, body: '{"ok":true,"error":"invalid_scope"}' }],
  ["approval contradiction", { status: 200, body: '{"ok":false,"approval":{"status":"approved"}}' }],
  ["nested success contradiction", { status: 400, body: '{"error":{"code":"invalid_scope"},"result":{"success":true}}' }],
  ["HTTP 503", { status: 503, body: JSON.stringify({ error: PRIVATE }) }],
  ["malformed 2xx", { status: 200, body: '{"error":' }],
  ["malformed 400", { status: 400, body: '{"error":' }],
  ["unrecognized plain body", { body: "not-json" }],
  ["incomplete rejection", { incomplete: true }],
  ["reset", { reset: true }],
]) test("ambiguous result suppresses fallback with durable diagnostics: " + label, async t => {
  const f = fixture(t, options); await f.engine.poll(); const s = loaded(f);
  assert.equal(f.sends.length, 1); assert.equal(s.status, "uncertain");
  assert.equal(s.attempts[0].outcome.definiteRejection, false);
  assert.equal(s.attempts[0].outcome.fallbackReason, "not_definite");
  if (!options.reset) assert.equal(s.attempts[0].outcome.httpStatus, options.status ?? 400);
  if (options.incomplete) { assert.equal(s.attempts[0].outcome.envelope, "incomplete"); assert.equal(s.attempts[0].outcome.code, "TIMEOUT"); }
  assert.equal(JSON.stringify(s).includes(PRIVATE), false);
  f.engine.close(); const restart = new Engine(f.config, new Store(f.dir), f.factory);
  await restart.poll(); restart.close(); assert.equal(f.sends.length, 1);
});
for (const [token, code] of [["HTTP_401", "HTTP_401"], ["forbidden", "HTTP_403"], ["HTTP_429", "RATE_LIMIT"], ["captcha_required", "CAPTCHA"], ["hatch_vm_auth_no_match", "NO_MATCH"]]) {
  for (const status of [200, 400, 422, 503]) {
    for (const shape of ["message", "nested", "string"]) test(`terminal aliases ${status}/${token}/${shape}`, async t => {
      const value = `${token}: ${PRIVATE}`;
      const body = JSON.stringify(shape === "message" ? { ok: false, message: value } : shape === "nested" ? { code: "invalid_scope", error: { details: { message: value } } } : value);
      const f = fixture(t, { status, body }); await f.engine.poll(); const d = loaded(f).attempts[0].outcome;
      assert.equal(f.sends.length, 1); assert.equal(d.code, code); assert.equal(d.definiteRejection, false);
      assert.equal(d.fallbackReason, "terminal"); assert.equal(d.httpStatus, status);
      assert.equal(JSON.stringify(f.store.state).includes(PRIVATE), false);
    });
  }
}
for (const status of [401, 403, 429]) test("HTTP auth status with complete body retained " + status, async t => {
  const f = fixture(t, { status, body: PRIVATE }); await f.engine.poll();
  const d = loaded(f).attempts[0].outcome;
  assert.equal(d.httpStatus, status); assert.equal(d.fallbackReason, "terminal"); assert.equal(f.sends.length, 1);
});
test("readback failure retained, never fallback", async t => {
  const f = fixture(t, { readbackFails: true }); await f.engine.poll();
  const d = loaded(f).attempts[0].outcome;
  assert.equal(d.definiteRejection, true); assert.equal(d.readback, "unavailable"); assert.equal(d.fallbackReason, "readback_unavailable");
  assert.equal(f.sends.length, 1);
});
test("unknown upstream code is fixed OTHER, not arbitrary token", async t => {
  const f = fixture(t, { body: JSON.stringify({ code: PRIVATE }), config: { upstreamFallbackOnce: false } });
  await f.engine.poll(); const d = loaded(f).attempts[0].outcome;
  assert.equal(d.code, "OTHER"); assert.equal(d.fallbackReason, "disabled"); assert.equal(JSON.stringify(f.store.state).includes(PRIVATE), false);
});
test("known unsupported-scope code distinguishable after restart", async t => {
  const f = fixture(t); await f.engine.poll();
  assert.equal(loaded(f).attempts[0].outcome.code, "INVALID_SCOPE");
});
for (const attempt of [1, 2]) test("outcome persistence failure latches and restores memory at attempt " + attempt, async t => {
  const f = fixture(t, { rejectBoth: true });
  const event = f.store.event.bind(f.store); let outcomes = 0;
  f.store.event = (name, extra) => {
    if (name === "submission_outcome" && ++outcomes === attempt) { f.store.state.history.push({ at: Date.now(), event: "uncommitted" }); throw fault("STATE_WRITE_FAILED"); }
    event(name, extra);
  };
  await f.engine.poll();
  assert.equal(f.sends.length, attempt); assert.equal(f.engine.stopping, true); assert.equal(f.engine.reason, "STATE_WRITE_FAILED");
  assert.deepEqual(f.store.state.submissions, new Store(f.dir).state.submissions);
  assert.equal(f.store.state.history.some(x => x.event === "uncommitted"), false);
  await f.engine.poll(); assert.equal(f.sends.length, attempt);
  const restart = new Engine(f.config, new Store(f.dir), f.factory); await restart.poll(); restart.close(); assert.equal(f.sends.length, attempt);
});
for (const stage of ["submission_outcome", "fallback_evaluated", "submission_intent"]) test("crash after durable boundary quarantines: " + stage, async t => {
  const f = fixture(t); const event = f.store.event.bind(f.store); let intents = 0;
  f.store.event = (name, extra) => { event(name, extra); if (name === "submission_intent") intents++; if (name === stage && (stage !== "submission_intent" || intents === 2)) f.engine.close(); };
  await f.engine.poll(); assert.equal(f.sends.length, 1);
  const restart = new Engine(f.config, new Store(f.dir), f.factory); await restart.poll(); restart.close(); assert.equal(f.sends.length, 1);
});
for (const [label, body] of [
  ["array terminal", { error: { details: [{ message: "captcha_required " + PRIVATE }] } }],
  ["numeric nested terminal", { error: { status: 429, message: PRIVATE } }],
]) test("terminal nested container: " + label, async t => {
  const f = fixture(t, { status: 200, body: JSON.stringify(body) }); await f.engine.poll();
  assert.equal(f.sends.length, 1); assert.equal(loaded(f).attempts[0].outcome.fallbackReason, "terminal");
});
for (const body of [
  { error: { code: 401 } }, { error: { error_code: "captcha_required" } },
  { error: { errorCode: "no_match" } }, { error: "Authentication required" },
  { error: { message: "Session expired" } }, { ok: false, message: "Not authenticated" },
]) test("authentication alias never creates fallback: " + JSON.stringify(body), async t => {
  const f = fixture(t, { status: 200, body: JSON.stringify(body) }); await f.engine.poll();
  assert.equal(f.sends.length, 1); assert.equal(loaded(f).attempts[0].outcome.fallbackReason, "terminal");
});
for (const body of ['{"error":{}}', '{"error":[]}', '{"error":true}']) test("malformed application error stays rejected without certainty: " + body, async t => {
  const f = fixture(t, { status: 200, body }); await f.engine.poll();
  const d = loaded(f).attempts[0].outcome;
  assert.equal(d.code, "RPC_REJECTED"); assert.equal(d.definiteRejection, false); assert.equal(f.sends.length, 1);
});
for (const status of [401, 403, 429]) test("incomplete auth headers still suppress and classify terminal " + status, async t => {
  const f = fixture(t, { status, incomplete: true }); await f.engine.poll();
  const d = loaded(f).attempts[0].outcome;
  assert.equal(f.sends.length, 1); assert.equal(d.fallbackReason, "terminal"); assert.equal(d.envelope, "incomplete");
});
for (const body of ['{"success":false}', '{"error":{}}', '{"error":[]}', '{"ok":false,"result":{"approval":{"status":"approved"}}}']) test("ambiguous application response never explicit: " + body, async t => {
  const f = fixture(t, { status: 200, body }); await f.engine.poll();
  assert.equal(f.sends.length, 1); assert.equal(loaded(f).attempts[0].outcome.definiteRejection, false);
});
for (const attempt of [1, 2]) test("real filesystem outcome failure blocks further calls " + attempt, async t => {
  assert.notEqual(process.getuid?.(), 0, "run as nonroot");
  const f = fixture(t, { onSend: n => { if (n === attempt) fs.chmodSync(f.dir, 0o500); } });
  try {
    await f.engine.poll(); assert.equal(f.sends.length, attempt); assert.equal(f.engine.reason, "STATE_WRITE_FAILED");
    assert.equal(f.engine.stopping, true); assert.equal(f.store.state.submissions["vm-a:a"].attempts.at(-1).outcome, undefined);
  } finally { fs.chmodSync(f.dir, 0o700); }
  await f.engine.poll(); assert.equal(f.sends.length, attempt);
  assert.deepEqual(f.store.state.submissions, new Store(f.dir).state.submissions);
});
for (const stage of ["submission_readback", "fallback_evaluated"]) test("diagnostic boundary failure latches: " + stage, async t => {
  const f = fixture(t), event = f.store.event.bind(f.store);
  f.store.event = (name, extra) => { if (name === stage) throw fault("STATE_WRITE_FAILED"); event(name, extra); };
  await f.engine.poll(); assert.equal(f.sends.length, 1); assert.equal(f.engine.stopping, true);
  assert.deepEqual(f.store.state.submissions, new Store(f.dir).state.submissions);
});
test("cached status separates approved scope mismatch and unresolved", async t => {
  const { startService } = require("../src/service.cjs");
  const f = fixture(t, { after: { ...pending(), status: "approved", decision: "allow_always", always_scope: "destination", allow_always_scope: "destination" } });
  await f.engine.poll(); f.engine.close();
  f.store.state.submissions["vm-a:old"] = { at: Date.now(), status: "uncertain" }; f.store.save();
  const service = await startService({ dataDir: f.dir, config: { ...f.config, mode: "observe" }, clientFactory: f.factory });
  try { assert.equal(service.status().approvedScopeMismatch, 1); assert.equal(service.status().uncertain, 1); }
  finally { await service.stop(); }
});
test("diagnostic growth cannot write a ledger larger than Store can reload", t => {
  const f = fixture(t);
  const before = fs.readFileSync(f.store.file);
  // Existing state permits bounded event count, not bounded event byte length.
  // Exercise the shared byte ceiling so many bounded diagnostics cannot cross it.
  f.store.state.history = [{ at: Date.now(), event: "x".repeat(8 * 1024 * 1024) }];
  assert.throws(() => f.store.save(), { code: "STATE_INVALID" });
  assert.deepEqual(fs.readFileSync(f.store.file), before);
  assert.deepEqual(new Store(f.dir).state.submissions, {});
});
test("old uncertain pending record without rejection proof stays manual", async t => {
  const f = fixture(t); f.store.state.submissions["vm-a:a"] = { status: "uncertain", at: Date.now(), decision: "allow_always", expectedScope: "destination_domain", approvalStrategy: "upstream", attempts: [{ decision: "allow_always", at: Date.now() }] }; f.store.save();
  await f.engine.poll(); assert.equal(f.sends.length, 0); assert.equal(loaded(f).status, "uncertain");
});
test("old uncertain approved record reconciles scope mismatch without sending", async t => {
  const f = fixture(t); f.store.state.submissions["vm-a:a"] = { status: "uncertain", at: Date.now(), decision: "allow_always", expectedScope: "destination_domain", approvalStrategy: "upstream" }; f.store.save();
  f.setRecord({ ...pending(), status: "approved", decision: "allow_always", always_scope: "destination", allow_always_scope: "destination" });
  await f.engine.poll(); assert.equal(f.sends.length, 0); assert.equal(loaded(f).status, "approved"); assert.equal(loaded(f).scopeConformity, "mismatch");
});
