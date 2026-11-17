"use strict";
const { test } = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");
const { Store } = require("../src/state.cjs");
const api = () => require("../src/onboarding.cjs");
function setup(t, check) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "onboard-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  store.state.paused = true;
  store.save();
  const config = { mode: "observe", autoLogin: false, vms: [] };
  const { Onboarding, Exclusive } = api();
  const repo = new Onboarding({
    dataDir: dir,
    store,
    config,
    gate: new Exclusive(),
    check:
      check ||
      (async () => ({
        candidates: [{ id: "vm-a", name: "测试 VM" }, { id: "vm-b" }],
        vmChecked: false,
      })),
  });
  return { dir, store, config, repo };
}
test("cookie normalization accepts raw or exact-domain JSON; rejects conflicts and injection", () => {
  const { normalizeCookie } = api();
  assert.equal(normalizeCookie("synthetic_A-12"), "synthetic_A-12");
  assert.equal(
    normalizeCookie(
      JSON.stringify([
        { domain: ".muse.ai", name: "hatch_sess", value: "synthetic" },
        { domain: "muse.ai", name: "hatch_sess", value: "synthetic" },
      ]),
    ),
    "synthetic",
  );
  for (const value of [
    "",
    "a\nb",
    "a b",
    "a;b",
    '"x"',
    "雪",
    "hatch_sess=x; foo=y",
    JSON.stringify([
      { domain: "evil.muse.ai", name: "hatch_sess", value: "x" },
    ]),
    JSON.stringify([
      { domain: ".muse.ai", name: "hatch_sess", value: "a" },
      { domain: "muse.ai", name: "hatch_sess", value: "b" },
    ]),
  ])
    assert.throws(() => normalizeCookie(value));
});
test("save is offline, staged and sanitized, resets selection; finish needs selected checked VM", async (t) => {
  let calls = 0;
  const x = setup(t, async (cookie, vm) => {
    calls++;
    assert.match(cookie, /synthetic/);
    return { candidates: [{ id: "vm-a" }], vmChecked: !!vm };
  });
  await x.repo.save("synthetic-one");
  assert.equal(calls, 0);
  assert.equal(x.repo.active(), null);
  assert.equal(x.repo.status().credentialConfigured, true);
  assert.equal(x.repo.status().connection, "untested");
  await assert.rejects(x.repo.finish());
  await x.repo.check();
  assert.equal(x.repo.status().selectedVM, null);
  await assert.rejects(x.repo.select("vm-other", x.repo.status().revision));
  await x.repo.select("vm-a", x.repo.status().revision);
  await assert.rejects(x.repo.finish());
  await x.repo.check();
  await x.repo.finish();
  assert.equal(x.repo.active().vm.id, "vm-a");
  assert.equal(x.store.state.paused, true);
  assert.equal(x.config.mode, "observe");
  await x.repo.save("synthetic-two");
  assert.equal(calls, 2);
  assert.equal(x.repo.status().selectedVM, null);
  assert.equal(x.repo.active().cookie, "synthetic-one");
  assert.equal(JSON.stringify(x.repo.status()).includes("synthetic"), false);
});
test("mutations require observe AND paused; no credential activation on failure", async (t) => {
  const x = setup(t);
  x.store.state.paused = false;
  await assert.rejects(x.repo.save("synthetic"));
  x.store.state.paused = true;
  x.config.mode = "approve";
  await assert.rejects(x.repo.save("synthetic"));
  await assert.rejects(x.repo.select("vm-a", 0));
  await assert.rejects(x.repo.finish());
  assert.equal(x.repo.active(), null);
});
test("gate excludes async checks, stale selection cannot commit after replacement", async (t) => {
  let release, entered;
  const begun = new Promise((r) => (entered = r));
  const x = setup(t, async () => {
    entered();
    await new Promise((r) => (release = r));
    return { candidates: [{ id: "vm-a" }], vmChecked: false };
  });
  await x.repo.save("synthetic-one");
  const p = x.repo.check();
  await begun;
  await assert.rejects(x.repo.save("synthetic-two"), { code: "BUSY" });
  release();
  await p;
  const revision = x.repo.status().revision;
  await x.repo.save("synthetic-two");
  await assert.rejects(x.repo.select("vm-a", revision), {
    code: "STALE_REVISION",
  });
  assert.deepEqual(x.repo.status().candidates, []);
});
test("atomic active target and rotation survive restart without touching ledger or legacy jar", async (t) => {
  const x = setup(t, async (c, vm) => ({
    candidates: [{ id: "vm-a" }],
    vmChecked: !!vm,
    cookie: c,
  }));
  x.store.state.login.terminal = "CAPTCHA";
  x.store.state.submissions["vm-a:x"] = { status: "uncertain", at: 1 };
  x.store.save();
  fs.writeFileSync(path.join(x.dir, "cookies.json"), "[]");
  await x.repo.save("synthetic");
  await x.repo.check();
  await x.repo.select("vm-a", x.repo.status().revision);
  await x.repo.check();
  await x.repo.finish();
  x.repo.activeCookies().rotate(["hatch_sess=rotated-synthetic; Path=/"]);
  const { Onboarding, Exclusive } = api();
  const restart = new Onboarding({
    dataDir: x.dir,
    store: x.store,
    config: x.config,
    gate: new Exclusive(),
  });
  assert.equal(
    restart.activeCookies().header(),
    "hatch_sess=rotated-synthetic",
  );
  assert.equal(restart.active().vm.id, "vm-a");
  assert.equal(fs.readFileSync(path.join(x.dir, "cookies.json"), "utf8"), "[]");
  assert.equal(new Store(x.dir).state.login.terminal, "CAPTCHA");
  assert.equal(
    new Store(x.dir).state.submissions["vm-a:x"].status,
    "uncertain",
  );
  assert.equal(
    fs.statSync(path.join(x.dir, "onboarding.json")).mode & 0o777,
    0o600,
  );
});
test("failed upstream checks clear stale candidates without exception or body reflection", async (t) => {
  const x = setup(t, async () => {
    throw Object.assign(new Error("SECRET_COOKIE_UPSTREAM"), {
      code: "HTTP_401",
    });
  });
  await x.repo.save("synthetic");
  await x.repo.check();
  assert.equal(x.repo.status().connection, "invalid");
  assert.deepEqual(x.repo.status().candidates, []);
  assert.equal(JSON.stringify(x.repo.status()).includes("SECRET"), false);
});
test("active rotation is the restart draft, not a stale pre-rotation cookie", async (t) => {
  const x = setup(t, async (c, vm) => ({
    candidates: [{ id: "vm-a" }],
    vmChecked: !!vm,
    cookie: c,
  }));
  await x.repo.save("old-synthetic");
  await x.repo.check();
  await x.repo.select("vm-a", x.repo.status().revision);
  await x.repo.check();
  await x.repo.finish();
  x.repo.activeCookies().rotate(["hatch_sess=new-synthetic"]);
  const { Onboarding, Exclusive } = api();
  let checked;
  const r = new Onboarding({
    dataDir: x.dir,
    store: x.store,
    config: x.config,
    gate: new Exclusive(),
    check: async (c) => {
      checked = c;
      return { candidates: [], vmChecked: false };
    },
  });
  await r.check();
  assert.equal(checked, "new-synthetic");
});
test("persistence failure latches onboarding closed even after filesystem recovers", async (t) => {
  const x = setup(t);
  fs.chmodSync(x.dir, 0o500);
  try {
    await assert.rejects(x.repo.save("synthetic"), {
      code: "STATE_WRITE_FAILED",
    });
  } finally {
    fs.chmodSync(x.dir, 0o700);
  }
  await assert.rejects(x.repo.save("synthetic"), {
    code: "STATE_WRITE_FAILED",
  });
});
test("CLI import invalidates an unfinished draft even before first activation", async (t) => {
  const x = setup(t);
  await x.repo.save("old-synthetic");
  await x.repo.check();
  const revision = x.repo.status().revision;
  x.repo.importActive("imported-synthetic");
  await assert.rejects(x.repo.select("vm-a", revision), {
    code: "STALE_REVISION",
  });
  assert.deepEqual(x.repo.status().candidates, []);
});
test("selected check persists a rotated session even when the later connection fails", async (t) => {
  const { makeOnboardingCheck } = require("../src/provider.cjs");
  let seen;
  const x = setup(t);
  const checker = makeOnboardingCheck({
    store: x.store,
    http: async (url, opts) => {
      seen = opts.headers.Cookie;
      return { json: { vms: [{ id: "vm-a" }] }, cookies: [] };
    },
    connectImpl: async (vm, jar) => {
      jar.rotate(["hatch_sess=rotated-after-failure"]);
      throw new Error("PRIVATE_UPSTREAM");
    },
  });
  x.repo.checkImpl = checker;
  await x.repo.save("old-synthetic");
  await x.repo.check();
  await x.repo.select("vm-a", x.repo.status().revision);
  await x.repo.check();
  assert.equal(x.repo.status().connection, "error");
  await x.repo.check();
  assert.equal(seen, "hatch_sess=rotated-after-failure");
  assert.equal(JSON.stringify(x.repo.status()).includes("PRIVATE"), false);
});
test("server cookie deletion invalidates status and never falls back to an old jar", async (t) => {
  const x = setup(t, async (c, vm) => ({
    candidates: [{ id: "vm-a" }],
    vmChecked: !!vm,
  }));
  await x.repo.save("old-synthetic");
  await x.repo.check();
  await x.repo.select("vm-a", x.repo.status().revision);
  await x.repo.check();
  await x.repo.finish();
  x.repo.activeCookies().rotate(["hatch_sess=; Max-Age=0"]);
  assert.equal(x.repo.status().connection, "invalid");
  assert.equal(x.repo.status().credentialConfigured, false);
  assert.throws(() => x.repo.activeCookies().header(), { code: "NO_SESSION" });
});
test("read-only provider discovers before selected token connection; never chooses first or calls decide", async (t) => {
  const { makeOnboardingCheck } = require("../src/provider.cjs");
  assert.equal(typeof makeOnboardingCheck, "function");
  const calls = [];
  const check = makeOnboardingCheck({
    store: setup(t).store,
    timeoutMs: 100,
    http: async (url, options) => {
      calls.push([url, options.method]);
      assert.equal(options.headers.Cookie, "hatch_sess=synthetic");
      return {
        json: {
          vms: [
            { id: "vm-a", name: "A", private: "never return" },
            { id: "vm-b" },
          ],
        },
        cookies: [],
      };
    },
    connectImpl: async (vm, cookies) => {
      calls.push(["connect", vm.id]);
      cookies.rotate(["hatch_sess=rotated"]);
      return {
        list: async () => {
          calls.push(["list"]);
          return { pending: [] };
        },
        close: () => calls.push(["close"]),
        decide: () => assert.fail("decision forbidden"),
      };
    },
  });
  assert.equal((await check("synthetic", null)).vmChecked, false);
  assert.equal(calls.length, 1);
  const r = await check("synthetic", { id: "vm-b" });
  assert.equal(r.vmChecked, true);
  assert.equal(r.cookie, "rotated");
  assert.deepEqual(r.candidates, [{ id: "vm-a", name: "A" }, { id: "vm-b" }]);
  assert.deepEqual(calls.slice(-3), [["connect", "vm-b"], ["list"], ["close"]]);
  await assert.rejects(check("synthetic", { id: "not-member" }));
});
