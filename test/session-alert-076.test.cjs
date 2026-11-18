"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { createAdmin } = require("../src/admin.cjs");
const { hashPassword } = require("../src/admin-auth.cjs");
const { atomicJSON } = require("../src/state.cjs");
const { Notifications } = require("../src/notifications.cjs");
const { NotificationPrefs, AlertHistory } = require("../src/alert-log.cjs");
const { startMultiService } = require("../src/multi-service.cjs");
const { parseConfig } = require("../src/config.cjs");
const { createApp } = require("../public/app.js");

const ORIGIN = "https://arm1.tail51f07c.ts.net:8444";
const HOST = "arm1.tail51f07c.ts.net:8444";
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

function request(port, method, route, { cookie = "", csrf = "", body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? "" : JSON.stringify(body);
    const headers = {
      Host: HOST,
      Connection: "close",
      ...(method === "POST" ? { Origin: ORIGIN, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      ...(csrf ? { "X-CSRF-Token": csrf } : {}),
    };
    const req = http.request({ host: "127.0.0.1", port, method, path: route, headers, agent: false }, res => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", c => { raw += c; });
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(raw); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, json });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function cookiePair(setCookieHeader) {
  const first = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  return first ? first.split(";")[0] : "";
}

test("admin session lasts 365 days, renews sliding Max-Age, survives server restart, and invalidates on logout/password change", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sess-076-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const authFile = path.join(dir, "secrets", "admin-auth.json");
  const sessionsFile = path.join(dir, "data", "admin-sessions.json");
  fs.mkdirSync(path.dirname(authFile), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.dirname(sessionsFile), { recursive: true, mode: 0o700 });

  const initialMaterial = await hashPassword("correct-admin-pass-1234");
  atomicJSON(authFile, initialMaterial);

  let now = 1_760_000_000_000;
  const stubController = {
    status: () => ({ mode: "observe", paused: true, credentialConfigured: false, connection: "untested", candidates: [], revision: 0 }),
    save: async () => ({}),
    check: async () => ({}),
    select: async () => ({}),
    finish: async () => ({}),
  };

  let admin = await createAdmin({
    origin: ORIGIN,
    host: "127.0.0.1",
    port: 0,
    auth: initialMaterial,
    authFile,
    sessionsFile,
    controller: stubController,
    clock: () => now,
  });
  t.after(async () => { await admin?.stop(); });

  // 1. Login sets persistent 365-day Max-Age=31536000 cookie
  const loginRes = await request(admin.address().port, "POST", "/api/login", {
    body: { password: "correct-admin-pass-1234" },
  });
  assert.equal(loginRes.status, 200);
  const rawSetCookie = Array.isArray(loginRes.headers["set-cookie"])
    ? loginRes.headers["set-cookie"][0]
    : loginRes.headers["set-cookie"];
  assert.match(rawSetCookie, /^__Host-muse_admin=[a-f0-9]{64}; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=31536000$/);
  const cookie = cookiePair(loginRes.headers["set-cookie"]);
  assert.equal(fs.existsSync(sessionsFile), true);

  // 2. Session remains valid after 45 days (> 1 month) and emits sliding Set-Cookie refresh
  now += 45 * DAY_MS;
  const statusAfter45d = await request(admin.address().port, "GET", "/api/status", { cookie });
  assert.equal(statusAfter45d.status, 200);
  assert.equal(typeof statusAfter45d.json.csrfToken, "string");
  const refreshedCookie = Array.isArray(statusAfter45d.headers["set-cookie"])
    ? statusAfter45d.headers["set-cookie"][0]
    : statusAfter45d.headers["set-cookie"];
  assert.match(refreshedCookie || "", /Max-Age=31536000/);

  // Immediate subsequent read (< 1 hour) does not needlessly spam Set-Cookie
  now += 5 * 1000;
  const statusImmediate = await request(admin.address().port, "GET", "/api/status", { cookie });
  assert.equal(statusImmediate.status, 200);
  assert.equal(statusImmediate.headers["set-cookie"], undefined);

  // 3. Simulated container restart: stop admin and recreate from persisted sessionsFile + authFile
  const savedCsrf = statusImmediate.json.csrfToken;
  await admin.stop();
  now += 2 * DAY_MS;
  admin = await createAdmin({
    origin: ORIGIN,
    host: "127.0.0.1",
    port: 0,
    auth: JSON.parse(fs.readFileSync(authFile, "utf8")),
    authFile,
    sessionsFile,
    controller: stubController,
    clock: () => now,
  });

  const afterRestart = await request(admin.address().port, "GET", "/api/status", { cookie });
  assert.equal(afterRestart.status, 200);
  assert.equal(afterRestart.json.csrfToken, savedCsrf);

  // Another 330 days pass (total 377 days since original login, < 365 days since sliding renewal!)
  now += 330 * DAY_MS;
  const stillAlive = await request(admin.address().port, "GET", "/api/status", { cookie });
  assert.equal(stillAlive.status, 200);

  // 4. Changing password immediately invalidates session in memory AND in sessionsFile
  const pwChange = await request(admin.address().port, "POST", "/api/admin/password", {
    cookie,
    csrf: savedCsrf,
    body: {
      currentPassword: "correct-admin-pass-1234",
      newPassword: "updated-admin-pass-5678",
      confirmPassword: "updated-admin-pass-5678",
    },
  });
  assert.equal(pwChange.status, 200);
  assert.equal(pwChange.json.reauthenticate, true);

  const rejectedAfterPwChange = await request(admin.address().port, "GET", "/api/status", { cookie });
  assert.equal(rejectedAfterPwChange.status, 401);

  // 5. Re-login with new password and verify explicit /api/logout removes persisted session
  const relogin = await request(admin.address().port, "POST", "/api/login", {
    body: { password: "updated-admin-pass-5678" },
  });
  assert.equal(relogin.status, 200);
  const cookie2 = cookiePair(relogin.headers["set-cookie"]);
  const st2 = await request(admin.address().port, "GET", "/api/status", { cookie: cookie2 });
  assert.equal(st2.status, 200);

  const logoutRes = await request(admin.address().port, "POST", "/api/logout", {
    cookie: cookie2,
    csrf: st2.json.csrfToken,
    body: {},
  });
  assert.equal(logoutRes.status, 200);

  // Restart again and confirm logged-out cookie cannot be resurrected
  await admin.stop();
  admin = await createAdmin({
    origin: ORIGIN,
    host: "127.0.0.1",
    port: 0,
    auth: JSON.parse(fs.readFileSync(authFile, "utf8")),
    authFile,
    sessionsFile,
    controller: stubController,
    clock: () => now,
  });
  const afterLogoutRestart = await request(admin.address().port, "GET", "/api/status", { cookie: cookie2 });
  assert.equal(afterLogoutRestart.status, 401);
});

test("muting Telegram push suppresses outbound messages while keeping active alerts and backend alert history", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alert-mute-076-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const dataDir = path.join(dir, "data");
  const secretsDir = path.join(dir, "secrets");
  fs.mkdirSync(dataDir, { mode: 0o700 });
  fs.mkdirSync(secretsDir, { mode: 0o700 });

  const botToken = "100000001:" + "B".repeat(35);
  fs.writeFileSync(
    path.join(secretsDir, "notifications.json"),
    JSON.stringify({ version: 1, enabled: true, botToken, chatId: "12345678" }),
    { mode: 0o600 }
  );

  let now = 1_760_000_000_000;
  const telegramCalls = [];
  const notifications = new Notifications({
    dataDir,
    secretsDir,
    clock: () => now,
    fetchImpl: async (url, init) => {
      telegramCalls.push({ url, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ ok: true, result: { message_id: telegramCalls.length, chat: { id: 12345678 } } }), { status: 200 });
    },
  });
  t.after(() => notifications.close());

  const history = new AlertHistory(dataDir, { clock: () => now });

  // Turn automatic push OFF
  notifications.setPushEnabled(false);
  assert.equal(notifications.pushEnabled, false);

  // Trigger AUTH_BLOCKED (an immediate critical alert) while push is OFF
  const obs1 = notifications.observe({
    now,
    paused: false,
    upstream: "blocked",
    reason: "HTTP_401",
    loginTerminal: null,
    uncertain: 0,
    retryWaiting: 0,
    readbackDegraded: false,
    capacityWarning: false,
    sessionTouchEnabled: false,
    storageFailed: false,
  });
  history.sync(obs1.active);
  await notifications.flush();

  // Zero Telegram HTTP calls sent, yet active alert and backend history are recorded!
  assert.equal(telegramCalls.length, 0);
  assert.equal(obs1.active.length, 1);
  assert.equal(obs1.active[0].code, "AUTH_BLOCKED");
  assert.equal(history.list().length, 1);
  assert.equal(history.list()[0].code, "AUTH_BLOCKED");
  assert.equal(history.list()[0].status, "active");

  // Resolve the alert while push is still OFF
  now += 15 * 60 * 1000;
  const obs2 = notifications.observe({
    now,
    paused: false,
    upstream: "healthy",
    reason: null,
    loginTerminal: null,
    uncertain: 0,
    retryWaiting: 0,
    readbackDegraded: false,
    capacityWarning: false,
    sessionTouchEnabled: false,
    storageFailed: false,
  });
  history.sync(obs2.active);
  await notifications.flush();

  assert.equal(telegramCalls.length, 0);
  assert.equal(obs2.active.length, 0);
  assert.equal(history.list().length, 1);
  assert.equal(history.list()[0].status, "resolved");
  assert.equal(history.list()[0].resolvedAt, now);

  // Manual test notification still works even when automatic alert push is muted
  await notifications.test();
  assert.equal(telegramCalls.length, 1);

  // Clearing resolved alert history removes resolved items
  history.clearResolved();
  assert.equal(history.list().length, 0);
});

test("multi-account service persists global and per-account push toggles without requiring pause", async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "m6-"));
  const secretsDir = fs.mkdtempSync(path.join(os.tmpdir(), "s6-"));
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(secretsDir, { recursive: true, force: true });
  });

  const authFile = path.join(secretsDir, "admin-auth.json");
  const material = await hashPassword("multi-admin-pass-1234");
  atomicJSON(authFile, material);

  let svc = await startMultiService({
    dataDir,
    secretsDir,
    config: parseConfig({}),
    admin: {
      origin: ORIGIN,
      host: "127.0.0.1",
      port: 0,
      auth: material,
      authFile,
      sessionsFile: path.join(dataDir, "admin-sessions.json"),
    },
  });
  t.after(async () => { await svc?.stop(); });

  const a1 = await svc.accounts.create("主账号");
  const a2 = await svc.accounts.create("副账号");

  const port = svc.admin.address().port;
  const login = await request(port, "POST", "/api/login", { body: { password: "multi-admin-pass-1234" } });
  const cookie = cookiePair(login.headers["set-cookie"]);
  const st = await request(port, "GET", "/api/status", { cookie });
  const csrf = st.json.csrfToken;

  // Mute only account 1 via /api/accounts/:id/control
  const muteA1 = await request(port, "POST", `/api/accounts/${a1.id}/control`, {
    cookie,
    csrf,
    body: { action: "notifications_off" },
  });
  assert.equal(muteA1.status, 200);
  const snapA1 = muteA1.json.accounts.accounts.find(x => x.id === a1.id);
  const snapA2 = muteA1.json.accounts.accounts.find(x => x.id === a2.id);
  assert.equal(snapA1.ops.notifications.accountPushEnabled, false);
  assert.equal(snapA1.ops.notifications.pushEnabled, false);
  assert.equal(snapA2.ops.notifications.accountPushEnabled, true);
  assert.equal(snapA2.ops.notifications.pushEnabled, true);

  // Mute global push via /api/ops/control
  const muteGlobal = await request(port, "POST", "/api/ops/control", {
    cookie,
    csrf,
    body: { action: "notifications_off" },
  });
  assert.equal(muteGlobal.status, 200);
  assert.equal(muteGlobal.json.ops.notificationsPushEnabled, false);
  for (const acc of muteGlobal.json.ops.accounts) {
    assert.equal(acc.ops.notifications.globalPushEnabled, false);
    assert.equal(acc.ops.notifications.pushEnabled, false);
  }

  // Restart multi-service and confirm both admin session and push preferences survive restart
  await svc.stop();
  svc = await startMultiService({
    dataDir,
    secretsDir,
    config: parseConfig({}),
    admin: {
      origin: ORIGIN,
      host: "127.0.0.1",
      port: 0,
      auth: material,
      authFile,
      sessionsFile: path.join(dataDir, "admin-sessions.json"),
    },
  });
  const afterRestart = await request(svc.admin.address().port, "GET", "/api/accounts", { cookie });
  assert.equal(afterRestart.status, 200);
  assert.equal(afterRestart.json.notificationsPushEnabled, false);
  const restartedA1 = afterRestart.json.accounts.find(x => x.id === a1.id);
  const restartedA2 = afterRestart.json.accounts.find(x => x.id === a2.id);
  assert.equal(restartedA1.ops.notifications.accountPushEnabled, false);
  assert.equal(restartedA2.ops.notifications.accountPushEnabled, true);
});

test("UI toggles global/account push while running without pause or confirm dialog and renders alert history", async () => {
  const nodes = new Map();
  class El {
    constructor() {
      this.value = "";
      this.textContent = "";
      this.hidden = false;
      this.disabled = false;
      this.files = [];
      this.children = [];
      this.listeners = {};
      this.attrs = {};
      const classes = new Set();
      this.classList = {
        toggle(c, force) {
          const on = force === undefined ? !classes.has(c) : Boolean(force);
          if (on) classes.add(c); else classes.delete(c);
          return on;
        },
        contains(c) { return classes.has(c); },
      };
    }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    removeAttribute(k) { delete this.attrs[k]; }
    addEventListener(name, fn) { this.listeners[name] = fn; }
    replaceChildren(...items) { this.children = items; this.textContent = ""; }
    append(...items) { this.children.push(...items); }
  }
  const doc = {
    hidden: false,
    activeElement: null,
    documentElement: new El(),
    getElementById(id) { if (!nodes.has(id)) nodes.set(id, new El()); return nodes.get(id); },
    createElement() { return new El(); },
    addEventListener() {},
  };

  const A = "a".repeat(32);
  let globalOn = true, acctOn = true;
  let historyItems = [
    { id: 2, code: "AUTH_BLOCKED", since: 1760000100000, resolvedAt: null, status: "active" },
    { id: 1, code: "UPSTREAM_FAILED", since: 1760000000000, resolvedAt: 1760000050000, status: "resolved" },
  ];
  const calls = [];
  const confirms = [];

  const buildSnapshot = () => ({
    version: "0.7.0",
    multiAccount: true,
    globalPaused: false,
    notificationsPushEnabled: globalOn,
    storageBlocked: false,
    accounts: [{
      id: A,
      label: "运行中主号",
      enabled: true,
      removed: false,
      onboarding: {
        credentialConfigured: true,
        connection: "untested",
        candidates: [],
        selectedVM: null,
        activeVM: { id: "vm-1", name: "prod-vm" },
        lastCheck: null,
        vmChecked: false,
        finished: false,
        revision: 1,
        mode: "approve",
        paused: false,
      },
      ops: {
        version: "0.7.0",
        status: {
          mode: "approve",
          paused: false,
          busy: true,
          upstream: "healthy",
          reason: null,
          lastPoll: 1760000100000,
          retryWaiting: 0,
          nextRetryAt: null,
          uncertain: 0,
          approvedScopeMismatch: 0,
          readbackDegraded: false,
          login: { terminal: null, otpUncertain: false },
        },
        policy: { effective: "retry_always", description: "ok", scope: "destination_domain", intervalMs: 10000 },
        session: { enabled: true, intervalMs: 60000, touchFailures: 0 },
        capacity: { stateBytes: 1024, limitBytes: 8388608, submissions: 0, limitSubmissions: 10000, warning: false, archived: 0, archiveBytes: 0 },
        notifications: {
          enabled: true,
          configured: true,
          delivery: "idle",
          pending: 0,
          lastSentAt: null,
          lastError: null,
          active: [{ code: "AUTH_BLOCKED", since: 1760000100000, lastSentAt: null }],
          pushEnabled: globalOn && acctOn,
          globalPushEnabled: globalOn,
          accountPushEnabled: acctOn,
          history: historyItems,
        },
        pending: [],
        history: [],
      },
    }],
  });

  const app = createApp(doc, async (url, options) => {
    calls.push([url, options ? JSON.parse(options.body) : null]);
    if (url === "/api/status") {
      return { ok: true, status: 200, json: async () => ({ multiAccount: true, csrfToken: "csrf-076", passwordChangeAvailable: true }) };
    }
    if (url === "/api/accounts") {
      return { ok: true, status: 200, json: async () => buildSnapshot() };
    }
    if (url === "/api/ops/control") {
      const act = JSON.parse(options.body).action;
      if (act === "notifications_off") globalOn = false;
      if (act === "notifications_on") globalOn = true;
      return { ok: true, status: 200, json: async () => ({ ok: true, ops: buildSnapshot() }) };
    }
    if (url === `/api/accounts/${A}/control`) {
      const act = JSON.parse(options.body).action;
      if (act === "notifications_off") acctOn = false;
      if (act === "notifications_on") acctOn = true;
      if (act === "clear-alert-history") historyItems = historyItems.filter(x => x.status === "active");
      return { ok: true, status: 200, json: async () => ({ ok: true, accounts: buildSnapshot() }) };
    }
    throw new Error("unexpected url: " + url);
  }, {
    confirm(msg) { confirms.push(msg); return true; },
  });

  await app.refresh();

  const text = n => [n.textContent, ...n.children.map(text)].join(" ");
  // Alert history renders both active and resolved episodes
  const histText = text(doc.getElementById("ops-alert-history"));
  assert.match(histText, /认证受阻/);
  assert.match(histText, /告警中/);
  assert.match(histText, /上游连续失败/);
  assert.match(histText, /已恢复/);

  // Account is running (paused: false) AND worker is busy (busy: true), yet push switches are enabled!
  assert.equal(doc.getElementById("global-push-toggle").disabled, false);
  assert.equal(doc.getElementById("account-push-toggle").disabled, false);
  assert.equal(doc.getElementById("account-push-row").hidden, false);

  // Click per-account toggle -> sends notifications_off without confirmation dialog
  await doc.getElementById("account-push-toggle").listeners.click();
  assert.equal(confirms.length, 0);
  assert.equal(acctOn, false);
  assert.equal(doc.getElementById("account-push-toggle").attrs["aria-checked"], "false");
  assert.match(doc.getElementById("push-mode-badge").textContent, /仅后台记录/);
  assert.match(doc.getElementById("ops-notification-delivery").textContent, /已静音/);

  // Click global toggle -> sends root /api/ops/control notifications_off
  await doc.getElementById("global-push-toggle").listeners.click();
  assert.equal(globalOn, false);
  assert.equal(doc.getElementById("global-push-toggle").attrs["aria-checked"], "false");
  assert.equal(doc.getElementById("records-global-push-toggle").attrs["aria-checked"], "false");

  // Clear resolved alert history -> leaves only active alert, then disables clear button
  assert.equal(doc.getElementById("clear-alert-history").disabled, false);
  await doc.getElementById("clear-alert-history").listeners.click();
  assert.equal(historyItems.length, 1);
  assert.equal(doc.getElementById("clear-alert-history").disabled, true);
});
