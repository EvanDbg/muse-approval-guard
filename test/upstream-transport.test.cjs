"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const { Inbox, RpcClient } = require("../src/transport.cjs");
const { Engine } = require("../src/engine.cjs");
const { Store } = require("../src/state.cjs");
const { parseConfig } = require("../src/config.cjs");
function rpc(respond) {
  const ws = new EventEmitter();
  ws.terminate = () => { ws.dead = true; ws.emit("close"); };
  let request, sid = 0;
  const noise = {
    encryptHttpRequest: async req => { request = req; return { streamId: ++sid, frames: [Buffer.from("request")] }; },
    decryptFrame: data => JSON.parse(data.toString()),
  };
  const frame = (status, text, endBody = true, type = "response") => ws.emit("message", Buffer.from(JSON.stringify({ streamId: sid, type, ...(type === "response" ? { status } : {}), body: Buffer.from(text).toJSON().data, endBody })), true);
  ws.send = () => respond(request, frame);
  return { ws, client: new RpcClient(ws, noise, new Inbox(ws, 40), 50) };
}
for (const status of [400, 422]) test("complete structured RPC " + status + " gets sanitized explicit-rejection evidence", async () => {
  const f = rpc((req, frame) => frame(status, JSON.stringify({ error: { code: "invalid_scope", message: "PRIVATE_SENTINEL" } })));
  await assert.rejects(f.client.decide("a", { decision: "allow_always" }), e => {
    assert.equal(e.code, "HTTP_" + status);
    assert.equal(e.definiteRejection, true);
    assert.equal(e.httpStatus, status);
    assert.equal(JSON.stringify(e).includes("PRIVATE_SENTINEL"), false);
    return true;
  });
  assert.equal(f.ws.dead, true);
});
test("split error response requires entire bounded body before explicit rejection", async () => {
  const f = rpc((req, frame) => { frame(400, '{"error":', false); frame(null, '"invalid_scope"}', true, "data"); });
  await assert.rejects(f.client.decide("a", {}), e => e.definiteRejection === true);
});
for (const body of ["not-json", "null", "[]", '{"ok":true}', '{}', '{"error":false}', '{"error":{}}']) test("invalid rejection body is never fallback evidence: " + body, async () => {
  const f = rpc((req, frame) => frame(400, body));
  await assert.rejects(f.client.decide("a", {}), e => !e.definiteRejection);
  assert.equal(f.ws.dead, true);
});
for (const [body, code] of [
  [{ error: { code: "captcha_required" } }, "CAPTCHA"],
  [{ code: "hatch_vm_auth_no_match", ok: false }, "NO_MATCH"],
  [{ error: "rate_limit" }, "RATE_LIMIT"],
  [{ code: "invalid_scope", error: { code: "captcha_required" } }, "CAPTCHA"],
  [{ code: "invalid_scope", error: "hatch_vm_auth_no_match" }, "NO_MATCH"],
  [{ error: "unauthorized" }, "HTTP_401"],
  [{ error: "forbidden" }, "HTTP_403"],
]) test("structured rejection preserves terminal " + code, async () => {
  const f = rpc((req, frame) => frame(400, JSON.stringify(body)));
  await assert.rejects(f.client.decide("a", {}), e => e.code === code && !e.definiteRejection);
});
for (const status of [401, 403, 429, 500, 503]) test("HTTP " + status + " never gets explicit-rejection marker", async () => {
  const f = rpc((req, frame) => frame(status, '{"error":"invalid_scope"}'));
  await assert.rejects(f.client.decide("a", {}), e => !e.definiteRejection);
});
test("unfinished 400 body times out, not a definite rejection", async () => {
  const f = rpc((req, frame) => frame(400, '{"error":', false));
  await assert.rejects(f.client.decide("a", {}), e => e.code === "TIMEOUT" && !e.definiteRejection);
  assert.equal(f.ws.dead, true);
});
test("real RpcClient -> Engine -> Store fallback uses new client and exact once wire", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "upstream-wire-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clients = [], sends = [], logins = [];
  let approval = { approval_id: "a", status: "pending", type: "unrecognized" };
  const store = new Store(dir);
  const engine = new Engine(parseConfig({ mode: "approve", vms: [{ id: "vm-a" }], decision: "allow_always", approvalStrategy: "upstream" }), store, async (vm, opts) => {
    logins.push(opts.allowLogin);
    const f = rpc((req, frame) => {
      if (req.httpMethod === "POST") {
        const params = JSON.parse(req.body.toString());
        sends.push(params);
        if (sends.length === 1) return frame(400, '{"error":{"code":"invalid_scope"}}');
        approval = { ...approval, status: "approved", ...params };
      }
      frame(200, JSON.stringify(req.path === "/approvals" ? { pending: [approval] } : { approval }));
    });
    clients.push(f); return f.client;
  });
  t.after(() => engine.close());
  await engine.poll();
  assert.deepEqual(sends, [{ decision: "allow_always", always_scope: "destination_domain", allow_always_scope: "destination_domain" }, { decision: "allow_once" }]);
  assert.equal(clients.length, 2);
  assert.equal(clients[0].ws.dead, true);
  assert.equal(logins[1], false);
  assert.equal(store.state.submissions["vm-a:a"].status, "approved");
  assert.equal(new Store(dir).state.submissions["vm-a:a"].attempts.length, 2);
});
