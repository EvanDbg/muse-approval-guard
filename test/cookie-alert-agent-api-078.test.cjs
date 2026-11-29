"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { Notifications } = require("../src/notifications.cjs");
const { AlertHistory } = require("../src/alert-log.cjs");
const { hashPassword } = require("../src/admin-auth.cjs");
const { generateAgentToken, hashAgentToken } = require("../src/agent-auth.cjs");
const { atomicJSON } = require("../src/state.cjs");
const { startMultiService } = require("../src/multi-service.cjs");
const { parseConfig } = require("../src/config.cjs");

const PUBLIC_ORIGIN = "https://muse-guard.runner.cc.cd";
const PUBLIC_HOST = "muse-guard.runner.cc.cd";
const HOUR = 3600000;

function apiReq(port, method, route, { token = "", host = PUBLIC_HOST, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? "" : JSON.stringify(body);
    const headers = {
      Host: host,
      Connection: "close",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(method === "POST"
        ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }
        : {}),
    };
    const req = http.request({ host: "127.0.0.1", port, method, path: route, headers, agent: false }, (res) => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { raw += c; });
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

test("078 cookie_once policy: pushes ONLY AUTH_BLOCKED once (no reminders, no recovery, ignores other 8 codes) while backend history records all", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "n8-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dataDir = path.join(dir, "d");
  const secretsDir = path.join(dir, "s");
  fs.mkdirSync(dataDir, { mode: 0o700 });
  fs.mkdirSync(secretsDir, { mode: 0o700 });

  const botToken = "100000002:" + "C".repeat(35);
  fs.writeFileSync(
    path.join(secretsDir, "notifications.json"),
    JSON.stringify({ version: 1, enabled: true, botToken, chatId: "12345678" }),
    { mode: 0o600 },
  );

  let now = 1_764_000_000_000;
  const sent = [];
  const n = new Notifications({
    dataDir,
    secretsDir,
    clock: () => now,
    pushPolicy: "cookie_once",
    fetchImpl: async (_url, init) => {
      sent.push(JSON.parse(init.body).text);
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: sent.length, chat: { id: 12345678 } } }),
        { status: 200 },
      );
    },
  });
  t.after(() => n.close());
  const history = new AlertHistory(dataDir, { clock: () => now });

  const base = {
    paused: false,
    upstream: "healthy",
    reason: null,
    loginTerminal: null,
    uncertain: 0,
    retryWaiting: 0,
    readbackDegraded: false,
    capacityWarning: false,
    sessionTouchEnabled: true,
    lastTouchError: null,
    storageFailed: false,
  };

  // 1. Trigger non-cookie alerts: STORAGE_FAILED, RATE_LIMITED, CAPACITY_WARNING, UPSTREAM_FAILED (after 10m)
  let obs = n.observe({
    ...base,
    now,
    storageFailed: true,
    reason: "HTTP_429",
    capacityWarning: true,
    upstream: "degraded",
    readbackDegraded: true,
    lastTouchError: "TIMEOUT",
  });
  now += 600000;
  obs = n.observe({
    ...base,
    now,
    storageFailed: true,
    reason: "HTTP_429",
    capacityWarning: true,
    upstream: "degraded",
    readbackDegraded: true,
    lastTouchError: "TIMEOUT",
  });
  history.sync(obs.active);
  await n.flush();

  // ZERO Telegram pushes for non-cookie alerts, yet backend active + history recorded them!
  assert.equal(sent.length, 0);
  assert.ok(obs.active.some((x) => x.code === "STORAGE_FAILED"));
  assert.ok(obs.active.some((x) => x.code === "RATE_LIMITED"));
  assert.ok(history.list().some((x) => x.code === "STORAGE_FAILED"));

  // 2. Cookie expires -> triggers AUTH_BLOCKED -> sends EXACTLY 1 Telegram alert
  now += 10000;
  obs = n.observe({ ...base, now, upstream: "blocked", reason: "HTTP_401" });
  history.sync(obs.active);
  await n.flush();
  assert.equal(sent.length, 1);
  assert.match(sent[0], /ALERT AUTH_BLOCKED/);

  // 3. Even after 3 hours still expired -> NO hourly REMINDER sent!
  now += 3 * HOUR;
  n.observe({ ...base, now, upstream: "blocked", reason: "HTTP_401" });
  await n.flush();
  assert.equal(sent.length, 1);

  // 4. Cookie renewed & healthy -> NO RECOVERY sent!
  now += 60000;
  obs = n.observe({ ...base, now, upstream: "healthy", reason: null });
  history.sync(obs.active);
  await n.flush();
  assert.equal(sent.length, 1);
  assert.equal(obs.active.length, 0);

  // 5. Cookie expires AGAIN later -> sends 1 fresh ALERT for the new episode!
  now += 120000;
  n.observe({ ...base, now, upstream: "blocked", reason: "HTTP_401" });
  await n.flush();
  assert.equal(sent.length, 2);
  assert.match(sent[1], /ALERT AUTH_BLOCKED/);

  // 6. Manual test() still works
  await n.test();
  assert.equal(sent.length, 3);
  assert.match(sent[2], /TEST TEST/);
});

test("078 public Agent API: Bearer auth, cookie status polling, one-call cookie renew back to previous mode, wrong-VM fail-closed, and disabled account silence", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "m8-"));
  const secretsDir = fs.mkdtempSync(path.join(os.tmpdir(), "s8-"));
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(secretsDir, { recursive: true, force: true });
  });

  const adminAuthFile = path.join(secretsDir, "admin-auth.json");
  const adminMaterial = await hashPassword("admin-secret-pass-078");
  atomicJSON(adminAuthFile, adminMaterial);

  const rawAgentToken = generateAgentToken();
  const agentTokenFile = path.join(secretsDir, "agent-api-token.json");
  atomicJSON(agentTokenFile, hashAgentToken(rawAgentToken));

  const botToken = "100000003:" + "D".repeat(35);
  atomicJSON(path.join(secretsDir, "notifications.json"), {
    version: 1,
    enabled: true,
    botToken,
    chatId: "12345678",
  });

  let validCookie = "cookie-v1-initial";
  let upstreamFailAuth = false;
  const telegramSent = [];

  const onboardingCheck = async (cookie, selected) => {
    if (cookie === "cookie-wrong-account") {
      return { candidates: [{ id: "vm-other-99", name: "Wrong Account VM" }], vmChecked: false };
    }
    if (cookie !== validCookie) {
      const err = new Error("auth");
      err.code = "HTTP_401";
      throw err;
    }
    return {
      candidates: [{ id: "vm-prod-1", name: "Prod Node 1" }],
      vmChecked: Boolean(selected && selected.id === "vm-prod-1"),
    };
  };

  const clientFactory = async () => {
    if (upstreamFailAuth) {
      const err = new Error("expired");
      err.code = "HTTP_401";
      throw err;
    }
    return {
      list: async () => {
        if (upstreamFailAuth) {
          const err = new Error("expired");
          err.code = "HTTP_401";
          throw err;
        }
        return { pending: [] };
      },
      close: () => {},
    };
  };

  const svc = await startMultiService({
    dataDir,
    secretsDir,
    config: parseConfig({ intervalMs: 60000 }),
    onboardingCheck,
    clientFactory,
    notificationOptions: {
      pushPolicy: "cookie_once",
      fetchImpl: async (_url, init) => {
        telegramSent.push(JSON.parse(init.body).text);
        return new Response(
          JSON.stringify({ ok: true, result: { message_id: telegramSent.length, chat: { id: 12345678 } } }),
          { status: 200 },
        );
      },
    },
    admin: {
      origins: [PUBLIC_ORIGIN, "https://arm1.tail51f07c.ts.net:8444"],
      host: "127.0.0.1",
      port: 0,
      auth: adminMaterial,
      authFile: adminAuthFile,
      agentTokenFile,
    },
  });
  t.after(async () => { await svc.stop(); });

  const port = svc.admin.address().port;

  // Create & onboard account A into approve + running mode
  const a = await svc.accounts.create("主力号");
  await svc.accounts.save(a.id, validCookie);
  await svc.accounts.check(a.id);
  const rev = svc.accounts.snapshot().accounts[0].onboarding.revision;
  await svc.accounts.select(a.id, "vm-prod-1", rev);
  await svc.accounts.check(a.id);
  await svc.accounts.finish(a.id);
  await svc.accounts.control(a.id, "approve");
  await svc.accounts.control(a.id, "resume");

  // 1. Auth boundaries: missing/wrong token -> 401; Agent token cannot access browser /api/status -> 401
  assert.equal((await apiReq(port, "GET", "/api/agent/accounts")).status, 401);
  assert.equal((await apiReq(port, "GET", "/api/agent/accounts", { token: "mag_wrong_token_00000000000000000000" })).status, 401);
  assert.equal((await apiReq(port, "GET", "/api/status", { token: rawAgentToken })).status, 401);

  // 2. Poll accounts over public Host header (no Origin, no CSRF needed!)
  const listRes = await apiReq(port, "GET", "/api/agent/accounts", { token: rawAgentToken });
  assert.equal(listRes.status, 200);
  assert.equal(listRes.json.ok, true);
  assert.equal(listRes.json.accounts.length, 1);
  assert.equal(listRes.json.accounts[0].id, a.id);
  assert.equal(listRes.json.accounts[0].cookieExpired, false);
  assert.equal(listRes.json.accounts[0].mode, "approve");

  // 3. Simulate upstream HTTP_401 (Cookie expired!)
  upstreamFailAuth = true;
  const checkRes = await apiReq(port, "POST", `/api/agent/accounts/${a.id}/cookie-check`, {
    token: rawAgentToken,
    body: {},
  });
  assert.equal(checkRes.status, 200);
  assert.equal(checkRes.json.account.cookieExpired, true);
  assert.equal(checkRes.json.account.cookieState, "expired");
  assert.equal(checkRes.json.account.reason, "HTTP_401");

  const statusRes = await apiReq(port, "GET", `/api/agent/accounts/${a.id}/cookie-status`, {
    token: rawAgentToken,
  });
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.json.account.cookieExpired, true);

  // 4. Reject invalid cookie format BEFORE touching account (400 COOKIES_INVALID)
  const badFmt = await apiReq(port, "POST", `/api/agent/accounts/${a.id}/cookie-renew`, {
    token: rawAgentToken,
    body: { cookie: "bad cookie with spaces\n" },
  });
  assert.equal(badFmt.status, 400);
  assert.equal(badFmt.json.error, "COOKIES_INVALID");

  // 5. Reject wrong Muse account cookie that doesn't contain bound VM (409 VM_NOT_DISCOVERED)
  const wrongVm = await apiReq(port, "POST", `/api/agent/accounts/${a.id}/cookie-renew`, {
    token: rawAgentToken,
    body: { cookie: "cookie-wrong-account" },
  });
  assert.equal(wrongVm.status, 409);
  assert.equal(wrongVm.json.error, "VM_NOT_DISCOVERED");

  // 6. Write back fresh valid Cookie -> automatically rebinds bound VM, restores previous mode (approve), and resumes!
  validCookie = "cookie-v2-refreshed";
  upstreamFailAuth = false;
  const renewRes = await apiReq(port, "POST", `/api/agent/accounts/${a.id}/cookie-renew`, {
    token: rawAgentToken,
    body: { cookie: validCookie },
  });
  assert.equal(renewRes.status, 200);
  assert.equal(renewRes.json.ok, true);
  assert.equal(renewRes.json.renewed, true);
  assert.equal(renewRes.json.resumed, true);
  assert.equal(renewRes.json.previousMode, "approve");
  assert.equal(renewRes.json.mode, "approve");
  assert.equal(renewRes.json.account.paused, false);
  assert.equal(renewRes.json.account.mode, "approve");
  assert.equal(renewRes.json.account.cookieExpired, false);
  assert.equal(renewRes.json.account.cookieState, "valid");
  assert.doesNotMatch(JSON.stringify(renewRes.json), /cookie-v2-refreshed/);

  // 7. Disabled account does NOT report expired for renewal and refuses auto-renew unless enableIfDisabled=true; also silences push
  await svc.accounts.control(a.id, "disable");
  const disabledStatus = await apiReq(port, "GET", `/api/agent/accounts/${a.id}/cookie-status`, {
    token: rawAgentToken,
  });
  assert.equal(disabledStatus.status, 200);
  assert.equal(disabledStatus.json.account.cookieState, "disabled");
  assert.equal(disabledStatus.json.account.cookieExpired, false);

  const disabledRenew = await apiReq(port, "POST", `/api/agent/accounts/${a.id}/cookie-renew`, {
    token: rawAgentToken,
    body: { cookie: validCookie },
  });
  assert.equal(disabledRenew.status, 409);
  assert.equal(disabledRenew.json.error, "ACCOUNT_DISABLED");

  // Verify disabled account pushEnabled is false in ops snapshot
  const disabledOps = svc.accounts.snapshot().accounts.find((x) => x.id === a.id).ops;
  assert.equal(disabledOps.notifications.pushEnabled, false);
});
