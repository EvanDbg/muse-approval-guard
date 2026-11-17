"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { Notifications } = require("../src/notifications.cjs");
const TEN = 600000, HOUR = 3600000, TWO = 7200000;
const healthy = { upstream: "healthy", paused: false };
const ordinary = {
  UPSTREAM_FAILED: { upstream: "degraded", reason: "UPSTREAM_UNAVAILABLE" },
  READBACK_FAILED: { readbackDegraded: true },
  TOUCH_FAILED: { sessionTouchEnabled: true, lastTouchError: "synthetic" },
  TOUCH_STALE: { sessionTouchEnabled: true, nextTouchAt: 1 },
};
const receipt = () => new Response(JSON.stringify({ ok: true, result: { message_id: 17, chat: { id: 12345 } } }));
function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || "/Users/evan/.hermes/cache/scratch", "n72-"));
  const dataDir = path.join(root, "d"), secretsDir = path.join(root, "s");
  fs.mkdirSync(dataDir, { mode: 0o700 }); fs.mkdirSync(secretsDir, { mode: 0o700 });
  fs.writeFileSync(path.join(secretsDir, "notifications.json"), JSON.stringify({ version: 1, enabled: true,
    botToken: "123456:" + "SYNTHETIC_OFFLINE_".repeat(2), chatId: "12345" }), { mode: 0o600 });
  let now = 1700000000000;
  const calls = [], instances = [], stateFile = path.join(dataDir, "notifications-state.json");
  const f = { root, dataDir, stateFile, calls, now: () => now, advance: ms => { now += ms; },
    read: () => JSON.parse(fs.readFileSync(stateFile, "utf8")),
    write: state => fs.writeFileSync(stateFile, JSON.stringify(state), { mode: 0o600 }),
    create: () => {
      const n = new Notifications({ dataDir, secretsDir, accountId: options.accountId, clock: () => now,
        fetchImpl: async (url, init) => {
          calls.push({ url, init, durable: f.read() });
          return options.fetchImpl ? options.fetchImpl(url, init) : receipt();
        } });
      instances.push(n); return n;
    },
    observe: (fields = {}, n = f.n) => n.observe({ ...healthy, ...fields }),
    texts: () => calls.map(c => JSON.parse(c.init.body).text),
  };
  f.n = f.create();
  t.after(async () => { for (const n of instances) await n.close(); fs.chmodSync(dataDir, 0o700); fs.rmSync(root, { recursive: true, force: true }); });
  return f;
}
function event(id, code, kind, now, overrides = {}) {
  return { id, code, kind, since: now - TEN, at: now, count: 0, duration: TEN,
    attempts: 0, nextAt: now, intentAt: null, ...overrides };
}
module.exports = { fixture, ordinary, healthy, receipt, event, TEN, HOUR, TWO };
