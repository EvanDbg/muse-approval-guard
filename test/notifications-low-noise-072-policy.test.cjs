"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { fixture, ordinary, TEN, HOUR, TWO } = require("./notifications-low-noise-072-helper.cjs");
const codes = n => n.status().active.map(x => x.code);
for (const [code, bad] of Object.entries(ordinary)) {
  test(`${code}: raw condition needs 599999/600000ms including persisted candidate`, async t => {
    const f = fixture(t); f.observe(bad);
    assert.deepEqual(codes(f.n), []); assert.equal(f.read().candidates[code], f.now());
    f.advance(TEN - 1); f.observe(bad); await f.n.flush();
    assert.deepEqual(codes(f.n), []); assert.equal(f.calls.length, 0);
    await f.n.close(); const n = f.create(); f.advance(1); f.observe(bad, n);
    assert.deepEqual(codes(n), [code]); await n.flush();
    assert.equal(f.calls.length, 1); assert.match(f.texts()[0], new RegExp(`ALERT ${code}`));
  });
  for (const reset of ["good", "paused"]) {
    test(`${code}: ${reset} resets candidate; one observation cannot bridge interrupted bad time`, async t => {
      const f = fixture(t); f.observe(bad); f.advance(TEN - 1);
      f.observe(reset === "paused" ? { ...bad, paused: true } : {});
      assert.equal(f.read().candidates[code], undefined);
      f.advance(TEN); f.observe(bad);
      assert.deepEqual(codes(f.n), []);
      f.advance(TEN - 1); f.observe(bad); assert.deepEqual(codes(f.n), []);
      f.advance(1); f.observe(bad); assert.deepEqual(codes(f.n), [code]);
    });
  }
  test(`${code}: reminder interval is two hours across restart`, async t => {
    const f = fixture(t); f.observe(bad); f.advance(TEN); f.observe(bad); await f.n.flush();
    await f.n.close(); const n = f.create();
    f.advance(HOUR); f.observe(bad, n); await n.flush(); assert.equal(f.calls.length, 1);
    f.advance(HOUR - 1); f.observe(bad, n); await n.flush(); assert.equal(f.calls.length, 1);
    f.advance(1); f.observe(bad, n); await n.flush(); assert.equal(f.calls.length, 2);
    assert.match(f.texts()[1], new RegExp(`REMINDER ${code}`));
  });
  test(`${code}: reincident cannot reset two-hour per-code cooldown`, async t => {
    const f = fixture(t); f.observe(bad); f.advance(TEN); f.observe(bad); await f.n.flush();
    const sentAt = f.now(); f.observe(); await f.n.close(); const n = f.create();
    f.observe(bad, n); f.advance(TEN); f.observe(bad, n); await n.flush();
    assert.equal(f.calls.length, 1); assert.equal(f.read().cooldowns[code], sentAt);
    f.advance(TWO - TEN - 1); f.observe(bad, n); await n.flush(); assert.equal(f.calls.length, 1);
    f.advance(1); f.observe(bad, n); await n.flush(); assert.equal(f.calls.length, 2);
    assert.match(f.texts()[1], new RegExp(`ALERT ${code}`));
  });
  for (const clear of ["healthy", "pause", "other-error"]) {
    test(`${code}: ${clear} never queues or sends ordinary recovery, including restart`, async t => {
      const f = fixture(t); f.observe(bad); f.advance(TEN); f.observe(bad); await f.n.flush();
      f.observe(clear === "pause" ? { ...bad, paused: true } : clear === "other-error" ? { reason: "HTTP_401" } : {});
      assert.equal(f.read().outbox.some(e => e.kind === "RECOVERY" && e.code === code), false);
      assert.equal(codes(f.n).includes(code), false);
      await f.n.close(); const n = f.create(); await n.flush();
      assert.equal(f.texts().some(text => text.includes(`RECOVERY ${code}`)), false);
      assert.equal(f.calls.length, clear === "other-error" ? 2 : 1);
    });
  }
}

test("raw lastPoll/nextTouchAt staleness still starts only after original five-minute prerequisite", t => {
  for (const type of ["lastPoll", "nextTouchAt"]) {
    const f = fixture(t), start = f.now();
    const bad = { [type]: start, sessionTouchEnabled: type === "nextTouchAt" };
    const code = type === "lastPoll" ? "UPSTREAM_FAILED" : "TOUCH_STALE";
    f.observe(bad); f.advance(300000); f.observe(bad);
    assert.equal(f.read().candidates[code], undefined); assert.deepEqual(codes(f.n), []);
    f.advance(1); f.observe(bad); assert.equal(f.read().candidates[code], f.now());
    f.advance(TEN - 1); f.observe(bad); assert.deepEqual(codes(f.n), []);
    f.advance(1); f.observe(bad); assert.deepEqual(codes(f.n), [code]);
  }
});

test("all ordinary codes and separate accounts have independent budgets, not a global mute", async t => {
  for (const accountId of ["a".repeat(32), "b".repeat(32)]) {
    const f = fixture(t, { accountId }), bad = Object.assign({}, ...Object.values(ordinary));
    f.observe(bad); f.advance(TEN); f.observe(bad);
    for (let i = 0; i < 4; i++) await f.n.flush();
    assert.equal(f.calls.length, 4);
    for (const code of Object.keys(ordinary)) assert.equal(f.texts().filter(x => x.includes(`ALERT ${code}`)).length, 1);
    assert.ok(f.texts().every(x => x.includes(`account_id=${accountId}`)));
  }
});

test("important alerts retain immediate conditions, one-hour cooldown and recovery", async t => {
  const conditions = { STORAGE_FAILED: { storageFailed: true }, AUTH_BLOCKED: { reason: "HTTP_401" },
    RATE_LIMITED: { reason: "HTTP_429" }, CAPACITY_WARNING: { capacityWarning: true } };
  for (const [code, bad] of Object.entries(conditions)) {
    const f = fixture(t); f.observe(bad); assert.deepEqual(codes(f.n), [code]); await f.n.flush();
    f.advance(HOUR - 1); f.observe(bad); await f.n.flush(); assert.equal(f.calls.length, 1);
    f.advance(1); f.observe(bad); await f.n.flush(); assert.equal(f.calls.length, 2);
    f.observe(); await f.n.flush(); assert.equal(f.calls.length, 3);
    assert.match(f.texts()[2], new RegExp(`RECOVERY ${code}`));
  }
});

test("old uncertain remains strictly older than five minutes with immediate eligibility", async t => {
  const f = fixture(t), bad = { uncertain: 1, oldestUncertainAt: f.now() };
  f.observe(bad); f.advance(300000); f.observe(bad); assert.deepEqual(codes(f.n), []);
  f.advance(1); f.observe(bad); assert.deepEqual(codes(f.n), ["UNCERTAIN_OLD"]); await f.n.flush();
  assert.equal(f.calls.length, 1);
  f.advance(HOUR); f.observe(bad); await f.n.flush(); assert.equal(f.calls.length, 2);
  f.observe(); await f.n.flush(); assert.match(f.texts()[2], /RECOVERY UNCERTAIN_OLD/);
});
