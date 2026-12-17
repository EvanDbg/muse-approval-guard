"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { AccountCredentials, maskEmail } = require("../src/account-credentials.cjs");
const { makeProvider } = require("../src/provider.cjs");
const { Session } = require("../src/session.cjs");
const { LoginGuard } = require("../src/auth.cjs");
const { Store, Cookies, atomicJSON } = require("../src/state.cjs");
const { parseConfig } = require("../src/config.cjs");
const { startMultiService } = require("../src/multi-service.cjs");
const { hashPassword } = require("../src/admin-auth.cjs");
const { generateAgentToken, hashAgentToken } = require("../src/agent-auth.cjs");
const { createApp } = require("../public/app.js");

const ORIGIN = "https://guard.example.test";
const HOST = "guard.example.test";

function makeDir(prefix = "m8-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  return dir;
}

function reqJson(port, method, urlPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : JSON.stringify(body);
    const req = http.request({
      host: "127.0.0.1",
      port,
      method,
      path: urlPath,
      agent: false,
      headers: {
        Host: HOST,
        Connection: "close",
        ...(payload !== null ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, res => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let data = null;
        try { data = JSON.parse(text); } catch { data = text; }
        resolve({ status: res.statusCode, headers: res.headers, body: data, text });
      });
    });
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

test("080 AccountCredentials persists 0600, masks email, never leaks password, and clears cleanly", (t) => {
  const dir = makeDir("m8c-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "muse-credentials.json");
  const creds = new AccountCredentials(dir);

  assert.equal(creds.configured(), false);
  assert.equal(creds.canAutoRelogin(), false);
  assert.deepEqual(creds.publicStatus(), {
    configured: false,
    emailMasked: null,
    autoRelogin: false,
    updatedAt: null,
    lastLoginAt: null,
    lastLoginError: null,
  });

  creds.save({ email: "fanevan2011@gmail.com", password: "SuperSecretPassword!99", autoRelogin: true });
  const stat = fs.statSync(file);
  assert.equal(stat.mode & 0o777, 0o600);
  assert.equal(maskEmail("fanevan2011@gmail.com"), "fa***11@gmail.com");

  const reloaded = new AccountCredentials(dir);
  assert.equal(reloaded.configured(), true);
  assert.equal(reloaded.canAutoRelogin(), true);
  const pub = reloaded.publicStatus();
  assert.equal(pub.configured, true);
  assert.equal(pub.emailMasked, "fa***11@gmail.com");
  assert.equal(pub.autoRelogin, true);
  assert.equal(JSON.stringify(pub).includes("SuperSecretPassword"), false);

  reloaded.setAutoRelogin(false);
  assert.equal(reloaded.canAutoRelogin(), false);
  assert.equal(reloaded.configured(), true);

  reloaded.clear();
  assert.equal(reloaded.configured(), false);
  assert.equal(fs.existsSync(file), false);
});

test("080 makeProvider and Session.touch auto-relogin on HTTP_401 and enforce LoginGuard circuit breaker", async (t) => {
  const dir = makeDir("m8p-");
  const secretsDir = makeDir("m8ps-");
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(secretsDir, { recursive: true, force: true });
  });
  const store = new Store(dir);
  store.state.paused = false;
  store.save();
  const creds = new AccountCredentials(dir);
  creds.save({ email: "auto@example.com", password: "pw-auto-relogin-1", autoRelogin: true });

  const jar = new Cookies(dir);
  jar.rotate(["hatch_sess=expired-cookie-1"]);

  let now = 1_700_000_000_000;
  let loginCount = 0;

  const loginImpl = async (cred, cookies, guard) => {
    assert.equal(cred.email, "auto@example.com");
    assert.equal(cred.password, "pw-auto-relogin-1");
    guard.begin();
    loginCount++;
    cookies.rotate([`hatch_sess=fresh-cookie-${loginCount}`]);
  };

  const provider = makeProvider({
    dataDir: dir,
    secretsDir,
    store,
    config: parseConfig({ autoLogin: false, sessionTouchEnabled: true }),
    accountCredentials: creds,
    clock: () => now,
    cookieFactory: () => jar,
    connectImpl: async (vm, cookies) => {
      if (cookies.header() === "hatch_sess=expired-cookie-1") {
        const e = new Error("HTTP_401");
        e.code = "HTTP_401";
        throw e;
      }
      return { jwt: "jwt-fresh", vmId: vm.id, cookie: cookies.header() };
    },
    loginImpl,
  });

  // 1. makeProvider auto-relogs seamlessly on HTTP_401 when allowLogin: true
  const conn = await provider({ id: "vm-1" }, { allowLogin: true });
  assert.equal(conn.jwt, "jwt-fresh");
  assert.equal(loginCount, 1);
  assert.equal(jar.header(), "hatch_sess=fresh-cookie-1");
  assert.equal(creds.publicStatus().lastLoginError, null);
  assert.ok(creds.publicStatus().lastLoginAt > 0);

  // 2. Session.touch() also auto-relogs on HTTP_401 via relogin callback
  let touchMintCalls = 0;
  const session = new Session({
    dataDir: dir,
    config: parseConfig({ sessionTouchEnabled: true, sessionTouchIntervalMs: 60_000 }),
    store,
    clock: () => now,
    mint: async (_vm, cookies) => {
      touchMintCalls++;
      if (touchMintCalls === 1) {
        const e = new Error("HTTP_401");
        e.code = "HTTP_401";
        throw e;
      }
      cookies.onTokenMint();
      return { jwt: "jwt-touch-2" };
    },
    relogin: async (wrappedCookies) => {
      await loginImpl(creds.get(), wrappedCookies, new LoginGuard(store, () => now));
      creds.recordSuccess(now);
      return true;
    },
  });

  await session.touch({ id: "vm-1" }, jar);
  assert.equal(loginCount, 2);
  assert.equal(jar.header(), "hatch_sess=fresh-cookie-2");
  assert.equal(session.status().lastTouchError, null);

  // 3. 3rd attempt within 6h trips LoginGuard LOGIN_BREAKER!
  jar.rotate(["hatch_sess=expired-cookie-1"]);
  await assert.rejects(() => provider({ id: "vm-1" }, { allowLogin: true }), (err) => err.code === "LOGIN_BREAKER");
  assert.equal(loginCount, 2);

  // 4. After breaker reset (requires paused state), NO_MATCH marks terminal & stops further login attempts
  store.state.paused = true;
  store.save();
  new LoginGuard(store, () => now).reset();
  store.state.paused = false;
  store.save();
  const badProvider = makeProvider({
    dataDir: dir,
    secretsDir,
    store,
    config: parseConfig({ autoLogin: false }),
    accountCredentials: creds,
    clock: () => now,
    cookieFactory: () => jar,
    connectImpl: async () => { const e = new Error("HTTP_401"); e.code = "HTTP_401"; throw e; },
    loginImpl: async (_cred, _cookies, guard) => {
      guard.begin();
      guard.stop("NO_MATCH");
      const e = new Error("NO_MATCH");
      e.code = "NO_MATCH";
      throw e;
    },
  });
  await assert.rejects(() => badProvider({ id: "vm-1" }, { allowLogin: true }), (err) => err.code === "NO_MATCH");
  assert.equal(store.state.login.terminal, "NO_MATCH");
  assert.equal(creds.publicStatus().lastLoginError, "NO_MATCH");
});

test("080 multi-service credentials-login, wrong-VM protection, auto_relogin toggle, clear, and agent password-relogin", async (t) => {
  const dataDir = makeDir("m8d-");
  const secretsDir = makeDir("m8s-");
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(secretsDir, { recursive: true, force: true });
  });

  const adminPassword = "AdminTestPassword#2026";
  const adminAuthFile = path.join(secretsDir, "admin-auth.json");
  const adminMaterial = await hashPassword(adminPassword);
  atomicJSON(adminAuthFile, adminMaterial);

  const agentToken = generateAgentToken();
  const agentTokenFile = path.join(secretsDir, "agent-api-token.json");
  atomicJSON(agentTokenFile, hashAgentToken(agentToken));

  let loginCalls = 0;
  const loginImpl = async ({ email, password }, cookies, guard) => {
    guard.begin();
    loginCalls++;
    if (password === "wrong-pass") {
      guard.stop("NO_MATCH");
      const e = new Error("NO_MATCH");
      e.code = "NO_MATCH";
      throw e;
    }
    if (email === "other@example.com") {
      cookies.rotate(["hatch_sess=cookie-other-account"]);
      return;
    }
    cookies.rotate([`hatch_sess=cookie-ok-${loginCalls}`]);
  };

  const onboardingCheck = async (cookie, selected) => {
    if (cookie === "cookie-other-account") {
      return {
        candidates: [{ id: "vm-other-999", name: "Other Account VM" }],
        vmChecked: Boolean(selected && selected.id === "vm-other-999"),
      };
    }
    if (typeof cookie === "string" && cookie.startsWith("cookie-ok-")) {
      return {
        candidates: [{ id: "vm-main-001", name: "Main Prod VM" }],
        vmChecked: Boolean(selected && selected.id === "vm-main-001"),
      };
    }
    const e = new Error("HTTP_401");
    e.code = "HTTP_401";
    throw e;
  };

  const clientFactory = async () => ({
    list: async () => ({ pending: [] }),
    close: () => {},
  });

  const svc = await startMultiService({
    dataDir,
    secretsDir,
    config: parseConfig({ intervalMs: 60000 }),
    onboardingCheck,
    clientFactory,
    providerOptions: { loginImpl },
    admin: {
      origins: [ORIGIN],
      host: "127.0.0.1",
      port: 0,
      auth: adminMaterial,
      authFile: adminAuthFile,
      agentTokenFile,
    },
  });
  t.after(async () => { await svc.stop(); });

  const port = svc.admin.address().port;

  // 1. Admin login
  const loginRes = await reqJson(port, "POST", "/api/login", { Origin: ORIGIN }, { password: adminPassword });
  assert.equal(loginRes.status, 200);
  const cookieHeader = loginRes.headers["set-cookie"][0].split(";")[0];

  const statusRes = await reqJson(port, "GET", "/api/status", { Cookie: cookieHeader });
  assert.equal(statusRes.status, 200);
  const csrf = statusRes.body.csrfToken;
  const authHeaders = { Origin: ORIGIN, Cookie: cookieHeader, "X-CSRF-Token": csrf };

  // 2. Create a new account
  const created = await reqJson(port, "POST", "/api/accounts", authHeaders, { label: "密码测试号" });
  assert.equal(created.status, 200);
  const acctId = created.body.accountId;

  // 3. New account password login -> autoBound: false, discovers VM, saves masked credentials
  const firstLogin = await reqJson(port, "POST", `/api/accounts/${acctId}/credentials-login`, authHeaders, {
    email: "alice.muse@example.com",
    password: "MusePassword!123",
    save: true,
    autoRelogin: true,
  });
  assert.equal(firstLogin.status, 200);
  assert.equal(firstLogin.body.ok, true);
  assert.equal(firstLogin.body.autoBound, false);
  const acct1 = firstLogin.body.accounts.accounts.find(a => a.id === acctId);
  assert.equal(acct1.onboarding.connection, "connected");
  assert.equal(acct1.onboarding.candidates[0].id, "vm-main-001");
  assert.equal(acct1.ops.credentials.configured, true);
  assert.equal(acct1.ops.credentials.emailMasked, "al***se@example.com");
  assert.equal(acct1.ops.credentials.autoRelogin, true);
  assert.equal(firstLogin.text.includes("MusePassword!123"), false);

  // 4. Bind VM + finish + switch to approve mode
  const sel = await reqJson(port, "POST", `/api/accounts/${acctId}/select-vm`, authHeaders, {
    vmId: "vm-main-001",
    revision: acct1.onboarding.revision,
  });
  assert.equal(sel.status, 200);
  assert.equal((await reqJson(port, "POST", `/api/accounts/${acctId}/check`, authHeaders, {})).status, 200);
  assert.equal((await reqJson(port, "POST", `/api/accounts/${acctId}/finish`, authHeaders, {})).status, 200);
  assert.equal((await reqJson(port, "POST", `/api/accounts/${acctId}/control`, authHeaders, { action: "approve" })).status, 200);

  // 5. Wrong-account password login on bound account must fail 409 VM_NOT_DISCOVERED, preserve approve mode & NOT overwrite credentials!
  const wrongVm = await reqJson(port, "POST", `/api/accounts/${acctId}/credentials-login`, authHeaders, {
    email: "other@example.com",
    password: "OtherPassword!99",
    save: true,
    autoRelogin: true,
  });
  assert.equal(wrongVm.status, 409);
  assert.equal(wrongVm.body.error, "VM_NOT_DISCOVERED");
  const afterWrong = await reqJson(port, "GET", "/api/accounts", { Cookie: cookieHeader });
  const acctAfterWrong = afterWrong.body.accounts.find(a => a.id === acctId);
  assert.equal(acctAfterWrong.ops.status.mode, "approve");
  assert.equal(acctAfterWrong.ops.credentials.emailMasked, "al***se@example.com");

  // 6. Valid password re-login on bound approve account -> autoBound: true, previousMode: "approve", paused for user launch
  const renewRes = await reqJson(port, "POST", `/api/accounts/${acctId}/credentials-login`, authHeaders, {
    useSaved: true,
    save: true,
    autoRelogin: true,
  });
  assert.equal(renewRes.status, 200);
  assert.equal(renewRes.body.autoBound, true);
  assert.equal(renewRes.body.previousMode, "approve");
  const acctRenewed = renewRes.body.accounts.accounts.find(a => a.id === acctId);
  assert.equal(acctRenewed.onboarding.finished, true);
  assert.equal(acctRenewed.ops.status.paused, true);

  assert.equal(acctRenewed.ops.vmWake?.enabled, true);
  for (const enabled of [false, true]) {
    const res = await reqJson(port, "POST", `/api/accounts/${acctId}/control`, authHeaders,
      { action: enabled ? "vm_wake_on" : "vm_wake_off" });
    assert.equal(res.status, 200);
    assert.equal(res.body.accounts.accounts.find(a => a.id === acctId).ops.vmWake.enabled, enabled);
  }
  // 7. Toggle auto_relogin_off / auto_relogin_on
  const offRes = await reqJson(port, "POST", `/api/accounts/${acctId}/control`, authHeaders, { action: "auto_relogin_off" });
  assert.equal(offRes.status, 200);
  assert.equal(offRes.body.accounts.accounts.find(a => a.id === acctId).ops.credentials.autoRelogin, false);
  const onRes = await reqJson(port, "POST", `/api/accounts/${acctId}/control`, authHeaders, { action: "auto_relogin_on" });
  assert.equal(onRes.status, 200);
  assert.equal(onRes.body.accounts.accounts.find(a => a.id === acctId).ops.credentials.autoRelogin, true);

  // 8. Public Agent API password-relogin with useSaved: true, mode: "approve", resume: true
  const agentList = await reqJson(port, "GET", "/api/agent/accounts", { Authorization: `Bearer ${agentToken}` });
  assert.equal(agentList.status, 200);
  assert.equal(agentList.body.accounts.find(a => a.id === acctId).passwordAutoRelogin, true);

  const agentRelogin = await reqJson(port, "POST", `/api/agent/accounts/${acctId}/password-relogin`, {
    Authorization: `Bearer ${agentToken}`,
  }, { useSaved: true, mode: "approve", resume: true });
  assert.equal(agentRelogin.status, 200);
  assert.equal(agentRelogin.body.ok, true);
  assert.equal(agentRelogin.body.account.mode, "approve");
  assert.equal(agentRelogin.body.account.paused, false);

  // 9. Clear saved credentials
  const cleared = await reqJson(port, "POST", `/api/accounts/${acctId}/credentials-clear`, authHeaders, {});
  assert.equal(cleared.status, 200);
  const acctCleared = cleared.body.accounts.accounts.find(a => a.id === acctId);
  assert.equal(acctCleared.ops.credentials.configured, false);
  assert.equal(acctCleared.ops.credentials.autoRelogin, false);
});

test("082 credentials-login surfaces CAPTCHA when post-login onboarding check hits checkpointRequired", async (t) => {
  const dataDir = makeDir("m82d-");
  const secretsDir = makeDir("m82s-");
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(secretsDir, { recursive: true, force: true });
  });

  const adminPassword = "AdminTestPassword#2026";
  const adminAuthFile = path.join(secretsDir, "admin-auth.json");
  const adminMaterial = await hashPassword(adminPassword);
  atomicJSON(adminAuthFile, adminMaterial);

  const svc = await startMultiService({
    dataDir,
    secretsDir,
    config: parseConfig({ intervalMs: 60000 }),
    onboardingCheck: async () => {
      const e = new Error("CAPTCHA");
      e.code = "CAPTCHA";
      throw e;
    },
    clientFactory: async () => ({ list: async () => ({ pending: [] }), close: () => {} }),
    providerOptions: {
      loginImpl: async (_cred, cookies, guard) => {
        guard.begin();
        cookies.rotate(["hatch_sess=fresh-checkpoint-cookie"]);
        guard.success();
      },
    },
    admin: {
      origins: [ORIGIN],
      host: "127.0.0.1",
      port: 0,
      auth: adminMaterial,
      authFile: adminAuthFile,
    },
  });
  t.after(async () => { await svc.stop(); });

  const port = svc.admin.address().port;
  const loginRes = await reqJson(port, "POST", "/api/login", { Origin: ORIGIN }, { password: adminPassword });
  const cookieHeader = loginRes.headers["set-cookie"][0].split(";")[0];
  const statusRes = await reqJson(port, "GET", "/api/status", { Cookie: cookieHeader });
  const authHeaders = { Origin: ORIGIN, Cookie: cookieHeader, "X-CSRF-Token": statusRes.body.csrfToken };

  const created = await reqJson(port, "POST", "/api/accounts", authHeaders, { label: "检查点测试号" });
  const acctId = created.body.accountId;

  const cpRes = await reqJson(port, "POST", `/api/accounts/${acctId}/credentials-login`, authHeaders, {
    email: "checkpoint@example.com",
    password: "ValidPassword!123",
    save: true,
    autoRelogin: true,
  });
  assert.equal(cpRes.status, 409);
  assert.equal(cpRes.body.error, "CAPTCHA");
});

test("080 UI password login wipes inputs, handles 401 NO_MATCH without logout, shows Launch Card on autoBound, and toggles auto-relogin", async () => {
  const nodes = new Map();
  class El {
    constructor() {
      this.value = "";
      this.textContent = "";
      this.children = [];
      this.listeners = {};
      this.hidden = false;
      this.disabled = false;
      this.attributes = {};
      this.classes = new Set();
      this.classList = {
        add: (...ns) => ns.forEach(n => this.classes.add(n)),
        remove: (...ns) => ns.forEach(n => this.classes.delete(n)),
        toggle: (n, on) => { if (on === undefined) on = !this.classes.has(n); if (on) this.classes.add(n); else this.classes.delete(n); },
        contains: n => this.classes.has(n),
      };
    }
    addEventListener(k, f) { this.listeners[k] = f; }
    replaceChildren(...c) { this.children = c; this.textContent = ""; this.value = ""; }
    append(...c) { this.children.push(...c); }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    removeAttribute(k) { delete this.attributes[k]; }
    focus() {}
  }
  const doc = {
    documentElement: new El(),
    hidden: false,
    activeElement: null,
    createElement: () => new El(),
    getElementById(id) { if (!nodes.has(id)) nodes.set(id, new El()); return nodes.get(id); },
    addEventListener() {},
  };

  const A = "a".repeat(32);
  const data = {
    version: "0.7.0",
    multiAccount: true,
    globalPaused: false,
    notificationsPushEnabled: true,
    storageBlocked: false,
    accounts: [{
      id: A,
      label: "主号",
      enabled: true,
      removed: false,
      onboarding: {
        mode: "approve",
        paused: true,
        credentialConfigured: true,
        connection: "invalid",
        revision: 3,
        candidates: [],
        selectedVM: null,
        activeVM: { id: "vm-1", name: "Prod VM" },
        lastCheck: null,
        vmChecked: false,
        finished: false,
      },
      ops: {
        version: "0.7.0",
        status: { mode: "approve", paused: true, busy: false, upstream: "error", reason: "HTTP_401", login: { terminal: null, otpUncertain: false } },
        policy: { effective: "retry_always", scope: "destination_domain", intervalMs: 10000 },
        session: { enabled: true, intervalMs: 300000, touchFailures: 1 },
        credentials: { configured: false, emailMasked: null, autoRelogin: false, updatedAt: null, lastLoginAt: null, lastLoginError: null },
        capacity: { stateBytes: 1024, limitBytes: 8388608, submissions: 0, limitSubmissions: 10000, warning: false, archived: 0, archiveBytes: 0 },
        notifications: { enabled: true, configured: true, delivery: "ok", pending: 0, active: [], history: [], pushEnabled: true, globalPushEnabled: true, accountPushEnabled: true },
        pending: [],
        history: [],
      },
    }],
  };

  const calls = [];
  const okResp = (value, status = 200) => ({ ok: status < 400, status, json: async () => value });
  const app = createApp(doc, async (url, options) => {
    const body = options ? JSON.parse(options.body) : null;
    calls.push({ url, body });
    if (url === "/api/status") return okResp({ multiAccount: true, csrfToken: "csrf-080" });
    if (url === "/api/accounts") return okResp(data);
    if (url === `/api/accounts/${A}/credentials-login`) {
      // Inputs must already be wiped before request completes
      assert.equal(doc.getElementById("muse-email").value, "");
      assert.equal(doc.getElementById("muse-password").value, "");
      if (body.password === "bad") return okResp({ error: "NO_MATCH" }, 401);
      data.accounts[0].onboarding.connection = "connected";
      data.accounts[0].onboarding.finished = true;
      data.accounts[0].onboarding.mode = "observe";
      data.accounts[0].ops.status.mode = "observe";
      data.accounts[0].ops.status.upstream = "ok";
      data.accounts[0].ops.status.reason = null;
      data.accounts[0].ops.credentials = {
        configured: true,
        emailMasked: "fa***11@gmail.com",
        autoRelogin: true,
        updatedAt: Date.now(),
        lastLoginAt: Date.now(),
        lastLoginError: null,
      };
      return okResp({ ok: true, autoBound: true, previousMode: "approve", accounts: data });
    }
    if (url === `/api/accounts/${A}/control`) {
      if (body.action.startsWith("vm_wake_")) data.accounts[0].ops.vmWake.enabled = body.action === "vm_wake_on";
      if (body.action === "auto_relogin_off") data.accounts[0].ops.credentials.autoRelogin = false;
      if (body.action === "auto_relogin_on") data.accounts[0].ops.credentials.autoRelogin = true;
      return okResp({ ok: true, accounts: data });
    }
    return okResp(data);
  }, { confirm: () => true });

  await app.refresh();

  data.accounts[0].ops.vmWake = {enabled:true};
  await app.refresh();
  const toggle = doc.getElementById("vm-wake-toggle");
  assert.equal(toggle.attributes["aria-checked"], "true");
  assert.equal(toggle.disabled, false);
  for (const on of [false,true]) {
    await toggle.listeners.click();
    assert.equal(calls.at(-1).url, `/api/accounts/${A}/control`);
    assert.equal(calls.at(-1).body.action, on ? "vm_wake_on" : "vm_wake_off");
    assert.equal(toggle.attributes["aria-checked"], String(on));
  }
  // 1. Wrong Muse password (401 NO_MATCH) must NOT log admin out
  doc.getElementById("muse-email").value = "fanevan2011@gmail.com";
  doc.getElementById("muse-password").value = "bad";
  const failed = await doc.getElementById("password-login-btn").listeners.click();
  assert.equal(failed, false);
  assert.equal(doc.getElementById("login-panel").hidden, true);
  assert.match(doc.getElementById("message").textContent, /邮箱或密码错误/);

  // 2. Valid password login -> autoBound Launch Card visible & credentials status updated
  doc.getElementById("muse-email").value = "fanevan2011@gmail.com";
  doc.getElementById("muse-password").value = "good-pass";
  const ok = await doc.getElementById("password-login-btn").listeners.click();
  assert.equal(ok, true);
  assert.equal(doc.getElementById("onboarding-launch-card").hidden, false);
  assert.match(doc.getElementById("auto-relogin-status").textContent, /fa\*\*\*11@gmail\.com/);
  assert.equal(doc.getElementById("saved-cred-bar").hidden, false);

  // 3. Toggle auto-relogin off from overview card
  await doc.getElementById("auto-relogin-toggle").listeners.click();
  assert.equal(calls.at(-1).body.action, "auto_relogin_off");
  assert.equal(doc.getElementById("auto-relogin-toggle").attributes["aria-checked"], "false");
});

test("081 login deletes Max-Age=0 cookies, handles single-account select-account, maps 2FA/password_login_available, and clears otpIntent on definite responses", async (t) => {
  const { login } = require("../src/auth.cjs");
  const sodium = require("sodium-native");
  const pk = Buffer.alloc(32);
  const sk = Buffer.alloc(32);
  sodium.crypto_box_keypair(pk, sk);
  const pkHex = pk.toString("hex");

  // 1. Max-Age=0 cookies stripped + single active account auto select-account succeeds
  const dir1 = makeDir("m81a-");
  t.after(() => fs.rmSync(dir1, { recursive: true, force: true }));
  const store1 = new Store(dir1);
  const jar1 = new Cookies(dir1);
  const seenCookieHeaders = [];
  const req1 = async (url, opts) => {
    seenCookieHeaders.push(opts.headers.Cookie || "");
    if (url.endsWith("/restart")) {
      return {
        status: 201,
        json: { csrf_token: "csrf-1", password_encryption: { public_key: pkHex, key_id: 26 } },
        cookies: [
          "hatch_native_auth_provider_sso=; Max-Age=0; Path=/",
          "hatch_native_auth_csrf=tok1; Max-Age=600; Path=/",
          "hatch_native_auth_state=st1; Max-Age=600; Path=/",
        ],
      };
    }
    if (url.endsWith("/send-otp")) {
      return { status: 201, json: { registration_state: "otp_sent", password_login_available: true }, cookies: [] };
    }
    if (url.endsWith("/confirm-password")) {
      return {
        status: 200,
        json: {
          registration_state: "account_selection_required",
          accounts: [
            { account_id: "acc-active-1", account_status: "active" },
            { account_id: "acc-old-2", account_status: "deactivated" },
          ],
        },
        cookies: [],
      };
    }
    if (url.endsWith("/select-account")) {
      assert.equal(JSON.parse(opts.body).account_id, "acc-active-1");
      return {
        status: 200,
        json: { redirect_to: "/" },
        cookies: ["hatch_sess=sess-after-select; Path=/; HttpOnly; Secure"],
      };
    }
    throw new Error("unexpected " + url);
  };
  await login({ email: "u@example.com", password: "secret" }, jar1, new LoginGuard(store1), req1);
  assert.equal(jar1.header(), "hatch_sess=sess-after-select");
  assert.equal(seenCookieHeaders[1].includes("provider_sso"), false);
  assert.equal(store1.state.login.otpIntent, false);

  // 2. two_factor_required returns TWO_FACTOR_REQUIRED and clears otpIntent (no false LOGIN_OTP_UNCERTAIN)
  const dir2 = makeDir("m81b-");
  t.after(() => fs.rmSync(dir2, { recursive: true, force: true }));
  const store2 = new Store(dir2);
  const req2 = async (url) => {
    if (url.endsWith("/restart")) {
      return { status: 201, json: { csrf_token: "c2", password_encryption: { public_key: pkHex, key_id: 26 } }, cookies: [] };
    }
    if (url.endsWith("/send-otp")) {
      return { status: 201, json: { registration_state: "otp_sent", password_login_available: true }, cookies: [] };
    }
    return { status: 200, json: { registration_state: "two_factor_required" }, cookies: [] };
  };
  await assert.rejects(
    () => login({ email: "u@example.com", password: "secret" }, new Cookies(dir2), new LoginGuard(store2), req2),
    (err) => err.code === "TWO_FACTOR_REQUIRED"
  );
  assert.equal(store2.state.login.otpIntent, false);

  // 3. password_login_available: false returns PASSWORD_LOGIN_UNAVAILABLE and clears otpIntent
  const dir3 = makeDir("m81c-");
  t.after(() => fs.rmSync(dir3, { recursive: true, force: true }));
  const store3 = new Store(dir3);
  const req3 = async (url) => {
    if (url.endsWith("/restart")) {
      return { status: 201, json: { csrf_token: "c3", password_encryption: { public_key: pkHex, key_id: 26 } }, cookies: [] };
    }
    return { status: 201, json: { registration_state: "otp_sent", password_login_available: false }, cookies: [] };
  };
  await assert.rejects(
    () => login({ email: "u@example.com", password: "secret" }, new Cookies(dir3), new LoginGuard(store3), req3),
    (err) => err.code === "PASSWORD_LOGIN_UNAVAILABLE"
  );
  assert.equal(store3.state.login.otpIntent, false);
});
