"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { setImmediate: turn } = require("node:timers/promises");
const { fixture, ordinary, event, receipt, TEN, HOUR, TWO } = require("./notifications-low-noise-072-helper.cjs");
async function legacy(f) {
  await f.n.close();
  const s = f.read(), now = f.now();
  s.sequence = 42; s.lastSentAt = now - 1; s.lastReceipt = { messageId: 9, chatId: "12345" };
  s.cooldowns = { UPSTREAM_FAILED: now - 2, AUTH_BLOCKED: now - 3 };
  s.candidates = { READBACK_FAILED: now - 100 };
  s.active = { AUTH_BLOCKED: { since: now - TEN, lastQueuedAt: now, lastSentAt: null } };
  s.outbox = Object.keys(ordinary).map((code, i) => event(i + 1, code, "RECOVERY", now,
    { attempts: i, intentAt: i ? now : null, nextAt: now + (i ? HOUR : 0) }));
  s.outbox.push(event(40, "AUTH_BLOCKED", "ALERT", now, { attempts: 2, intentAt: now, nextAt: now + 30000 }),
    event(41, "STORAGE_FAILED", "RECOVERY", now), event(42, "TEST", "TEST", now, { nextAt: now + HOUR }));
  f.write(s); return s;
}

test("legacy v1 ordinary recoveries including durable retry intents are privately purged without losing other state", async t => {
  const f = fixture(t), before = await legacy(f), n = f.create();
  assert.notEqual(n.status().lastError, "STATE_CORRUPT");
  await n.flush();
  const sent = f.calls[0].durable;
  assert.equal(sent.outbox.some(e => e.kind === "RECOVERY" && ordinary[e.code]), false);
  assert.equal(f.calls.length, 1); assert.match(f.texts()[0], /RECOVERY STORAGE_FAILED/);
  const state = f.read();
  assert.deepEqual(Object.keys(state).sort(), Object.keys(before).sort()); assert.equal(state.version, 1);
  assert.equal(state.sequence, before.sequence); assert.deepEqual(state.active, before.active);
  assert.deepEqual(state.candidates, before.candidates); assert.deepEqual(state.cooldowns, before.cooldowns);
  assert.deepEqual(state.outbox, before.outbox.filter(e => [40, 42].includes(e.id)));
  assert.equal(fs.statSync(f.stateFile).mode & 0o777, 0o600);
  await n.close(); const restarted = f.create(); f.advance(29999); await restarted.flush(); assert.equal(f.calls.length, 1);
  f.advance(1); await restarted.flush(); assert.equal(f.calls.length, 2);
  assert.match(f.texts()[1], /ALERT AUTH_BLOCKED/);
  f.advance(TWO); for (let i = 0; i < 6; i++) await restarted.flush();
  assert.equal(f.texts().some(x => /RECOVERY (UPSTREAM_FAILED|READBACK_FAILED|TOUCH_FAILED|TOUCH_STALE)/.test(x)), false);
  assert.match(f.texts()[2], /TEST TEST/);
});

test("legacy recovery-only queue is durably removed even before due time and preserves receipt/sequence/cooldowns", async t => {
  const f = fixture(t), s = await legacy(f);
  s.outbox = s.outbox.slice(0, 4); f.write(s);
  const n = f.create(); await n.flush();
  assert.equal(f.calls.length, 0); assert.deepEqual(f.read(), { ...s, outbox: [] });
});

test("legacy cleanup persistence failure cannot send an uncommitted ordinary recovery or critical intent", async t => {
  const f = fixture(t), before = await legacy(f);
  fs.chmodSync(f.dataDir, 0o500);
  try {
    assert.throws(() => fs.writeFileSync(f.dataDir + "/probe", "x"), { code: "EACCES" });
    const n = f.create(); await n.flush();
    assert.equal(n.status().lastError, "STATE_WRITE_FAILED"); assert.equal(f.calls.length, 0);
    assert.deepEqual(f.read(), before);
    fs.chmodSync(f.dataDir, 0o700); await n.flush();
    assert.equal(f.calls.length, 1); assert.match(f.texts()[0], /RECOVERY STORAGE_FAILED/);
    assert.equal(f.calls[0].durable.outbox.some(e => e.kind === "RECOVERY" && ordinary[e.code]), false);
  } finally { fs.chmodSync(f.dataDir, 0o700); }
});

test("pause during ordinary in-flight send keeps intent ownership and does not enqueue recovery", async t => {
  let release;
  const f = fixture(t, { fetchImpl: () => new Promise(resolve => { release = resolve; }) });
  const bad = ordinary.UPSTREAM_FAILED;
  f.observe(bad); f.advance(TEN); f.observe(bad);
  const p = f.n.flush(); await turn();
  const intent = f.read().outbox[0]; assert.equal(intent.attempts, 1); assert.equal(intent.intentAt, f.now());
  f.observe({ ...bad, paused: true, storageFailed: true });
  const during = f.read(); assert.ok(during.outbox.some(e => e.id === intent.id));
  assert.equal(during.outbox.some(e => e.kind === "RECOVERY" && e.code === "UPSTREAM_FAILED"), false);
  assert.ok(during.outbox.some(e => e.code === "STORAGE_FAILED"));
  release(receipt()); await p;
  assert.deepEqual(f.n.status().active.map(x => x.code), ["STORAGE_FAILED"]);
  assert.equal(f.read().outbox.some(e => e.id === intent.id), false);
  assert.equal(f.read().cooldowns.UPSTREAM_FAILED, f.now());
  assert.deepEqual(f.read().lastReceipt, { messageId: 17, chatId: "12345" });
});

test("ordinary transport retry keeps bounded backoff/429 intent rather than applying new-event cooldown", async t => {
  const f = fixture(t, { fetchImpl: async () => new Response(JSON.stringify({ parameters: { retry_after: 60 } }), { status: 429 }) });
  const bad = ordinary.READBACK_FAILED;
  f.observe(bad); f.advance(TEN); f.observe(bad); await f.n.flush();
  const id = f.read().outbox[0].id;
  assert.equal(f.read().outbox[0].attempts, 1);
  await f.n.close(); const n = f.create(); f.advance(59999); await n.flush(); assert.equal(f.calls.length, 1);
  f.advance(1); await n.flush(); assert.equal(f.calls.length, 2);
  for (let i = 0; i < 8; i++) { f.advance(HOUR); await n.flush(); }
  assert.equal(f.calls.length, 5); assert.equal(n.status().pending, 0);
  for (const [i, call] of f.calls.entries()) {
    const intent = call.durable.outbox.find(e => e.id === id);
    assert.equal(intent.attempts, i + 1); assert.notEqual(intent.intentAt, null);
  }
});

test("ordinary delayed successful retry starts a full two-hour new-event interval", async t => {
  let attempts = 0;
  const f = fixture(t, { fetchImpl: async () => { if (++attempts === 1) throw Error("offline"); return receipt(); } });
  const bad = ordinary.TOUCH_FAILED;
  f.observe(bad); f.advance(TEN); f.observe(bad); await f.n.flush();
  f.advance(30000); await f.n.flush(); assert.equal(f.calls.length, 2);
  f.advance(TWO - 1); f.observe(bad); await f.n.flush(); assert.equal(f.calls.length, 2);
  f.advance(1); f.observe(bad); await f.n.flush(); assert.equal(f.calls.length, 3);
});

test("ordinary failed candidate persistence cannot become an uncommitted send", async t => {
  const f = fixture(t), bad = ordinary.UPSTREAM_FAILED;
  f.observe(bad); f.advance(TEN);
  fs.unlinkSync(f.stateFile); fs.mkdirSync(f.stateFile);
  f.observe(bad); await f.n.flush();
  assert.equal(f.calls.length, 0); assert.equal(f.n.status().lastError, "STATE_WRITE_FAILED");
  assert.deepEqual(f.n.status().active, []);
});
