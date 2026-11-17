"use strict";
const { test } = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path"),
  http = require("node:http"),
  net = require("node:net"),
  cp = require("node:child_process");
const { Store } = require("../src/state.cjs"),
  { parseConfig } = require("../src/config.cjs"),
  { startService } = require("../src/service.cjs"),
  { hashPassword } = require("../src/admin-auth.cjs");
const origin = "https://arm1.tail51f07c.ts.net:8444";
const dirFor = (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "mi-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
function cli(dir, command) {
  return new Promise((resolve, reject) => {
    const s = net.createConnection(path.join(dir, "control.sock"));
    s.on("error", reject);
    let text = "";
    s.on("connect", () => s.write(JSON.stringify({ command }) + "\n"));
    s.on("data", (b) => (text += b));
    s.on("end", () => resolve(JSON.parse(text)));
  });
}
async function web(service) {
  assert.ok(service.admin, "optional real admin listener integrated");
  const port = service.admin.address().port;
  let cookie = "",
    csrf = "";
  async function call(route, body) {
    const res = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          path: route,
          method: body ? "POST" : "GET",
          headers: {
            Host: new URL(origin).host,
            Origin: origin,
            "Content-Type": "application/json",
            Cookie: cookie,
            "X-CSRF-Token": csrf,
          },
        },
        (r) => {
          let text = "";
          r.on("data", (b) => (text += b));
          r.on("end", () =>
            resolve({
              status: r.statusCode,
              headers: r.headers,
              data: JSON.parse(text),
            }),
          );
        },
      );
      req.on("error", reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });
    const data = res.data;
    if (res.headers["set-cookie"])
      cookie = res.headers["set-cookie"][0].split(";")[0];
    if (data.csrfToken) csrf = data.csrfToken;
    return { code: res.status, data };
  }
  assert.equal(
    (await call("/api/login", { password: "synthetic-admin" })).code,
    200,
  );
  await call("/api/status");
  return call;
}
test("daemon activates selected target only at finish, persists rotation and serialized CLI import across restart", async (t) => {
  const dir = dirFor(t),
    secrets = path.join(dir, "secrets");
  fs.mkdirSync(secrets);
  const store = new Store(dir);
  store.state.paused = true;
  store.state.submissions["vm-b:x"] = { status: "uncertain", at: 1 };
  store.save();
  const calls = [];
  const options = {
    dataDir: dir,
    secretsDir: secrets,
    config: parseConfig({}),
    admin: {
      origin,
      host: "127.0.0.1",
      port: 0,
      auth: await hashPassword("synthetic-admin"),
    },
    onboardingCheck: async (c, vm) => ({
      cookie: c,
      candidates: [{ id: "vm-a" }, { id: "vm-b" }],
      vmChecked: !!vm,
    }),
    providerOptions: {
      connectImpl: async (vm, jar) => {
        calls.push([vm.id, jar.header()]);
        jar.rotate(["hatch_sess=runtime-rotation"]);
        return {
          list: async () => ({ pending: [] }),
          detail: async () => ({}),
          close() {},
        };
      },
    },
  };
  let service = await startService(options);
  t.after(async () => service.stop());
  let call = await web(service);
  assert.equal(
    (await call("/api/session", { cookie: "synthetic-staged" })).code,
    200,
  );
  assert.equal((await cli(dir, "check")).ok, true);
  assert.equal(calls.length, 0);
  let s = (await call("/api/check", {})).data;
  await call("/api/select-vm", { vmId: "vm-b", revision: s.revision });
  await call("/api/check", {});
  await call("/api/finish", {});
  assert.equal(calls.length, 0);
  assert.equal(service.status().paused, true);
  await cli(dir, "check");
  assert.deepEqual(calls, [["vm-b", "hatch_sess=synthetic-staged"]]);
  await service.stop();
  service = await startService({ ...options, config: parseConfig({}) });
  assert.equal(calls.length, 1);
  await cli(dir, "check");
  assert.deepEqual(calls[1], ["vm-b", "hatch_sess=runtime-rotation"]);
  fs.writeFileSync(
    path.join(secrets, "cookies.json"),
    JSON.stringify([{ name: "hatch_sess", value: "cli-imported" }]),
  );
  assert.equal((await cli(dir, "import-session")).ok, true);
  await cli(dir, "check");
  assert.deepEqual(calls[2], ["vm-b", "hatch_sess=cli-imported"]);
  assert.equal(new Store(dir).state.submissions["vm-b:x"].status, "uncertain");
  assert.equal(new Store(dir).state.paused, true);
});
test("daemon shared gate excludes CLI mutation and poll during async onboarding check", async (t) => {
  const dir = dirFor(t);
  const store = new Store(dir);
  store.state.paused = true;
  store.save();
  let release, entered;
  const started = new Promise((r) => (entered = r));
  const service = await startService({
    dataDir: dir,
    secretsDir: dir,
    config: parseConfig({ intervalMs: 1000 }),
    admin: {
      origin,
      host: "127.0.0.1",
      port: 0,
      auth: await hashPassword("synthetic-admin"),
    },
    onboardingCheck: async () => {
      entered();
      await new Promise((r) => (release = r));
      return { candidates: [], vmChecked: false };
    },
  });
  t.after(() => service.stop());
  const call = await web(service);
  await call("/api/session", { cookie: "synthetic" });
  const pending = call("/api/check", {});
  await started;
  assert.equal((await cli(dir, "resume")).error, "BUSY");
  assert.equal((await cli(dir, "check")).error, "BUSY");
  assert.equal((await cli(dir, "import-session")).error, "BUSY");
  release();
  assert.equal((await pending).code, 200);
});
test("production onboarding adapter honors persisted breaker and CLI-only paused reset", async (t) => {
  const dir = dirFor(t);
  const store = new Store(dir);
  store.state.paused = true;
  store.state.login.terminal = "CAPTCHA";
  store.save();
  const transport = require("../src/transport.cjs");
  const original = transport.httpJSON;
  let calls = 0;
  transport.httpJSON = async () => {
    calls++;
    return { json: { vm_id: "vm-a", vm_name: "Synthetic" }, cookies: [] };
  };
  t.after(() => {
    transport.httpJSON = original;
  });
  const service = await startService({
    dataDir: dir,
    secretsDir: dir,
    config: parseConfig({}),
    admin: {
      origin,
      host: "127.0.0.1",
      port: 0,
      auth: await hashPassword("synthetic-admin"),
    },
  });
  t.after(() => service.stop());
  const call = await web(service);
  await call("/api/session", { cookie: "synthetic" });
  assert.equal((await call("/api/check", {})).data.connection, "error");
  assert.equal(calls, 0);
  assert.notEqual((await call("/api/reset-login-breaker", {})).code, 200);
  assert.equal((await cli(dir, "resume")).error, "LOGIN_TERMINAL");
  assert.equal(service.status().paused, true);
  assert.equal(readTerminal(), "CAPTCHA");
  assert.equal(calls, 0);
  assert.equal((await cli(dir, "reset-login-breaker")).ok, true);
  assert.equal(service.status().paused, true);
  assert.equal(readTerminal(), null);
  assert.equal((await cli(dir, "resume")).ok, true);
  assert.equal((await cli(dir, "reset-login-breaker")).error, "PAUSE_REQUIRED");
  assert.equal((await cli(dir, "pause")).ok, true);
  assert.equal((await call("/api/check", {})).data.connection, "connected");
  assert.equal(calls, 1);
  assert.equal(readTerminal(), null);
  function readTerminal() {
    return JSON.parse(fs.readFileSync(path.join(dir, "state.json"))).login
      .terminal;
  }
});
for (const storageFailure of [false, true])
  test(`onboarding terminal invalidates cached worker; storage failure=${storageFailure}`, async (t) => {
    const dir = dirFor(t);
    const store = new Store(dir);
    store.state.paused = true;
    store.save();
    fs.writeFileSync(
      path.join(dir, "cookies.json"),
      JSON.stringify([{ name: "hatch_sess", value: "synthetic-worker" }]),
    );
    const transport = require("../src/transport.cjs");
    const original = transport.httpJSON;
    let discoveries = 0,
      connections = 0,
      lists = 0,
      decisions = 0,
      closes = 0;
    transport.httpJSON = async () => {
      discoveries++;
      if (storageFailure) {
        fs.renameSync(store.file, store.file + ".backup");
        fs.mkdirSync(store.file);
      }
      throw Object.assign(new Error("synthetic"), { code: "CAPTCHA" });
    };
    t.after(() => {
      transport.httpJSON = original;
    });
    const options = {
      dataDir: dir,
      secretsDir: dir,
      config: parseConfig({ vms: [{ id: "vm-a" }], intervalMs: 1000 }),
      admin: {
        origin,
        host: "127.0.0.1",
        port: 0,
        auth: await hashPassword("synthetic-admin"),
      },
      providerOptions: {
        connectImpl: async () => {
          connections++;
          return {
            list: async () => {
              lists++;
              return { pending: [] };
            },
            decide: async () => {
              decisions++;
            },
            close: () => {
              closes++;
            },
          };
        },
      },
    };
    let service = await startService(options);
    t.after(() => service.stop());
    const call = await web(service);
    assert.equal((await cli(dir, "check")).result.upstream, "healthy");
    assert.equal(connections, 1);
    await call("/api/session", { cookie: "synthetic-draft" });
    const checked = await call("/api/check", {});
    if (storageFailure) {
      assert.notEqual(checked.code, 200);
      fs.rmdirSync(store.file);
      fs.renameSync(store.file + ".backup", store.file);
      assert.equal(service.status().reason, "STATE_WRITE_FAILED");
      assert.equal(
        (await cli(dir, "reset-login-breaker")).error,
        "STATE_WRITE_FAILED",
      );
      assert.equal((await cli(dir, "check")).error, "STATE_WRITE_FAILED");
      assert.equal((await cli(dir, "resume")).error, "STATE_WRITE_FAILED");
      assert.equal(service.status().paused, true);
      assert.equal(lists, 1);
      assert.equal(closes, 1);
      assert.equal(decisions, 0);
      return;
    }
    assert.equal(checked.data.connection, "error");
    assert.equal(new Store(dir).state.login.terminal, "CAPTCHA");
    assert.equal(
      service.status().upstream,
      "blocked",
      "admin breaker immediately blocks cached worker status",
    );
    assert.equal(service.status().reason, "LOGIN_TERMINAL");
    assert.equal(
      closes,
      1,
      "cached client closed before any later check/reset",
    );
    assert.equal((await cli(dir, "check")).result.reason, "LOGIN_TERMINAL");
    assert.equal((await cli(dir, "resume")).error, "LOGIN_TERMINAL");
    assert.equal(service.status().paused, true);
    assert.equal(new Store(dir).state.login.terminal, "CAPTCHA");
    await new Promise((r) => setTimeout(r, 1100));
    assert.equal(lists, 1, "refused resume cannot list through cached client");
    assert.equal(decisions, 0);
    assert.equal(connections, 1);
    await cli(dir, "pause");
    await service.stop();
    service = await startService(options);
    assert.equal((await cli(dir, "check")).result.reason, "LOGIN_TERMINAL");
    const restartedCall = await web(service);
    await restartedCall("/api/check", {});
    assert.equal(discoveries, 1);
    assert.equal(connections, 1);
    assert.equal((await cli(dir, "reset-login-breaker")).ok, true);
    assert.equal((await cli(dir, "check")).result.upstream, "healthy");
    assert.equal(connections, 2, "reset requires a fresh connection");
    assert.equal(lists, 2);
    assert.equal(new Store(dir).state.login.terminal, null);
    assert.equal(service.status().paused, true);
    assert.equal((await cli(dir, "resume")).ok, true);
    assert.equal((await cli(dir, "reset-login-breaker")).error, "PAUSE_REQUIRED");
    assert.equal((await cli(dir, "pause")).ok, true);
  });

test("production entry rejects missing admin hash without listener or healthy heartbeat", async (t) => {
  const dir = dirFor(t),
    cfg = path.join(dir, "config.json");
  fs.writeFileSync(cfg, "{}");
  const r = cp.spawnSync(process.execPath, ["src/main.cjs"], {
    cwd: path.join(__dirname, ".."),
    env: {
      ...process.env,
      MUSE_CONFIG: cfg,
      MUSE_DATA_DIR: dir,
      MUSE_SECRETS_DIR: dir,
      MUSE_ADMIN_ENABLED: "true",
      MUSE_ADMIN_ORIGIN: origin,
      MUSE_ADMIN_PORT: "18799",
    },
    timeout: 3000,
    encoding: "utf8",
  });
  assert.equal(r.status, 1);
  assert.equal(fs.existsSync(path.join(dir, "heartbeat.json")), false);
  assert.equal(r.stderr.includes("startup_failed"), true);
});
test("admin-enabled heartbeat asserts listener readiness and login remains disabled", async (t) => {
  const { heartbeatHealthy } = require("../src/health.cjs");
  assert.equal(
    heartbeatHealthy(
      { heartbeat: 10, adminRequired: true, adminReady: false },
      11,
    ),
    false,
  );
  const dir = dirFor(t);
  await assert.rejects(
    startService({
      dataDir: dir,
      secretsDir: dir,
      config: parseConfig({ autoLogin: true }),
      admin: {
        origin,
        host: "127.0.0.1",
        port: 0,
        auth: await hashPassword("synthetic-admin"),
      },
    }),
  );
});
