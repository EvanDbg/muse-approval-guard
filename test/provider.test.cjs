"use strict";
const { test } = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");
const { Store, Cookies } = require("../src/state.cjs");
const { makeProvider, importSession } = require("../src/provider.cjs");
const { parseConfig } = require("../src/config.cjs");
function f() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-provider-"));
  fs.mkdirSync(path.join(dir, "secrets"));
  return { dir, secretsDir: path.join(dir, "secrets"), store: new Store(dir) };
}
test("generic token 403 never causes login; check never auto logs in", async () => {
  const x = f();
  new Cookies(x.dir).rotate(["hatch_sess=synthetic"]);
  let logins = 0;
  const p = makeProvider({
    ...x,
    dataDir: x.dir,
    config: parseConfig({ autoLogin: true }),
    connectImpl: async () => {
      throw Object.assign(new Error("denied"), { code: "HTTP_403" });
    },
    loginImpl: async () => {
      logins++;
    },
  });
  await assert.rejects(p({ id: "synthetic" }, { allowLogin: true }));
  assert.equal(logins, 0);
  const y = f(),
    q = makeProvider({
      ...y,
      dataDir: y.dir,
      config: parseConfig({ autoLogin: true }),
      loginImpl: async () => {
        logins++;
      },
    });
  await assert.rejects(q({ id: "synthetic" }, { allowLogin: false }));
  assert.equal(logins, 0);
});
test("token no-match persists terminal breaker and prevents repeated token calls", async () => {
  const x = f();
  new Cookies(x.dir).rotate(["hatch_sess=synthetic"]);
  let calls = 0;
  const p = makeProvider({
    ...x,
    dataDir: x.dir,
    config: parseConfig({}),
    connectImpl: async () => {
      calls++;
      throw Object.assign(new Error("no match"), { code: "NO_MATCH" });
    },
  });
  await assert.rejects(p({ id: "synthetic" }));
  await assert.rejects(p({ id: "synthetic" }));
  assert.equal(calls, 1);
  assert.equal(new Store(x.dir).state.login.terminal, "NO_MATCH");
});
test("paused import atomically replaces cookie, preserves terminal login guard and submissions", () => {
  const x = f();
  const secret = path.join(x.secretsDir, "cookies.json");
  fs.writeFileSync(
    secret,
    JSON.stringify([{ name: "hatch_sess", value: "replacement" }]),
  );
  assert.throws(() => importSession(x.dir, x.secretsDir, x.store));
  x.store.state.paused = true;
  x.store.state.login.terminal = "CAPTCHA";
  x.store.state.submissions["synthetic:a"] = { at: 1, status: "uncertain" };
  x.store.save();
  importSession(x.dir, x.secretsDir, x.store);
  assert.equal(new Cookies(x.dir).header(), "hatch_sess=replacement");
  assert.equal(x.store.state.login.terminal, "CAPTCHA");
  assert.equal(x.store.state.submissions["synthetic:a"].status, "uncertain");
});
