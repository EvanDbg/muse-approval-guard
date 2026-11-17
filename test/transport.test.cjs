"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { Inbox, RpcClient, httpJSON } = require("../src/transport.cjs");
const {
  pbRead,
  pbBytes,
  pbVarint,
  pbConcatFields,
  NoiseXXInitiator,
} = require("../src/noise.cjs");
class Socket extends EventEmitter {
  send() {
    this.onSend?.();
  }
  terminate() {
    this.dead = true;
    this.emit("close");
  }
}
function fixture() {
  const ws = new Socket(),
    inbox = new Inbox(ws, 20);
  let sid = 0;
  const noise = {
    encryptHttpRequest: async () => ({
      streamId: BigInt(++sid),
      frames: [Buffer.from("request")],
    }),
    decryptFrame: (x) => JSON.parse(x.toString()),
  };
  return { ws, client: new RpcClient(ws, noise, inbox, 30) };
}
const reply = (
  sid,
  status = 200,
  body = { ok: true, result: { pending: [] } },
) =>
  Buffer.from(
    JSON.stringify({
      streamId: String(sid),
      type: "response",
      status,
      body: Buffer.from(JSON.stringify(body)).toJSON().data,
      endBody: true,
    }),
  );
test("protobuf rejects truncated and oversized varints", () => {
  assert.throws(() => pbRead(Buffer.from([0x0a, 0xff])));
  assert.throws(() => pbRead(Buffer.alloc(20, 0x80)));
  assert.throws(() => pbRead(Buffer.from([0x0a, 0x08, 0x01])));
});
test("Noise msg1 is upstream 66 bytes with 32-byte nonce", () => {
  const n = new NoiseXXInitiator();
  n.initialize();
  assert.equal(n.writeMessage1(pbBytes(1, Buffer.alloc(32))).length, 66);
});
test("inbox buffers immediate replies before next() and fails on close", async () => {
  const w = new Socket(),
    q = new Inbox(w, 20);
  w.emit("message", Buffer.from("ready"), true);
  assert.equal((await q.next()).toString(), "ready");
  w.terminate();
  await assert.rejects(q.next());
});
test("RPC response listener exists before synchronous send reply", async () => {
  const f = fixture();
  f.ws.onSend = () => f.ws.emit("message", reply(1), true);
  assert.deepEqual(await f.client.call("list"), { pending: [] });
  f.client.close();
});
test("RPC enforces HTTP status, never returns 403 body as success", async () => {
  const f = fixture();
  f.ws.onSend = () => f.ws.emit("message", reply(1, 403), true);
  await assert.rejects(f.client.call("list"), (e) => e.code === "HTTP_403");
  assert.equal(f.ws.dead, true);
});
test("RPC timeout resets transport; future calls require fresh connection", async () => {
  const f = fixture();
  await assert.rejects(f.client.call("list"), (e) => e.code === "TIMEOUT");
  assert.equal(f.ws.dead, true);
  await assert.rejects(f.client.call("list"));
  const g = fixture();
  g.ws.onSend = () => g.ws.emit("message", reply(1), true);
  await g.client.call("list");
  g.client.close();
});
test("decrypt failure invalidates transport", async () => {
  const f = fixture();
  f.ws.onSend = () => f.ws.emit("message", Buffer.from("bad"), true);
  await assert.rejects(f.client.call("list"));
  assert.equal(f.ws.dead, true);
});
test("RPC requests serialize on one Noise session", async () => {
  const f = fixture();
  let sent = 0;
  f.ws.onSend = () => {
    const id = ++sent;
    setTimeout(() => f.ws.emit("message", reply(id), true), 2);
  };
  await Promise.all([f.client.call("list"), f.client.call("list")]);
  assert.equal(sent, 2);
  f.client.close();
});
test("HTTP recognizes pinned upstream VM binding error without leaking its body", async () => {
  await assert.rejects(
    httpJSON("https://synthetic.invalid", {}, 50, async () => ({
      ok: false,
      status: 403,
      headers: { getSetCookie: () => [] },
      text: async () =>
        JSON.stringify({ error: "hatch_vm_auth_no_match", message: "secret" }),
    })),
    (e) => e.code === "NO_MATCH" && !e.message.includes("secret"),
  );
});
test("connect enforces WS open and Noise handshake deadlines, rotates cookies before connect", async () => {
  const { connect } = require("../src/transport.cjs");
  let socket,
    rotated = 0;
  class Silent extends Socket {
    constructor() {
      super();
      socket = this;
    }
  }
  const cookies = {
    header: () => "hatch_sess=synthetic",
    rotate: () => rotated++,
  };
  const http = async () => ({
    json: { token: "synthetic" },
    cookies: ["hatch_sess=rotated"],
  });
  await assert.rejects(
    connect({ id: "synthetic" }, cookies, 15, { http, WebSocket: Silent }),
    (e) => e.code === "TIMEOUT",
  );
  assert.equal(socket.dead, true);
  assert.equal(rotated, 1);
  class NoHandshake extends Silent {
    constructor() {
      super();
      this.readyState = 1;
    }
  }
  await assert.rejects(
    connect({ id: "synthetic" }, cookies, 15, { http, WebSocket: NoHandshake }),
    (e) => e.code === "TIMEOUT",
  );
  assert.equal(socket.dead, true);
});
test("HTTP abandons oversized unfinished loopback stream by closing its connection", async () => {
  const http = require("node:http");
  const sockets = new Set();
  let responseClosed = false;
  let requestSocket;
  const server = http.createServer((req, res) => {
    requestSocket = req.socket;
    res.on("close", () => { responseClosed = true; });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.write(Buffer.alloc(5 * 1024 * 1024, 32));
    // Never end: rejecting HTTP_LIMIT must terminate the underlying stream,
    // not merely release the reader and clear the total deadline.
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await assert.rejects(
      httpJSON(`http://127.0.0.1:${server.address().port}/`, {}, 100),
      { code: "HTTP_LIMIT", message: "HTTP_LIMIT" },
    );
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.equal(responseClosed, true, "abandoned response must close within 350ms");
    assert.equal(requestSocket.destroyed, true, "the original connection must terminate");
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("HTTP has total timeout including body; never exposes upstream body", async () => {
  await assert.rejects(
    httpJSON(
      "https://synthetic.invalid",
      {},
      10,
      async () => new Promise(() => {}),
    ),
    (e) => e.code === "TIMEOUT",
  );
  await assert.rejects(
    httpJSON("https://synthetic.invalid", {}, 10, async () => ({
      ok: false,
      status: 403,
      headers: { getSetCookie: () => [] },
      text: async () => "secret body",
    })),
    (e) => e.code === "HTTP_403" && !e.message.includes("secret"),
  );
});
