"use strict";
const { test } = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path"),
  http = require("node:http");
const { Store } = require("../src/state.cjs");
const { Onboarding, Exclusive } = require("../src/onboarding.cjs");
const { makeOnboardingCheck } = require("../src/provider.cjs");
const origin = "https://arm1.tail51f07c.ts.net:8444";
async function fixture(t, options = {}) {
  const { createAdmin } = require("../src/admin.cjs"),
    { hashPassword } = require("../src/admin-auth.cjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "admin-"));
  const store = new Store(dir);
  store.state.paused = true;
  store.save();
  let calls = [];
  const checker = makeOnboardingCheck({
    store,
    http: async (url, opts) => {
      calls.push([url, opts.method]);
      return {
        json: {
          vms: [
            { id: "vm-a", name: "示例 <script>不是 HTML</script>" },
            { id: "vm-b" },
          ],
          secret: "UPSTREAM_SECRET",
        },
        cookies: [],
      };
    },
    connectImpl: async (vm, jar) => {
      calls.push(["connect", vm.id, jar.header()]);
      return {
        list: async () => {
          calls.push(["list"]);
          return { pending: [] };
        },
        close: () => calls.push(["close"]),
        decide: () => assert.fail("forbidden"),
      };
    },
  });
  const repo = new Onboarding({
    dataDir: dir,
    store,
    config: { mode: "observe", autoLogin: false, vms: [] },
    gate: new Exclusive(),
    check: checker,
  });
  const auth = await hashPassword("synthetic-app-password");
  const server = await createAdmin({
    origin,
    host: "127.0.0.1",
    port: 0,
    auth,
    controller: repo,
    ...options,
  });
  t.after(async () => {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let cookie = "",
    csrf = "";
  async function request(
    route,
    body,
    headers = {},
    method = body === undefined ? "GET" : "POST",
  ) {
    const raw =
      body === undefined
        ? undefined
        : typeof body === "string"
          ? body
          : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: server.address().port,
          path: route,
          method,
          headers: {
            Host: new URL(origin).host,
            Origin: origin,
            ...(raw === undefined
              ? {}
              : {
                  "Content-Type": "application/json",
                  "Content-Length": Buffer.byteLength(raw),
                }),
            ...(cookie ? { Cookie: cookie } : {}),
            ...(csrf ? { "X-CSRF-Token": csrf } : {}),
            ...headers,
          },
        },
        (res) => {
          let text = "";
          res.on("data", (b) => (text += b));
          res.on("end", () => {
            let json;
            try {
              json = JSON.parse(text);
            } catch {}
            resolve({ code: res.statusCode, headers: res.headers, text, json });
          });
        },
      );
      req.on("error", reject);
      req.end(raw);
    });
  }
  async function login() {
    const r = await request("/api/login", {
      password: "synthetic-app-password",
    });
    assert.equal(r.code, 200);
    cookie = r.headers["set-cookie"][0].split(";")[0];
    const s = await request("/api/status");
    csrf = s.json.csrfToken;
    return r;
  }
  return {
    server,
    repo,
    store,
    calls,
    request,
    login,
    credentials: () => ({ cookie, csrf }),
    setCookie: (v) => (cookie = v),
  };
}
test("admin fails closed without valid auth material or exact HTTPS origin", async () => {
  const { createAdmin } = require("../src/admin.cjs");
  for (const options of [
    { origin },
    { origin: "http://localhost:8080", auth: {} },
    { origin: origin + "/", auth: {} },
  ])
    await assert.rejects(
      createAdmin({ ...options, host: "127.0.0.1", port: 0 }),
    );
});
test("loopback shell is public but no private status without correct app password", async (t) => {
  const x = await fixture(t);
  assert.equal((await x.request("/")).code, 200);
  assert.equal((await x.request("/api/status")).code, 401);
  assert.equal((await x.request("/api/login", {})).code, 401);
  assert.equal(
    (await x.request("/api/login", { password: "wrong-secret" })).code,
    401,
  );
  const r = await x.login();
  assert.match(r.headers["set-cookie"][0], /Secure; HttpOnly; SameSite=Strict/);
  assert.match(
    (await x.request("/")).headers["content-security-policy"],
    /frame-ancestors 'none'/,
  );
  assert.equal(
    (await x.request("/api/status")).json.credentialConfigured,
    false,
  );
  assert.equal(x.calls.length, 0);
});
test("Host Origin CSRF content-type and query boundaries reject before mutation", async (t) => {
  const x = await fixture(t);
  for (const o of ["", "https://evil.example", origin + "/"])
    assert.equal(
      (
        await x.request(
          "/api/login",
          { password: "synthetic-app-password" },
          { Origin: o },
        )
      ).code,
      403,
    );
  assert.equal(
    (
      await x.request(
        "/api/login",
        { password: "synthetic-app-password" },
        { Host: "evil.example", "X-Forwarded-Host": new URL(origin).host },
      )
    ).code,
    403,
  );
  await x.login();
  for (const route of [
    "/api/session",
    "/api/check",
    "/api/select-vm",
    "/api/finish",
    "/api/logout",
  ]) {
    assert.equal(
      (await x.request(route, {}, { "X-CSRF-Token": "" })).code,
      403,
    );
    assert.equal((await x.request(route, {}, { Origin: "" })).code, 403);
  }
  assert.equal(
    (
      await x.request(
        "/api/session",
        { cookie: "synthetic" },
        { "Content-Type": "text/plain" },
      )
    ).code,
    415,
  );
  const r = await x.request("/api/status?cookie=DO_NOT_REFLECT");
  assert.equal(r.code, 400);
  assert.equal(r.text.includes("DO_NOT_REFLECT"), false);
  assert.equal((await x.request("/api/session", "{")).code, 400);
  assert.equal(
    (await x.request("/api/session", { cookie: "x".repeat(70000) })).code,
    413,
  );
  assert.equal(x.repo.status().credentialConfigured, false);
});
test("HTTP -> real controller -> real read-only provider uses selected VM only, save stays offline", async (t) => {
  const x = await fixture(t);
  await x.login();
  assert.equal(
    (await x.request("/api/session", { cookie: "synthetic-cookie" })).code,
    200,
  );
  assert.equal(x.calls.length, 0);
  let s = (await x.request("/api/check", {})).json;
  assert.equal(s.candidates.length, 2);
  assert.equal(x.calls.length, 1);
  assert.equal(s.selectedVM, null);
  assert.equal(
    (
      await x.request("/api/select-vm", {
        vmId: "not-member",
        revision: s.revision,
      })
    ).code,
    409,
  );
  assert.equal(
    (await x.request("/api/select-vm", { vmId: "vm-b", revision: s.revision }))
      .code,
    200,
  );
  assert.equal((await x.request("/api/finish", {})).code, 409);
  assert.equal((await x.request("/api/check", {})).code, 200);
  assert.equal((await x.request("/api/finish", {})).code, 200);
  assert.equal(x.repo.active().vm.id, "vm-b");
  assert.equal(x.store.state.paused, true);
  s = await x.request("/api/status");
  for (const secret of [
    "synthetic-cookie",
    "UPSTREAM_SECRET",
    "synthetic-app-password",
  ])
    assert.equal(s.text.includes(secret), false);
  assert.deepEqual(
    x.calls.slice(-3).map((c) => c.slice(0, 2)),
    [["connect", "vm-b"], ["list"], ["close"]],
  );
  assert.equal(
    (await x.request("/api/session", { cookie: "bad\nSECRET" })).text.includes(
      "SECRET",
    ),
    false,
  );
});
test("logout, expiry, restart and login fixation invalidate old opaque sessions", async (t) => {
  let now = 1000;
  const x = await fixture(t, { clock: () => now, sessionTtlMs: 100 });
  await x.login();
  const first = x.credentials().cookie;
  await x.login();
  const second = x.credentials().cookie;
  assert.notEqual(first, second);
  x.setCookie(first);
  assert.equal((await x.request("/api/status")).code, 401);
  x.setCookie(second);
  assert.equal((await x.request("/api/logout", {})).code, 200);
  assert.equal((await x.request("/api/status")).code, 401);
  await x.login();
  now += 101;
  assert.equal((await x.request("/api/status")).code, 401);
  const y = await fixture(t);
  y.setCookie(x.credentials().cookie);
  assert.equal((await y.request("/api/status")).code, 401);
});
test("login failures rate-limit with TTL recovery even behind shared proxy", async (t) => {
  let now = 0;
  const x = await fixture(t, { clock: () => now });
  for (let i = 0; i < 5; i++)
    assert.equal(
      (await x.request("/api/login", { password: "wrong" })).code,
      401,
    );
  assert.equal(
    (await x.request("/api/login", { password: "synthetic-app-password" }))
      .code,
    429,
  );
  now = 60001;
  await x.login();
});
test("async scrypt concurrency and in-memory sessions are bounded", async () => {
  const { AdminAuth, hashPassword } = require("../src/admin-auth.cjs");
  const auth = new AdminAuth(await hashPassword("synthetic"), {
    maxSessions: 2,
  });
  const results = await Promise.allSettled(
    Array.from({ length: 8 }, () => auth.login("synthetic", "proxy")),
  );
  assert.ok(
    results.filter(
      (x) => x.status === "rejected" && x.reason.code === "RATE_LIMIT",
    ).length >= 6,
  );
  for (let i = 0; i < 3; i++) await auth.login("synthetic", "proxy");
  assert.equal(auth.sessions.size, 2);
});
test("incomplete HTTP body times out without reflecting or hanging", async (t) => {
  const x = await fixture(t, { bodyTimeoutMs: 40 });
  const r = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: x.server.address().port,
        path: "/api/login",
        method: "POST",
        headers: {
          Host: new URL(origin).host,
          Origin: origin,
          "Content-Type": "application/json",
          "Content-Length": "100",
        },
      },
      (res) => {
        let s = "";
        res.on("data", (b) => (s += b));
        res.on("end", () => {
          req.destroy();
          resolve({ status: res.statusCode, text: s });
        });
      },
    );
    req.on("error", reject);
    req.write('{"password":"DO_NOT_REFLECT');
  });
  assert.equal(r.status, 408);
  assert.equal(r.text.includes("DO_NOT_REFLECT"), false);
});
module.exports = { fixture };
