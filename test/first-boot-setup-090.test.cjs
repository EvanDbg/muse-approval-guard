"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { loadOrBootstrapConfig } = require("../src/main.cjs");
const { adminEnvironment } = require("../src/admin.cjs");
const { startMultiService } = require("../src/multi-service.cjs");
const { createApp } = require("../public/app.js");

function makeDir(prefix = "m9-") {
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

test("090 single-volume auto-config and adminEnvironment default to flexible origins + web setup", (t) => {
  const dir = makeDir("m9c-");
  const emptySecrets = makeDir("m9s-");
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(emptySecrets, { recursive: true, force: true });
  });

  const cfg = loadOrBootstrapConfig(dir, {});
  assert.equal(cfg.mode, "observe");
  assert.equal(cfg.sessionTouchEnabled, true);
  assert.equal(cfg.sessionTouchIntervalMs, 300000);
  const cfgFile = path.join(dir, "config.json");
  assert.equal(fs.existsSync(cfgFile), true);
  assert.equal(fs.statSync(cfgFile).mode & 0o777, 0o600);

  const envAdmin = adminEnvironment({
    MUSE_ADMIN_ENABLED: "true",
    MUSE_DATA_DIR: dir,
    MUSE_SECRETS_DIR: emptySecrets,
    MUSE_ADMIN_HOST: "127.0.0.1",
    MUSE_ADMIN_PORT: "8789",
  });
  assert.equal(envAdmin.flexibleOrigins, true);
  assert.equal(envAdmin.allowSetup, true);
  assert.equal(envAdmin.auth, null);
  assert.equal(envAdmin.authFile, path.join(dir, "admin-auth.json"));
  assert.equal(envAdmin.sessionsFile, path.join(dir, "admin-sessions.json"));
});

test("090 web first-boot setup enforces >=8 chars, locks permanently, works on HTTP LAN & HTTPS proxy, and persists across restart", async (t) => {
  const dataDir = makeDir("m9d-");
  const secretsDir = makeDir("m9e-");
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(secretsDir, { recursive: true, force: true });
  });

  const config = loadOrBootstrapConfig(dataDir, {});
  const env = {
    MUSE_ADMIN_ENABLED: "true",
    MUSE_DATA_DIR: dataDir,
    MUSE_SECRETS_DIR: secretsDir,
    MUSE_ADMIN_HOST: "127.0.0.1",
    MUSE_ADMIN_PORT: "8789",
  };
  const adminOpts = { ...adminEnvironment(env), port: 0 };

  let svc = await startMultiService({
    dataDir,
    secretsDir,
    config,
    admin: adminOpts,
    onboardingCheck: async () => ({ candidates: [], vmChecked: false }),
    clientFactory: async () => ({ list: async () => ({ pending: [] }), close: () => {} }),
  });
  t.after(async () => { await svc?.stop(); });

  const port = svc.admin.address().port;
  const localHost = `127.0.0.1:${port}`;
  const localOrigin = `http://${localHost}`;

  // 1. Before setup: /api/setup/status reports setupRequired: true; /api/status returns 401 setupRequired: true
  const st0 = await reqJson(port, "GET", "/api/setup/status", { Host: localHost });
  assert.equal(st0.status, 200);
  assert.deepEqual(st0.body, { setupRequired: true, minPasswordLength: 8 });

  const apiSt0 = await reqJson(port, "GET", "/api/status", { Host: localHost });
  assert.equal(apiSt0.status, 401);
  assert.equal(apiSt0.body.setupRequired, true);

  // 2. Reject cross-origin, too-short (<8 chars), and mismatched password
  const badOrigin = await reqJson(port, "POST", "/api/setup", { Host: localHost, Origin: "http://evil.example" }, { password: "pass1234", confirmPassword: "pass1234" });
  assert.equal(badOrigin.status, 403);

  const tooShort = await reqJson(port, "POST", "/api/setup", { Host: localHost, Origin: localOrigin }, { password: "short77", confirmPassword: "short77" });
  assert.equal(tooShort.status, 400);
  assert.equal(tooShort.body.error, "SETUP_PASSWORD_INVALID");

  const mismatch = await reqJson(port, "POST", "/api/setup", { Host: localHost, Origin: localOrigin }, { password: "pass1234", confirmPassword: "pass1235" });
  assert.equal(mismatch.status, 400);
  assert.equal(mismatch.body.error, "PASSWORD_CONFIRM_MISMATCH");

  // 3. Valid 8-char password initializes & signs in immediately (plain HTTP cookie has no Secure flag)
  const okSetup = await reqJson(port, "POST", "/api/setup", { Host: localHost, Origin: localOrigin }, { password: "pass1234", confirmPassword: "pass1234" });
  assert.equal(okSetup.status, 200);
  assert.equal(okSetup.body.ok, true);
  const setCookie = okSetup.headers["set-cookie"][0];
  assert.match(setCookie, /^muse_admin=[a-f0-9]{64}; Path=\/; HttpOnly; SameSite=Strict;/);
  assert.equal(setCookie.includes("Secure"), false);

  const authFile = path.join(dataDir, "admin-auth.json");
  assert.equal(fs.existsSync(authFile), true);
  assert.equal(fs.statSync(authFile).mode & 0o777, 0o600);

  // 4. Authenticated right away with the returned session cookie
  const cookieHeader = setCookie.split(";")[0];
  const apiSt1 = await reqJson(port, "GET", "/api/status", { Host: localHost, Cookie: cookieHeader });
  assert.equal(apiSt1.status, 200);
  assert.equal(apiSt1.body.multiAccount, true);
  assert.equal(typeof apiSt1.body.csrfToken, "string");

  // 5. Second setup attempt is permanently rejected (409 SETUP_ALREADY_COMPLETED)
  const dupSetup = await reqJson(port, "POST", "/api/setup", { Host: localHost, Origin: localOrigin }, { password: "another88", confirmPassword: "another88" });
  assert.equal(dupSetup.status, 409);
  assert.equal(dupSetup.body.error, "SETUP_ALREADY_COMPLETED");

  // 6. Works from LAN IP over plain HTTP and HTTPS reverse proxy (Secure flag set on HTTPS)
  const lanLogin = await reqJson(port, "POST", "/api/login", { Host: "192.168.1.50:8789", Origin: "http://192.168.1.50:8789" }, { password: "pass1234" });
  assert.equal(lanLogin.status, 200);
  assert.equal(lanLogin.headers["set-cookie"][0].includes("Secure"), false);

  const httpsLogin = await reqJson(port, "POST", "/api/login", { Host: "muse.example.com", Origin: "https://muse.example.com" }, { password: "pass1234" });
  assert.equal(httpsLogin.status, 200);
  assert.equal(httpsLogin.headers["set-cookie"][0].includes("Secure;"), true);

  // 7. Restart on the same dataDir: setupRequired is false and persisted session survives!
  await svc.stop();
  svc = null;

  const adminOpts2 = { ...adminEnvironment(env), port: 0 };
  assert.equal(adminOpts2.allowSetup, undefined);
  svc = await startMultiService({
    dataDir,
    secretsDir,
    config: loadOrBootstrapConfig(dataDir, {}),
    admin: adminOpts2,
    onboardingCheck: async () => ({ candidates: [], vmChecked: false }),
    clientFactory: async () => ({ list: async () => ({ pending: [] }), close: () => {} }),
  });
  const port2 = svc.admin.address().port;
  const stAfterRestart = await reqJson(port2, "GET", "/api/setup/status", { Host: localHost });
  assert.equal(stAfterRestart.status, 200);
  assert.equal(stAfterRestart.body.setupRequired, false);

  const resumedStatus = await reqJson(port2, "GET", "/api/status", { Host: localHost, Cookie: cookieHeader });
  assert.equal(resumedStatus.status, 200);
  assert.equal(resumedStatus.body.multiAccount, true);
});

test("090 UI shows #setup-panel on setupRequired, validates >=8 chars, wipes inputs, and enters workspace", async () => {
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

  let initialized = false;
  const okResp = (value, status = 200) => ({ ok: status < 400, status, json: async () => value });
  const app = createApp(doc, async (url, options) => {
    if (url === "/api/status") {
      if (!initialized) return okResp({ error: "SETUP_REQUIRED", setupRequired: true, minPasswordLength: 8 }, 401);
      return okResp({ multiAccount: true, csrfToken: "csrf-090", passwordChangeAvailable: true });
    }
    if (url === "/api/setup") {
      // Inputs must be wiped before request resolves
      assert.equal(doc.getElementById("setup-password").value, "");
      assert.equal(doc.getElementById("setup-confirm-password").value, "");
      const body = JSON.parse(options.body);
      assert.equal(body.password, "MyPass88");
      initialized = true;
      return okResp({ ok: true });
    }
    if (url === "/api/accounts") {
      return okResp({ version: "0.7.0", multiAccount: true, globalPaused: false, notificationsPushEnabled: true, storageBlocked: false, accounts: [] });
    }
    return okResp({});
  });

  await app.refresh();
  assert.equal(doc.getElementById("setup-panel").hidden, false);
  assert.equal(doc.getElementById("login-panel").hidden, true);
  assert.equal(doc.getElementById("workspace").hidden, true);

  // Short password rejected client-side
  doc.getElementById("setup-password").value = "1234567";
  doc.getElementById("setup-confirm-password").value = "1234567";
  const bad = await doc.getElementById("setup-form").listeners.submit({ preventDefault() {} });
  assert.equal(bad, false);
  assert.match(doc.getElementById("setup-message").textContent, /至少 8 个字符/);

  // Valid 8-char password initializes and lands in workspace
  doc.getElementById("setup-password").value = "MyPass88";
  doc.getElementById("setup-confirm-password").value = "MyPass88";
  const ok = await doc.getElementById("setup-form").listeners.submit({ preventDefault() {} });
  assert.equal(ok, true);
  assert.equal(doc.getElementById("setup-panel").hidden, true);
  assert.equal(doc.getElementById("login-panel").hidden, true);
  assert.equal(doc.getElementById("workspace").hidden, false);
});
