"use strict";
// Offline definitions: intentionally not executed during the delegated implementation.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { setImmediate: turn } = require("node:timers/promises");
const { Notifications } = require("../src/notifications.cjs");
const HOUR = 3600000;
const TOKEN = "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
const CHAT = "637775074";
const config = { version: 1, enabled: true, botToken: TOKEN, chatId: CHAT };
const healthy = { paused: false, upstream: "healthy", reason: null, loginTerminal: null,
  uncertain: 0, retryWaiting: 0, readbackDegraded: false, capacityWarning: false,
  sessionTouchEnabled: false, storageFailed: false };
const receipt = (id = 10, chat = Number(CHAT)) => new Response(JSON.stringify({
  ok: true, result: { message_id: id, chat: { id: chat } },
}), { status: 200 });
function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || "/Users/evan/.hermes/cache/scratch", "notifications-060-"));
  const dataDir = path.join(root, "data"), secretsDir = path.join(root, "secrets");
  fs.mkdirSync(dataDir, { mode: 0o700 }); fs.mkdirSync(secretsDir, { mode: 0o700 });
  const secretFile = path.join(secretsDir, "notifications.json");
  if (!options.missing) fs.writeFileSync(secretFile, options.raw ?? JSON.stringify(options.config ?? config), { mode: 0o600 });
  let now = 1700000000000;
  const calls = [], instances = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return options.fetchImpl ? options.fetchImpl(url, init) : receipt(calls.length);
  };
  const create = () => {
    const n = new Notifications({ dataDir, secretsDir, clock: () => now, fetchImpl });
    instances.push(n); return n;
  };
  const n = create();
  t.after(async () => { for (const instance of instances) await instance.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { n, create, calls, dataDir, secretFile, stateFile: path.join(dataDir, "notifications-state.json"),
    now: () => now, advance: ms => { now += ms; },
    observe: (fields = {}) => n.observe({ ...healthy, now, ...fields }) };
}
function codes(n) { return n.status().active.map(x => x.code); }
function contents(f) { return fs.existsSync(f.stateFile) ? fs.readFileSync(f.stateFile, "utf8") : ""; }

test("missing configuration is disabled and never invokes the network", async t => {
  const f = fixture(t, { missing: true });
  f.observe({ storageFailed: true }); await f.n.flush(); const s = await f.n.test();
  assert.deepEqual(s, { enabled: false, configured: false, delivery: "disabled", pending: 0,
    lastSentAt: null, lastError: null, active: [], lastReceipt: null });
  assert.equal(f.calls.length, 0);
});

test("malformed config and endpoint/token injection fail closed", async t => {
  const invalid = ["{", JSON.stringify({ ...config, endpoint: "https://example.invalid" }),
    JSON.stringify({ ...config, enabled: false }), JSON.stringify({ ...config, chatId: "@channel" }),
    JSON.stringify({ ...config, botToken: TOKEN + "/../../x?secret=canary" }),
    JSON.stringify({ ...config, messageThreadId: 0 }), JSON.stringify({ ...config, messageThreadId: 1.5 }),
    JSON.stringify({ ...config, chatId: 637775074 }), JSON.stringify({ ...config, version: 2 })];
  for (const raw of invalid) {
    const f = fixture(t, { raw }); await f.n.test(); await f.n.flush();
    assert.equal(f.calls.length, 0); assert.equal(f.n.status().configured, false);
    assert.equal(f.n.status().lastError, "CONFIG_INVALID");
  }
});

test("secret symlinks are rejected without reading their target", async t => {
  const f = fixture(t, { missing: true });
  const target = path.join(f.dataDir, "synthetic-secret.json");
  fs.writeFileSync(target, JSON.stringify(config)); fs.symlinkSync(target, f.secretFile);
  const n = f.create(); await n.test(); assert.equal(n.status().lastError, "CONFIG_INVALID");
  assert.equal(f.calls.length, 0);
});

test("explicit test sends only fixed endpoint/body and reports verified receipt", async t => {
  const f = fixture(t, { config: { ...config, messageThreadId: 42 } });
  const result = await f.n.test();
  assert.equal(f.calls.length, 1); assert.equal(result.delivery, "ok");
  assert.deepEqual(result.lastReceipt, { messageId: 1, chatId: CHAT });
  assert.equal(result.pending, 0); assert.deepEqual(result.active, []);
  const { url, init } = f.calls[0], body = JSON.parse(init.body);
  assert.equal(url, `https://api.telegram.org/bot${TOKEN}/sendMessage`);
  assert.equal(init.redirect, "error"); assert.equal(init.method, "POST");
  assert.equal(body.chat_id, CHAT); assert.equal(body.message_thread_id, 42);
  assert.equal(body.parse_mode, undefined); assert.match(body.text, /TEST/);
  assert.equal(fs.statSync(f.stateFile).mode & 0o777, 0o600);
  assert.ok(!contents(f).includes(TOKEN));
});

test("pending is not delivered until receipt; concurrent flushes share one flight", async t => {
  let release;
  const f = fixture(t, { fetchImpl: () => new Promise(resolve => { release = resolve; }) });
  f.observe({ storageFailed: true }); assert.equal(f.n.status().delivery, "pending");
  const a = f.n.flush(), b = f.n.flush(); await turn();
  assert.equal(f.calls.length, 1); assert.equal(f.n.status().lastReceipt, null);
  assert.equal(f.n.status().lastSentAt, null);
  release(receipt()); await Promise.all([a, b]); assert.equal(f.n.status().delivery, "ok");
});

test("incident dedupe survives restart, recovers once, reminders have one-hour minimum", async t => {
  const f = fixture(t);
  f.observe({ reason: "HTTP_401", upstream: "blocked" }); await f.n.flush();
  for (let i = 0; i < 4; i++) { f.observe({ reason: "HTTP_401", upstream: "blocked" }); await f.n.flush(); }
  await f.n.close(); const n = f.create();
  n.observe({ ...healthy, now: f.now(), reason: "HTTP_401", upstream: "blocked" }); await n.flush();
  assert.equal(f.calls.length, 1);
  f.advance(HOUR - 1); n.observe({ ...healthy, reason: "HTTP_401", upstream: "blocked" }); await n.flush();
  assert.equal(f.calls.length, 1);
  f.advance(1); n.observe({ ...healthy, reason: "HTTP_401", upstream: "blocked" }); await n.flush();
  assert.equal(f.calls.length, 2);
  n.observe(healthy); await n.flush(); n.observe(healthy); await n.flush();
  assert.equal(f.calls.length, 3); assert.match(JSON.parse(f.calls[2].init.body).text, /RECOVERY/);
  assert.deepEqual(n.status().active, []);
});

test("unsent transient incidents cancel instead of emitting orphan recovery", async t => {
  const f = fixture(t); f.observe({ capacityWarning: true }); f.observe(); await f.n.flush();
  assert.equal(f.calls.length, 0); assert.equal(f.n.status().pending, 0);
});

test("auth, rate, storage, capacity and old uncertainty are immediate; intentional pause suppresses outage", async t => {
  const f = fixture(t);
  f.observe({ paused: true, upstream: "degraded", reason: "HTTP_429", loginTerminal: "CAPTCHA",
    storageFailed: true, capacityWarning: true, uncertain: 2, oldestUncertainAt: f.now() - 300001,
    readbackDegraded: true, sessionTouchEnabled: true, lastTouchError: "ANY_ERROR" });
  assert.deepEqual(new Set(codes(f.n)), new Set(["AUTH_BLOCKED", "RATE_LIMITED", "STORAGE_FAILED", "CAPACITY_WARNING", "UNCERTAIN_OLD"]));
  f.advance(300001); f.observe({ paused: true, upstream: "degraded", readbackDegraded: true });
  assert.ok(!codes(f.n).includes("UPSTREAM_FAILED")); assert.ok(!codes(f.n).includes("READBACK_FAILED"));
});

test("ordinary upstream/readback/touch failures and staleness debounce for ten minutes", t => {
  const f = fixture(t);
  const fields = { upstream: "degraded", reason: "UPSTREAM_UNAVAILABLE", readbackDegraded: true,
    sessionTouchEnabled: true, lastTouchError: "ERROR_SECRET" };
  f.observe(fields); assert.ok(!codes(f.n).includes("UPSTREAM_FAILED"));
  assert.ok(!codes(f.n).includes("TOUCH_FAILED"));
  f.advance(600000); f.observe(fields);
  assert.ok(codes(f.n).includes("UPSTREAM_FAILED")); assert.ok(codes(f.n).includes("READBACK_FAILED"));
  assert.ok(codes(f.n).includes("TOUCH_FAILED"));
  const stale = { sessionTouchEnabled: true, nextTouchAt: f.now() - 300001 };
  f.observe(stale); assert.ok(!codes(f.n).includes("TOUCH_STALE"));
  f.advance(600000); f.observe(stale);
  assert.ok(codes(f.n).includes("TOUCH_STALE"));
});

test("nonfinite and future timestamps cannot create false stale incidents", t => {
  const f = fixture(t);
  for (const timestamp of [NaN, Infinity, -Infinity, "0", -1, f.now() + HOUR]) {
    f.observe({ now: timestamp, uncertain: 1, oldestUncertainAt: timestamp,
      sessionTouchEnabled: true, nextTouchAt: timestamp });
    assert.ok(!codes(f.n).includes("UNCERTAIN_OLD")); assert.ok(!codes(f.n).includes("TOUCH_STALE"));
  }
});

test("raw canaries never reach status, state or message", async t => {
  const secret = "RAW_CANARY vm=private approvalID=123 email=a@b.test https://secret.invalid Cookie=private";
  const f = fixture(t, { fetchImpl: async () => { throw new Error(secret); } });
  f.observe({ reason: secret, loginTerminal: secret, lastTouchError: secret,
    sessionTouchEnabled: true, upstream: secret, message: secret, cookies: secret,
    storageFailed: true, uncertain: secret, archivedCount: secret });
  await f.n.flush();
  const output = JSON.stringify(f.n.status()) + contents(f) + f.calls.map(c => c.init.body).join("");
  assert.ok(!output.includes("RAW_CANARY")); assert.ok(!output.includes(TOKEN));
  assert.equal(f.n.status().lastError, "DELIVERY_FAILED");
});

test("HTTP 429 retry_after is bounded and retry scheduling survives restart", async t => {
  const f = fixture(t, { fetchImpl: async () => new Response(JSON.stringify({ ok: false, parameters: { retry_after: 999999999 } }), { status: 429 }) });
  await f.n.test(); assert.equal(f.n.status().lastError, "RATE_LIMITED");
  await f.n.flush(); assert.equal(f.calls.length, 1);
  await f.n.close(); const n = f.create();
  f.advance(HOUR - 1); await n.flush(); assert.equal(f.calls.length, 1);
  f.advance(1); await n.flush(); assert.equal(f.calls.length, 2);
});

test("retry count is finite, single flush sends at most one, backoff increases", async t => {
  const f = fixture(t, { fetchImpl: async () => { throw new Error("synthetic offline"); } });
  await f.n.test(); f.advance(29999); await f.n.flush(); assert.equal(f.calls.length, 1);
  f.advance(1); await f.n.flush(); assert.equal(f.calls.length, 2);
  f.advance(59999); await f.n.flush(); assert.equal(f.calls.length, 2);
  for (let i = 0; i < 10; i++) { f.advance(HOUR); await f.n.flush(); }
  assert.equal(f.calls.length, 5); assert.equal(f.n.status().pending, 0); assert.equal(f.n.status().delivery, "failed");
});

test("unverified receipts and redirects never produce delivered state", async t => {
  const responses = [() => receipt(1, 1), () => new Response('{"ok":true,"result":{"message_id":0,"chat":{"id":637775074}}}'),
    () => new Response('{"ok":false,"description":"RAW_CANARY"}'),
    () => new Response("not json"), () => new Response("{}", { status: 500 }),
    () => new Response("", { status: 302, headers: { location: "https://example.invalid" } })];
  for (const response of responses) {
    const f = fixture(t, { fetchImpl: async () => response() }); await f.n.test();
    assert.equal(f.n.status().delivery, "failed"); assert.equal(f.n.status().lastReceipt, null);
    assert.equal(f.n.status().lastSentAt, null); assert.equal(f.calls.length, 1);
  }
});

test("whole-body cap cancels the response reader", async t => {
  let cancelled = false;
  const f = fixture(t, { fetchImpl: async () => new Response(new ReadableStream({
    start(c) { c.enqueue(new Uint8Array(65537)); }, cancel() { cancelled = true; },
  })) });
  await f.n.test(); assert.equal(f.n.status().lastError, "BODY_TOO_LARGE"); assert.equal(cancelled, true);
});

test("timeout includes stalled body and cancels even with uncooperative fetch", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let cancelled = false;
  const f = fixture(t, { fetchImpl: async () => new Response(new ReadableStream({ cancel() { cancelled = true; } })) });
  const p = f.n.test(); await turn(); t.mock.timers.tick(10000); await p;
  assert.equal(f.n.status().lastError, "DELIVERY_TIMEOUT"); assert.equal(cancelled, true);
  assert.equal(f.calls[0].init.signal.aborted, true);
});

test("close aborts network, resolves outstanding flush and prevents further sends", async t => {
  const f = fixture(t, { fetchImpl: () => new Promise(() => {}) });
  const p = f.n.test(); await turn(); await f.n.close(); await p;
  assert.equal(f.calls[0].init.signal.aborted, true);
  await f.n.flush(); await f.n.test(); assert.equal(f.calls.length, 1);
});

test("pre-send durable write failure prevents network and does not pretend persistence", async t => {
  const f = fixture(t); f.observe({ storageFailed: true });
  const before = contents(f); fs.unlinkSync(f.stateFile); fs.mkdirSync(f.stateFile);
  await f.n.flush(); assert.equal(f.calls.length, 0);
  assert.equal(f.n.status().lastError, "STATE_WRITE_FAILED"); assert.equal(f.n.status().lastSentAt, null);
  assert.equal(f.n.status().pending, JSON.parse(before).outbox.length);
});

test("post-send durable write failure keeps failed status and retryable intent", async t => {
  let f;
  f = fixture(t, { fetchImpl: async () => {
    fs.unlinkSync(f.stateFile); fs.mkdirSync(f.stateFile); return receipt();
  } });
  await f.n.test(); assert.equal(f.calls.length, 1);
  assert.equal(f.n.status().lastError, "STATE_WRITE_FAILED");
  assert.equal(f.n.status().lastSentAt, null); assert.equal(f.n.status().lastReceipt, null);
  assert.equal(f.n.status().pending, 1);
});

test("durable intent survives restart and is retried only after backoff", async t => {
  const f = fixture(t); f.observe({ storageFailed: true });
  const state = JSON.parse(contents(f)), e = state.outbox[0];
  e.attempts = 1; e.intentAt = f.now(); e.nextAt = f.now() + 30000;
  fs.writeFileSync(f.stateFile, JSON.stringify(state), { mode: 0o600 });
  await f.n.close(); const n = f.create(); await n.flush(); assert.equal(f.calls.length, 0);
  f.advance(30000); await n.flush(); assert.equal(f.calls.length, 1);
});

test("a delayed successful send starts the full one-hour reminder interval", async t => {
  let attempt = 0;
  const f = fixture(t, { fetchImpl: async () => {
    if (++attempt === 1) throw new Error("synthetic failure"); return receipt();
  } });
  f.observe({ storageFailed: true }); await f.n.flush();
  f.advance(HOUR - 1); await f.n.flush(); assert.equal(f.calls.length, 2);
  f.advance(1); f.observe({ storageFailed: true }); await f.n.flush(); assert.equal(f.calls.length, 2);
  f.advance(HOUR - 1); f.observe({ storageFailed: true }); await f.n.flush(); assert.equal(f.calls.length, 3);
});

test("reactivation cancels an obsolete unsent recovery", async t => {
  const f = fixture(t); f.observe({ storageFailed: true }); await f.n.flush();
  f.observe(); assert.equal(f.n.status().pending, 1);
  f.observe({ storageFailed: true }); await f.n.flush();
  assert.equal(f.calls.length, 1); assert.ok(codes(f.n).includes("STORAGE_FAILED"));
});

test("observe during send preserves both new incident and recovery", async t => {
  let release;
  const f = fixture(t, { fetchImpl: () => new Promise(resolve => { release = resolve; }) });
  f.observe({ storageFailed: true }); const p = f.n.flush(); await turn();
  f.observe({ capacityWarning: true }); release(receipt()); await p;
  assert.ok(codes(f.n).includes("CAPACITY_WARNING")); assert.ok(!codes(f.n).includes("STORAGE_FAILED"));
  const state = JSON.parse(contents(f));
  assert.ok(state.outbox.some(e => e.kind === "RECOVERY" && e.code === "STORAGE_FAILED"));
  assert.ok(state.outbox.some(e => e.kind === "ALERT" && e.code === "CAPACITY_WARNING"));
});

test("final crash intent is exhausted without another send or false success", async t => {
  const f = fixture(t); f.observe({ storageFailed: true });
  const state = JSON.parse(contents(f));
  state.outbox[0].attempts = 5; state.outbox[0].intentAt = f.now();
  fs.writeFileSync(f.stateFile, JSON.stringify(state)); await f.n.close();
  const n = f.create(); await n.flush();
  assert.equal(f.calls.length, 0); assert.equal(n.status().delivery, "failed");
  assert.equal(n.status().pending, 0); assert.equal(n.status().lastReceipt, null);
});

test("full durable outbox evicts lower severity, never severe events for tests", async t => {
  const f = fixture(t); f.observe({ sessionTouchEnabled: true, lastTouchError: "SYNTHETIC" });
  f.advance(600000); f.observe({ sessionTouchEnabled: true, lastTouchError: "SYNTHETIC" });
  const state = JSON.parse(contents(f)), prototype = state.outbox[0];
  state.sequence = 24;
  state.outbox = Array.from({ length: 24 }, (_, i) => ({ ...prototype, id: i + 1, since: f.now() - i }));
  fs.writeFileSync(f.stateFile, JSON.stringify(state)); await f.n.close();
  const n = f.create();
  n.observe({ ...healthy, sessionTouchEnabled: true, lastTouchError: "SYNTHETIC", storageFailed: true });
  assert.equal(n.status().pending, 24);
  assert.ok(JSON.parse(contents(f)).outbox.some(e => e.code === "STORAGE_FAILED"));
  const status = await n.test(); assert.equal(status.lastError, "OUTBOX_FULL"); assert.equal(f.calls.length, 0);
  await n.flush(); assert.equal(f.calls.length, 1);
  assert.match(JSON.parse(f.calls[0].init.body).text, /STORAGE_FAILED/);
});

test("unknown durable fields are rejected and not copied into public status", async t => {
  const f = fixture(t); f.observe({ storageFailed: true }); const state = JSON.parse(contents(f));
  state.raw = "RAW_CANARY"; fs.writeFileSync(f.stateFile, JSON.stringify(state)); await f.n.close();
  const n = f.create(); await n.flush(); assert.equal(n.status().lastError, "STATE_CORRUPT");
  assert.equal(f.calls.length, 0); assert.ok(!JSON.stringify(n.status()).includes("RAW_CANARY"));
});

test("corrupt durable state fails closed rather than resetting dedupe", async t => {
  const f = fixture(t); f.observe({ storageFailed: true }); await f.n.close();
  fs.writeFileSync(f.stateFile, '{"version":1,"outbox":[{"text":"RAW_CANARY"}]}');
  const n = f.create(); await n.test(); await n.flush();
  assert.equal(n.status().lastError, "STATE_CORRUPT"); assert.equal(f.calls.length, 0);
  assert.ok(!JSON.stringify(n.status()).includes("RAW_CANARY"));
});

test("durable lastSentAt without receipt is corruption, not delivered", async t => {
  const f = fixture(t); f.observe({ storageFailed: true }); const state = JSON.parse(contents(f));
  state.lastSentAt = f.now(); fs.writeFileSync(f.stateFile, JSON.stringify(state)); await f.n.close();
  const n = f.create(); await n.flush();
  assert.equal(n.status().lastError, "STATE_CORRUPT"); assert.equal(n.status().lastSentAt, null);
  assert.equal(f.calls.length, 0);
});

test("rapidly changing incidents keep a bounded queue and preserve severe alarms", async t => {
  const f = fixture(t);
  for (let i = 0; i < 100; i++) {
    f.advance(HOUR); f.observe({ capacityWarning: true, uncertain: 1, oldestUncertainAt: f.now() - 400000 });
    f.observe();
  }
  f.observe({ storageFailed: true, loginTerminal: "CAPTCHA" });
  assert.ok(f.n.status().pending <= 24); assert.ok(codes(f.n).length <= 9);
  await f.n.flush(); assert.match(JSON.parse(f.calls[0].init.body).text, /STORAGE_FAILED|AUTH_BLOCKED/);
  assert.ok(Buffer.byteLength(contents(f)) < 65536);
});
