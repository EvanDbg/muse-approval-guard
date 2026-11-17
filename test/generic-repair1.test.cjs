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

// Independently enumerated protocol fixtures, not sourced from implementation enums.
const claims = [
  ...["allow_once", "allow_always", "allow_session", "auto_allow", "allow_today", "deny", "deny_always", PRIVATE, "", false, {}, []].map(decision => ({ decision })),
  ...["approved", "allowed", "success", PRIVATE, "", false, {}, []].map(status => ({ status })),
  { ok: "true" }, { success: "true" },
  { always_scope: "destination_domain" }, { allow_always_scope: "destination_domain" },
  { applied_rule_entries: [{ private: PRIVATE }] },
];
for (const [i, claim] of claims.entries()) {
    for (const [shape, status] of [["approval", 200], ["nested", 422]]) test(`repair1 ambiguous/decided claim ${i}/${status}/${shape}`, async t => {
      const body = JSON.stringify(shape === "approval" ? { ok: false, approval: claim } :
        { error: { code: "invalid_scope", details: [{ result: { approval: claim } }] } });
      const f = fixture(t, { status, body });
      await f.engine.poll();
      assert.deepEqual(f.sends, [always], "a claimed outcome cannot authorize a second decision");
      const s = loaded(f), d = s.attempts[0].outcome;
      assert.equal(s.status, "uncertain"); assert.equal(d.definiteRejection, false);
      assert.equal(d.fallbackReason, "not_definite"); assert.equal(d.readback, "pending_uncommitted");
      assert.equal(JSON.stringify(f.store.state).includes(PRIVATE), false);
      f.engine.close();
      const restart = new Engine(f.config, new Store(f.dir), f.factory);
      await restart.poll(); restart.close(); assert.equal(f.sends.length, 1);
    });
}
for (const status of ["pending", "error", "failed", "failure", "rejected", 400, 422]) test(`repair1 known nonacceptance status permits proven rejection ${status}`, async t => {
  const f = fixture(t, { status: 200, body: JSON.stringify({ ok: false, status, approval: { decision: null }, success: false }) });
  await f.engine.poll(); assert.deepEqual(f.sends, [always, { decision: "allow_once" }]);
  assert.equal(loaded(f).attempts[0].outcome.definiteRejection, true);
});
for (const status of ["denied", "expired", "cancelled"]) test(`repair1 resolved negative approval suppresses fallback ${status}`, async t => {
  const f = fixture(t, { status: 200, body: JSON.stringify({ ok: false, approval: { status } }) });
  await f.engine.poll(); assert.deepEqual(f.sends, [always]);
  assert.equal(loaded(f).attempts[0].outcome.definiteRejection, false);
});
const fatalCodes = ["HTTP_401", "HTTP_403", "HTTP_429", "RATE_LIMIT", "CAPTCHA", "NO_MATCH", "LOGIN_TERMINAL", "STATE_WRITE_FAILED", "STATE_INVALID"];
for (const code of fatalCodes) for (const status of [200]) for (const shape of ["outer", "nested", "array", "string", "message"]) {
  test(`repair1 wire fatal ${code}/${status}/${shape}`, async t => {
    const body = JSON.stringify(shape === "outer" ? { ok: false, code, message: PRIVATE } :
      shape === "nested" ? { ok: false, error: { code, message: PRIVATE } } :
      shape === "array" ? { ok: false, result: { data: { cause: { details: [{ errorCode: code.toLowerCase(), message: PRIVATE }] } } } } :
      shape === "message" ? { ok: false, error: { message: `${code}: ${PRIVATE}` } } : `${code}: ${PRIVATE}`);
    const f = fixture(t, { status, body }); await f.engine.poll();
    assert.deepEqual(f.sends, [always]);
    const d = loaded(f).attempts[0].outcome;
    assert.equal(d.code, code === "HTTP_429" ? "RATE_LIMIT" : code);
    assert.equal(d.definiteRejection, false); assert.equal(d.fallbackReason, "terminal");
    assert.equal(d.readback, "not_checked"); assert.equal(d.httpStatus, status);
    assert.equal(f.connections.length, 1, "fatal reply must stop before reconnect/readback");
    assert.equal(JSON.stringify(f.store.state).includes(PRIVATE), false);
    if (code === "LOGIN_TERMINAL") { assert.equal(f.engine.reason, code); assert.equal(f.engine.upstream, "blocked"); }
    if (code.startsWith("STATE_")) assert.equal(f.engine.stopping, true);
  });
}
test("repair1 every upstream fatal code is terminal at the RPC boundary", () => {
  const { fatal } = require("../src/upstream.cjs");
  const { parseResponse, diagnostic } = require("../src/rpc-outcome.cjs");
  assert.deepEqual([...fatal].sort(), fatalCodes.slice().sort());
  for (const code of fatal) assert.throws(() => parseResponse(200, JSON.stringify({ ok: false, error: { code } })), e => {
    assert.equal(e.code, code === "HTTP_429" ? "RATE_LIMIT" : code);
    assert.equal(e.definiteRejection, false); assert.equal(diagnostic(e).fallbackReason, "terminal"); return true;
  });
});
for (const decision of ["allow_once", "allow_always", "allow_session", "auto_allow", "allow_today", "deny", "deny_always"]) test(`repair1 approved readback preserves allowlisted decision ${decision} without resend`, async t => {
  const f = fixture(t, { status: 200, body: JSON.stringify({ ok: false, approval: { decision } }), after: { ...pending(), status: "approved", decision } });
  await f.engine.poll(); const s = loaded(f);
  assert.deepEqual(f.sends, [always]); assert.equal(s.status, "approved"); assert.equal(s.returnedDecision, decision);
  assert.equal(s.decisionConformity, decision === "allow_always" ? "verified" : "mismatch");
  assert.equal(s.scopeConformity, "unknown");
  await f.engine.poll(); assert.equal(f.sends.length, 1);
});
