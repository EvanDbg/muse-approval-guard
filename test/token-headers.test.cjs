"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { connect, httpJSON } = require("../src/transport.cjs");

// Source: pinned MuseAutoApprove/README.md:97 and work/muse-rpc.cjs:65–73.
// Run real connect -> httpJSON, replacing only fetch and WebSocket: no network.
const expectedHeaders = {
  "Content-Type": "application/json",
  Accept: "application/json",
  Origin: "https://muse.ai",
  Referer: "https://muse.ai/",
  "User-Agent": "Mozilla/5.0",
  "Sec-Fetch-Dest": "empty",
  "Sec-Fetch-Mode": "cors",
  "Sec-Fetch-Site": "same-origin",
  Cookie: "hatch_sess=synthetic-token-headers",
};
function fixture(status) {
  const requests = [], rotations = [], sockets = [];
  const cookies = {
    header: () => expectedHeaders.Cookie,
    rotate: (values) => rotations.push(values),
  };
  const fetchImpl = async (url, options) => {
    requests.push({ url, options });
    return {
      ok: status === 200,
      status,
      headers: { getSetCookie: () => ["hatch_sess=synthetic-rotated"] },
      // Even a token-shaped 403 body must never authorize a WebSocket.
      text: async () => JSON.stringify({ token: "synthetic-token", message: "synthetic-private-body" }),
    };
  };
  class OfflineSocket extends EventEmitter {
    constructor(url) {
      super();
      sockets.push(this);
      this.url = url;
      setImmediate(() => this.emit("error", new Error("synthetic-stop")));
    }
    terminate() { this.dead = true; }
  }
  return {
    requests, rotations, sockets,
    run: () => connect({ id: "vm-synthetic", name: "Synthetic VM" }, cookies, 1000, {
      http: (url, options, ms) => httpJSON(url, options, ms, fetchImpl),
      WebSocket: OfflineSocket,
    }),
  };
}
function assertRequest(requests) {
  assert.equal(requests.length, 1, "exactly one token request, no retry");
  const { url, options } = requests[0];
  assert.equal(url, "https://muse.ai/api/hatch/token");
  assert.equal(options.method, "POST");
  assert.deepEqual(options.headers, expectedHeaders);
  assert.equal(options.body, JSON.stringify({
    vmAddress: "https://vm-synthetic.metaaivm.com/",
    vmName: "Synthetic VM",
  }));
  assert.equal(options.redirect, "error");
  assert.ok(options.signal instanceof AbortSignal);
}

test("token request carries all three Sec-Fetch headers through connect and httpJSON", async () => {
  const f = fixture(200);
  await assert.rejects(f.run(), { code: "WS_OPEN", message: "WS_OPEN" });
  assertRequest(f.requests);
  assert.deepEqual(f.rotations, [["hatch_sess=synthetic-rotated"]]);
  assert.equal(f.sockets.length, 1, "valid token reaches only the offline WS boundary");
  assert.equal(new URL(f.sockets[0].url).searchParams.get("auth_token"), "synthetic-token");
  assert.equal(f.sockets[0].dead, true);
});

test("token 403 persists trusted-origin header rotation, stays sanitized without retry or WebSocket", async () => {
  const f = fixture(403);
  await assert.rejects(f.run(), { code: "HTTP_403", message: "HTTP_403" });
  assertRequest(f.requests);
  assert.deepEqual(f.rotations, [["hatch_sess=synthetic-rotated"]]);
  assert.deepEqual(f.sockets, []);
});
