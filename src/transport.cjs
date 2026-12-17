"use strict";
const crypto = require("node:crypto");
const WebSocket = require("ws");
const { NoiseXXInitiator, NoiseTransport, pbBytes } = require("./noise.cjs");
const { fault } = require("./state.cjs");
const { parseResponse } = require("./rpc-outcome.cjs");
const MAX = 4 * 1024 * 1024;
async function deadline(fn, ms, onTimeout = () => {}) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(fn),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          onTimeout();
          reject(fault("TIMEOUT"));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function httpJSON(url, options = {}, ms = 15000, fetchImpl = fetch) {
  const { onCookies, ...requestOptions } = options;
  const controller = new AbortController();
  return deadline(
    async () => {
      let res;
      try {
        res = await fetchImpl(url, {
          ...requestOptions,
          redirect: "error",
          signal: controller.signal,
        });
      } catch {
        throw fault("HTTP_NETWORK");
      }
      // Persist rotation at headers, even if the body/status later fails.
      onCookies?.(res.headers.getSetCookie?.() || []);
      let text = "";
      if (res.body?.getReader) {
        const reader = res.body.getReader();
        let n = 0;
        const parts = [];
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            n += value.length;
            if (n > MAX) throw fault("HTTP_LIMIT");
            parts.push(Buffer.from(value));
          }
          text = Buffer.concat(parts).toString("utf8");
        } finally {
          reader.releaseLock();
        }
      } else {
        text = await res.text();
        if (Buffer.byteLength(text) > MAX) throw fault("HTTP_LIMIT");
      }
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        if (res.ok) throw fault("HTTP_SCHEMA");
      }
      if (!res.ok) {
        const problemType =
          typeof json?.type === "string" && /^[A-Za-z0-9_.-]{1,80}$/.test(json.type)
            ? json.type
            : null;
        const code =
          json?.code ||
          json?.error?.code ||
          (typeof json?.error === "string" ? json.error : null) ||
          problemType;
        const known = {
          hatch_vm_auth_no_match: "NO_MATCH",
          no_match: "NO_MATCH",
          NO_MATCH: "NO_MATCH",
          invalidPassword: "NO_MATCH",
          captcha_required: "CAPTCHA",
          CAPTCHA_REQUIRED: "CAPTCHA",
          checkpointRequired: "CAPTCHA",
          tooManyAttempts: "RATE_LIMIT",
          regionNotSupported: "REGION_NOT_SUPPORTED",
          additionalVerificationRequired: "TWO_FACTOR_REQUIRED",
          twoFactorMethodUnsupported: "TWO_FACTOR_REQUIRED",
          accountSelectionRequired: "ACCOUNT_SELECTION_REQUIRED",
          authFlowExpired: "AUTH_FLOW_EXPIRED",
          pendingConfirmation: "PENDING_CONFIRMATION",
          otpSendFailed: "OTP_SEND_FAILED",
        };
        const err = fault(
          res.status === 429
            ? "RATE_LIMIT"
            : known[code] || "HTTP_" + res.status,
        );
        err.httpStatus = res.status;
        if (problemType) err.problemType = problemType;
        throw err;
      }
      return {
        status: res.status,
        json,
        cookies: res.headers.getSetCookie?.() || [],
      };
    },
    ms,
    () => controller.abort(),
  ).finally(() => {
    // deadline clears its timer on early failure too. Abort abandoned bodies
    // on every exit, not only timeout, without replacing the original fault.
    controller.abort();
  });
}
class Inbox {
  constructor(ws, timeout = 15000) {
    this.ws = ws;
    this.timeout = timeout;
    this.queue = [];
    this.bytes = 0;
    this.waiter = null;
    this.error = null;
    ws.on("message", (data, binary) => {
      if (binary === false) {
        this.fail(fault("WS_PROTOCOL"));
        return;
      }
      const b = Buffer.from(data);
      if (
        b.length > MAX ||
        this.queue.length >= 64 ||
        this.bytes + b.length > MAX
      ) {
        this.fail(fault("WS_LIMIT"));
        ws.terminate();
        return;
      }
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        clearTimeout(w.timer);
        w.resolve(b);
      } else {
        this.queue.push(b);
        this.bytes += b.length;
      }
    });
    ws.on("close", () => this.fail(fault("WS_CLOSED")));
    ws.on("error", () => this.fail(fault("WS_ERROR")));
  }
  fail(e) {
    this.error = e;
    this.queue = [];
    this.bytes = 0;
    if (this.waiter) {
      clearTimeout(this.waiter.timer);
      this.waiter.reject(e);
      this.waiter = null;
    }
  }
  next(ms = this.timeout) {
    if (this.error) return Promise.reject(this.error);
    if (this.queue.length) {
      const b = this.queue.shift();
      this.bytes -= b.length;
      return Promise.resolve(b);
    }
    if (this.waiter) return Promise.reject(fault("WS_CONCURRENT_READ"));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => {
          this.waiter = null;
          reject(fault("TIMEOUT"));
        },
        Math.max(1, ms),
      );
      this.waiter = { resolve, reject, timer };
    });
  }
}
const routes = {
  list: ["GET", "/approvals"],
  detail: ["GET", "/approvals/"],
  decide: ["POST", "/approvals/"],
};
class RpcClient {
  constructor(ws, noise, inbox, timeout = 15000) {
    this.ws = ws;
    this.noise = noise;
    this.inbox = inbox;
    this.timeout = timeout;
    this.chain = Promise.resolve();
    this.closed = false;
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.inbox.fail(fault("WS_CLOSED"));
    this.ws.terminate();
  }
  call(method, id, params = {}) {
    const task = this.chain.then(() => this.perform(method, id, params));
    this.chain = task.catch(() => {});
    return task;
  }
  async perform(method, id, params) {
    if (this.closed) throw fault("WS_CLOSED");
    const route = routes[method];
    if (!route) throw fault("RPC_METHOD");
    let path = route[1];
    if (method !== "list") {
      if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id))
        throw fault("RPC_ID");
      path += encodeURIComponent(id) + (method === "decide" ? "/decide" : "");
    }
    let responseStatus = null;
    this.lastOutcome = null;
    try {
      return await deadline(
        async () => {
          const { streamId, frames } = await this.noise.encryptHttpRequest({
            httpMethod: route[0],
            path,
            service: "sentinel",
            headers: [
              { key: "x-request-id", value: crypto.randomUUID() },
              { key: "x-app-id", value: "hatch-web" },
              { key: "Content-Type", value: "application/json" },
            ],
            body:
              method === "decide"
                ? Buffer.from(JSON.stringify(params))
                : Buffer.alloc(0),
          });
          // Inbox's permanent listeners and queue exist before any send.
          for (const frame of frames) this.ws.send(frame);
          const end = Date.now() + this.timeout;
          let size = 0,
            status = null,
            parts = [];
          for (;;) {
            const msg = this.noise.decryptFrame(
              await this.inbox.next(end - Date.now()),
            );
            if (!msg) continue;
            if (String(msg.streamId) !== String(streamId))
              throw fault("RPC_STREAM");
            if (msg.type === "reset") throw fault("RPC_RESET");
            if (msg.type === "response") {
              if (status !== null) throw fault("RPC_PROTOCOL");
              status = msg.status;
              if (!Number.isInteger(status) || status < 100 || status > 599) throw fault("RPC_PROTOCOL");
              responseStatus = status;
            }
            if (status === null) throw fault("RPC_PROTOCOL");
            const b = Buffer.from(msg.body || msg.data || []);
            size += b.length;
            if (size > MAX) throw fault("RPC_LIMIT");
            parts.push(b);
            if (msg.endBody) {
              const parsed = parseResponse(status, Buffer.concat(parts).toString("utf8"));
              this.lastOutcome = { httpStatus: status, envelope: parsed.envelope, completeResponse: true };
              return parsed.value;
            }
          }
        },
        this.timeout,
        () => this.close(),
      );
    } catch (e) {
      this.close();
      const headerCode = responseStatus === 429 ? "RATE_LIMIT" : [401, 403].includes(responseStatus) ? "HTTP_" + responseStatus : null;
      const error = !e.completeResponse && headerCode ? fault(headerCode) : e.code ? e : fault("RPC_PROTOCOL");
      if (!error.completeResponse) Object.assign(error, { httpStatus: responseStatus, envelope: responseStatus === null ? "none" : "incomplete", definiteRejection: false });
      throw error;
    }
  }
  list() {
    return this.call("list");
  }
  detail(id) {
    return this.call("detail", id);
  }
  decide(id, params) {
    return this.call("decide", id, params);
  }
}
const headers = {
  "Content-Type": "application/json",
  Accept: "application/json",
  Origin: "https://muse.ai",
  Referer: "https://muse.ai/",
  "User-Agent": "Mozilla/5.0",
  "Sec-Fetch-Dest": "empty",
  "Sec-Fetch-Mode": "cors",
  "Sec-Fetch-Site": "same-origin",
};
async function mintToken(vm, cookies, timeout = 15000, options = {}) {
  const request = options.http || httpJSON;
  // Track this response's callback, not cookie value changes: identical values
  // still need processing, and wrapping adapters must not double-persist them.
  let cookiesHandled = false;
  const r = await request(
    "https://muse.ai/api/hatch/token",
    {
      onCookies: sets => { cookies.rotate(sets); cookiesHandled = true; },
      method: "POST",
      headers: { ...headers, Cookie: cookies.header() },
      body: JSON.stringify({
        vmAddress: `https://${vm.id}.metaaivm.com/`,
        vmName: vm.name || vm.id,
      }),
    },
    timeout,
  );
  if (!cookiesHandled) cookies.rotate(r.cookies || []);
  const j = r.json;
  if (typeof j?.token !== "string" || !j.token || j.token.length > 32768)
    throw fault("TOKEN_SCHEMA");
  cookies.onTokenMint?.();
  return j;
}
async function connect(vm, cookies, timeout = 15000, options = {}) {
  const j = await mintToken(vm, cookies, timeout, options);
  const WS = options.WebSocket || WebSocket;
  const q = new URLSearchParams({
    vm_id: vm.id,
    auth_token: j.token,
    app_id: "hatch-web",
    request_id: crypto.randomUUID(),
  });
  if (typeof j.notary_token === "string") q.set("notary_token", j.notary_token);
  const ws = new WS("wss://hatch.metaaivm.com/v1/noise?" + q, {
    handshakeTimeout: timeout,
    maxPayload: MAX,
    perMessageDeflate: false,
  });
  const inbox = new Inbox(ws, timeout);
  try {
    await deadline(
      () =>
        new Promise((resolve, reject) => {
          const cleanup = () => {
            ws.off("open", open);
            ws.off("error", error);
            ws.off("close", error);
          };
          const open = () => {
            cleanup();
            resolve();
          };
          const error = cause => {
            cleanup();
            // ws 8.x reports a rejected HTTP upgrade through this exact error.
            const match = /^Unexpected server response: (502|503|504)$/.exec(cause?.message);
            const err = fault("WS_OPEN");
            if (match) err.upgradeStatus = Number(match[1]);
            reject(err);
          };
          ws.once("open", open);
          ws.once("error", error);
          ws.once("close", error);
          if (ws.readyState === 1) open();
        }),
      timeout,
      () => ws.terminate(),
    );
    const xx = new NoiseXXInitiator();
    xx.initialize();
    ws.send(xx.writeMessage1(pbBytes(1, crypto.randomBytes(32))));
    xx.readMessage2(await inbox.next(timeout));
    ws.send(xx.writeMessage3());
    const { send, recv } = xx.split();
    return new RpcClient(ws, new NoiseTransport(send, recv), inbox, timeout);
  } catch (e) {
    inbox.fail(fault("WS_CLOSED"));
    ws.terminate();
    throw e.code ? e : fault("NOISE_HANDSHAKE");
  }
}
module.exports = { deadline, httpJSON, Inbox, RpcClient, connect, mintToken, headers };
