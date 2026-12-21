"use strict";
const test = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs"),
  path = require("node:path"),
  os = require("node:os");
const { parseConfig } = require("../src/config.cjs");
const { startService } = require("../src/service.cjs");
const { Store, atomicJSON, readJSON } = require("../src/state.cjs");
const { Archive } = require("../src/archive.cjs");
const { request } = require("../src/cli.cjs");
const { spawn } = require("node:child_process");
const modulePath = path.join(__dirname, "../src/multi-service.cjs");
// All values and transports in this file are offline synthetic fixtures.
const immediate = () => new Promise((r) => setImmediate(r));
async function until(fn) {
  for (let i = 0; i < 2500; i++) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw Error("fixture timeout");
}
const config = (extra) =>
  parseConfig({
    mode: "approve",
    vms: [{ id: "legacy-vm" }],
    approvalStrategy: "upstream",
    upstreamRetryPending: true,
    decision: "allow_always",
    intervalMs: 1000,
    ...extra,
  });
function dir(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "m7-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}
async function start(t, d, extra = {}) {
  assert.equal(
    fs.existsSync(modulePath),
    true,
    "multi-account supervisor must exist",
  );
  const { startMultiService } = require(modulePath);
  const s = await startMultiService({
    dataDir: d,
    secretsDir: path.join(d, "secrets"),
    config: config(),
    ...extra,
  });
  t.after(() => s.stop());
  return s;
}
const row = (s, id) => s.accounts.snapshot().accounts.find((a) => a.id === id);
const ns = (d, id) => path.join(d, "accounts", id);
async function onboard(s, id, cookie, vm = "vm-a") {
  await s.accounts.save(id, cookie);
  await s.accounts.check(id);
  await s.accounts.select(id, vm, row(s, id).onboarding.revision);
  await s.accounts.check(id);
  await s.accounts.finish(id);
}
function boundary() {
  const sends = [],
    reads = [],
    jars = [];
  let slow = null;
  return {
    sends,
    reads,
    jars,
    setSlow: (p) => (slow = p),
    options: {
      onboardingCheck: async (cookie, vm) => ({
        candidates: [
          { id: cookie.includes("two") ? "vm-b" : "vm-a" },
          { id: "vm-c" },
        ],
        vmChecked: !!vm,
      }),
      providerOptions: {
        connectImpl: async (vm, jar) => {
          const cookie = jar.header();
          jars.push({ vm: vm.id, cookie });
          if (vm.id === "vm-a" && slow) await slow;
          let sent = false;
          return {
            list: async () => ({
              pending: [{ approval_id: "same-id", status: "pending" }],
            }),
            detail: async (id) => {
              reads.push({ vm: vm.id, id });
              return {
                approval: {
                  approval_id: id,
                  status: sent ? "approved" : "pending",
                  decision: sent ? "allow_always" : undefined,
                  scope: "destination_domain",
                },
              };
            },
            decide: async (id) => {
              sends.push({ vm: vm.id, id, cookie });
              sent = true;
            },
            close() {},
          };
        },
      },
    },
  };
}

test("migration backup copy publishes via atomic rename and retries an interrupted unpublished file", async (t) => {
  const d = dir(t),
    st = new Store(d);
  st.state.paused = true;
  st.save();
  const arc = new Archive({ dataDir: d, store: st });
  arc.close();
  const before = fs.readFileSync(path.join(d, "state.json")),
    original = fs.renameSync;
  fs.renameSync = function (from, to) {
    if (to === path.join(d, "legacy-backup", "state.json"))
      throw Error("synthetic interrupted backup publish");
    return original.apply(this, arguments);
  };
  try {
    await assert.rejects(start(t, d));
  } finally {
    fs.renameSync = original;
  }
  const s = await start(t, d);
  assert.equal(row(s, "default").ops.status.paused, true);
  assert.deepEqual(
    fs.readFileSync(path.join(d, "legacy-backup", "state.json")),
    before,
  );
});

test("blocked missing account can be disabled and soft-removed without reconstructing history", async (t) => {
  const d = dir(t),
    s = await start(t, d),
    a = await s.accounts.create("A");
  await s.stop();
  fs.rmSync(ns(d, a.id), { recursive: true });
  const again = await start(t, d);
  await again.accounts.control(a.id, "disable");
  await again.accounts.remove(a.id);
  assert.equal(row(again, a.id).removed, true);
  assert.equal(fs.existsSync(ns(d, a.id)), false);
  await again.accounts.control(a.id, "restore");
  assert.equal(row(again, a.id).ops.status.paused, true);
  await assert.rejects(again.accounts.control(a.id, "resume"), {
    code: "ACCOUNT_STORAGE_BLOCKED",
  });
});

test("normal shutdown preserves each account resume intent across restart without shared worker gates", async (t) => {
  const d = dir(t),
    b = boundary(),
    s = await start(t, d, b.options),
    a = await s.accounts.create("A");
  await onboard(s, a.id, "synthetic-one");
  await s.accounts.control(a.id, "resume");
  await s.stop();
  assert.equal(readJSON(path.join(ns(d, a.id), "state.json")).paused, false);
  const again = await start(t, d, b.options);
  await until(() => b.jars.length === 1);
  assert.equal(row(again, a.id).ops.status.mode, "observe");
  assert.equal(row(again, a.id).ops.status.paused, false);
  assert.equal(b.sends.length, 0);
});

test("legacy operational files without ledger cannot migrate as blank history", async (t) => {
  const d = dir(t),
    st = new Store(d),
    arc = new Archive({ dataDir: d, store: st });
  arc.close();
  fs.unlinkSync(path.join(d, "state.json"));
  let network = 0;
  await assert.rejects(
    start(t, d, {
      providerOptions: {
        connectImpl: async () => {
          network++;
          throw Error("forbidden");
        },
      },
    }),
    { code: "MIGRATION_LEDGER_MISSING" },
  );
  assert.equal(network, 0);
  assert.equal(fs.existsSync(ns(d, "default")), false);
});

test("VM wake is opt-out, durable and scoped to the active account and scheduled poll", async t => {
  const d = dir(t), calls = [], fixture = boundary();
  let upgradeStatus = 502;
  const opts = {
    ...fixture.options,
    providerOptions: { connectImpl: async () => {
      throw Object.assign(new Error(), { code: "WS_OPEN", upgradeStatus });
    } },
    museCliOptions: { bin: "/fake/muse-cli", runner: async ({args,env}) => {
      calls.push([args,env.MUSE_VM_ID]);
      return {exitCode:0, stdout:JSON.stringify({status:200})};
    } },
  };
  let s = await start(t, d, opts);
  const a = await s.accounts.create("first"), b = await s.accounts.create("second");
  const wake = id => row(s, id).ops.vmWake;
  assert.equal(wake(a.id)?.enabled, true);
  await s.accounts.control(b.id, "vm_wake_off");
  await onboard(s, a.id, "one-synthetic", "vm-a");
  await onboard(s, b.id, "two-synthetic", "vm-b");
  await s.accounts.control(a.id,"check");
  assert.deepEqual(calls, []);
  await s.stop();
  s = await start(t, d, opts);
  assert.equal(wake(b.id).enabled, false);
  await s.accounts.control(b.id,"resume");
  await s.accounts.control(a.id,"resume");
  await until(() => wake(a.id).result === "accepted" && row(s,b.id).ops.status.lastPoll);
  assert.equal(row(s,a.id).ops.status.upstream,"degraded");
  assert.equal(wake(a.id).pending,true);
  assert.equal(wake(b.id).pending,true);
  upgradeStatus = 500;
  await s.accounts.control(a.id,"check");
  assert.equal(wake(a.id).pending,false);
  assert.equal(wake(a.id).result,"accepted");
  upgradeStatus = 502;
  assert.deepEqual(calls, [[["wake"],"vm-a"]]);
  await s.stop();
  s = await start(t,d,opts);
  await until(() => row(s,a.id).ops.status.lastPoll);
  assert.equal(calls.length,1);
  await s.accounts.control(b.id,"vm_wake_on");
  await until(() => wake(b.id).result === "accepted");
  assert.deepEqual(calls, [[["wake"],"vm-a"],[["wake"],"vm-b"]]);
});

test("cookie_once errors show the latest account remark without mixing accounts or persisting it", async t => {
  const d = dir(t), secrets = path.join(d, "secrets"), messages = [];
  fs.mkdirSync(secrets, { mode: 0o700 });
  atomicJSON(path.join(secrets, "notifications.json"), {
    version: 1, enabled: true, botToken: "12345:synthetic_token_for_offline_test_only", chatId: "12345",
  });
  const s = await start(t, d, {
    ...boundary().options,
    providerOptions: { connectImpl: async () => { throw Object.assign(new Error(), { code: "HTTP_401" }); } },
    notificationOptions: { pushPolicy: "cookie_once", fetchImpl: async (_, opts) => {
      messages.push(JSON.parse(opts.body));
      return Response.json({ ok: true, result: { message_id: messages.length, chat: { id: 12345 } } });
    } },
  });
  const a = await s.accounts.create("旧备注"), b = await s.accounts.create("备用账号");
  await onboard(s, a.id, "one-synthetic", "vm-a");
  await onboard(s, b.id, "two-synthetic", "vm-b");
  await s.accounts.rename(a.id, "工作号\u2028甲\u202e");
  for (const account of [a, b]) await s.accounts.control(account.id, "check");
  await until(() => messages.filter(m => m.text.includes("ALERT AUTH_BLOCKED")).length >= 2);
  for (const [id, label, other] of [[a.id, "工作号 甲", "备用账号"], [b.id, "备用账号", "工作号"]]) {
    const sent = messages.filter(m => m.text.includes(`account_id=${id}\n`));
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /ALERT AUTH_BLOCKED/);
    assert.ok(sent[0].text.split("\n").includes(`账号备注：${label}`), sent[0].text);
    assert.ok(!sent[0].text.includes(other));
    assert.doesNotMatch(sent[0].text, /旧备注|synthetic|\u202e/);
    assert.equal(sent[0].parse_mode, undefined);
    assert.doesNotMatch(JSON.stringify(readJSON(path.join(ns(d, id), "notifications-state.json"))), /工作号|备用账号/);
  }
});

test("root notification config shared explicitly but test messages/outboxes carry only generated account IDs", async (t) => {
  const d = dir(t),
    texts = [],
    secrets = path.join(d, "secrets");
  fs.mkdirSync(secrets, { mode: 0o700 });
  atomicJSON(path.join(secrets, "notifications.json"), {
    version: 1,
    enabled: true,
    botToken: "12345:synthetic_token_for_offline_test_only",
    chatId: "12345",
  });
  const s = await start(t, d, {
    notificationOptions: {
      fetchImpl: async (url, opts) => {
        texts.push(JSON.parse(opts.body).text);
        return new Response(
          JSON.stringify({
            ok: true,
            result: { message_id: 1, chat: { id: 12345 } },
          }),
          { status: 200 },
        );
      },
    },
  });
  const a = await s.accounts.create("PRIVATE-LABEL-A"),
    b = await s.accounts.create("PRIVATE-LABEL-B");
  await s.accounts.control(a.id, "test-notification");
  await s.accounts.control(b.id, "test-notification");
  assert.equal(texts.length, 2);
  assert.ok(texts[0].includes("account_id=" + a.id));
  assert.ok(texts[1].includes("account_id=" + b.id));
  assert.equal(texts.join("").includes("PRIVATE-LABEL"), false);
  for (const id of [a.id, b.id])
    assert.equal(
      readJSON(path.join(ns(d, id), "notifications-state.json")).sequence,
      1,
    );
});

test("credential rotation remains account-local; refresh never deletes attempts", async (t) => {
  const d = dir(t),
    b = boundary();
  b.options.providerOptions.connectImpl = async (vm, jar) => {
    b.jars.push(jar.header());
    if (vm.id === "vm-a") jar.rotate(["hatch_sess=synthetic-rotated; Path=/"]);
    return { list: async () => ({ pending: [] }), close() {} };
  };
  const s = await start(t, d, b.options),
    a = await s.accounts.create("A"),
    c = await s.accounts.create("B");
  await onboard(s, a.id, "synthetic-one");
  await onboard(s, c.id, "synthetic-two", "vm-b");
  await s.accounts.control(a.id, "check");
  await s.accounts.control(c.id, "check");
  assert.equal(
    readJSON(path.join(ns(d, a.id), "onboarding.json")).active.cookie,
    "synthetic-rotated",
  );
  assert.equal(
    readJSON(path.join(ns(d, c.id), "onboarding.json")).active.cookie,
    "synthetic-two",
  );
  assert.deepEqual(b.jars, [
    "hatch_sess=synthetic-one",
    "hatch_sess=synthetic-two",
  ]);
});

test("migration interruption at registry rename recovers idempotently and never overwrites populated namespace", async (t) => {
  const d = dir(t),
    st = new Store(d);
  st.state.paused = true;
  st.save();
  const arc = new Archive({ dataDir: d, store: st });
  arc.close();
  const original = fs.renameSync;
  fs.renameSync = function (from, to) {
    if (to === path.join(d, "registry.json"))
      throw Object.assign(Error("synthetic disk failure"), { code: "EIO" });
    return original.apply(this, arguments);
  };
  try {
    await assert.rejects(start(t, d), { code: "STATE_WRITE_FAILED" });
  } finally {
    fs.renameSync = original;
  }
  assert.equal(
    fs.existsSync(path.join(ns(d, "default"), "archive.sqlite")),
    true,
  );
  const hash = readJSON(path.join(ns(d, "default"), "state.json")).archiveId;
  const s = await start(t, d);
  assert.equal(row(s, "default").ops.status.paused, true);
  assert.equal(
    readJSON(path.join(ns(d, "default"), "state.json")).archiveId,
    hash,
  );
  assert.equal(fs.existsSync(path.join(d, ".multi-migration.json")), false);
  await s.stop();
  const e = dir(t);
  new Store(e);
  fs.mkdirSync(ns(e, "default"), { recursive: true });
  fs.writeFileSync(path.join(ns(e, "default"), "untouched"), "preserved");
  await assert.rejects(start(t, e));
  assert.equal(
    fs.readFileSync(path.join(ns(e, "default"), "untouched"), "utf8"),
    "preserved",
  );
});

test("permanent binding reservation survives failed activation commit without stopping sibling", async (t) => {
  const d = dir(t),
    b = boundary(),
    s = await start(t, d, b.options),
    a = await s.accounts.create("A"),
    c = await s.accounts.create("B");
  await s.accounts.save(a.id, "synthetic-one");
  await s.accounts.check(a.id);
  await s.accounts.select(a.id, "vm-a", row(s, a.id).onboarding.revision);
  await s.accounts.check(a.id);
  const original = fs.renameSync;
  fs.renameSync = function (from, to) {
    if (to === path.join(ns(d, a.id), "onboarding.json"))
      throw Error("synthetic disk failure");
    return original.apply(this, arguments);
  };
  try {
    await assert.rejects(s.accounts.finish(a.id), {
      code: "STATE_WRITE_FAILED",
    });
  } finally {
    fs.renameSync = original;
  }
  assert.equal(
    readJSON(path.join(d, "registry.json")).accounts[0].boundVmId,
    "vm-a",
  );
  await onboard(s, c.id, "synthetic-two", "vm-b");
  assert.equal(s.status().storageBlocked, false);
  assert.equal(row(s, a.id).ops.status.paused, true);
});

test("restart global latch overrides unpaused ledgers before poll or touch; late connect shutdown never sends", async (t) => {
  const d = dir(t),
    b = boundary(),
    s = await start(t, d, b.options),
    a = await s.accounts.create("A");
  await onboard(s, a.id, "synthetic-one");
  await s.control("pause");
  await s.stop();
  const f = path.join(ns(d, a.id), "state.json"),
    st = readJSON(f);
  st.paused = false;
  atomicJSON(f, st);
  let connects = 0,
    touches = 0;
  const again = await start(t, d, {
    ...b.options,
    config: config({ sessionTouchEnabled: true }),
    providerOptions: {
      connectImpl: async () => {
        connects++;
        throw Error("forbidden");
      },
    },
    sessionOptions: { mint: async () => touches++ },
  });
  await new Promise((r) => setTimeout(r, 1100));
  assert.equal(connects, 0);
  assert.equal(touches, 0);
  assert.equal(row(again, a.id).ops.status.paused, true);
  await again.control("resume");
  let release,
    closed = 0,
    sends = 0;
  await again.stop();
  const delayed = await start(t, d, {
    ...b.options,
    providerOptions: {
      connectImpl: async () => {
        await new Promise((r) => (release = r));
        return {
          list: async () => ({
            pending: [{ approval_id: "late", status: "pending" }],
          }),
          detail: async () => ({
            approval: { approval_id: "late", status: "pending" },
          }),
          decide: async () => sends++,
          close: () => closed++,
        };
      },
    },
  });
  await delayed.accounts.control(a.id, "approve");
  await delayed.accounts.control(a.id, "resume");
  await until(() => release);
  const stopping = delayed.stop();
  release();
  await stopping;
  assert.equal(sends, 0);
  assert.equal(closed, 1);
});

test("entrypoint chooses multi by env or existing registry; CLI account option and package report 0.11.0", async (t) => {
  const d = dir(t),
    s = await start(t, d),
    a = await s.accounts.create("A");
  assert.equal(require("../package.json").version, "0.11.0");
  assert.equal(require("../package-lock.json").packages[""].version, "0.11.0");
  assert.equal((await request("status", d, a.id)).paused, true);
  await s.stop();
  const cfg = path.join(d, "config.json");
  atomicJSON(cfg, {});
  const proc = spawn(process.execPath, ["src/main.cjs"], {
    cwd: path.join(__dirname, ".."),
    env: {
      ...process.env,
      MUSE_DATA_DIR: d,
      MUSE_CONFIG: cfg,
      MUSE_SECRETS_DIR: path.join(d, "secrets"),
      MUSE_MULTI_ACCOUNT: "false",
      MUSE_ADMIN_ENABLED: "false",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "",
    err = "";
  proc.stdout.on("data", (b) => (output += b));
  proc.stderr.on("data", (b) => (err += b));
  t.after(() => proc.kill("SIGTERM"));
  await until(() => output.includes("started") || proc.exitCode !== null);
  assert.ok(output.includes("0.11.0"), err);
  assert.equal((await request("status", d)).multiAccount, true);
  const cli = spawn(
    process.execPath,
    ["src/cli.cjs", "status", "--account", a.id],
    {
      cwd: path.join(__dirname, ".."),
      env: { ...process.env, MUSE_DATA_DIR: d },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let result = "";
  cli.stdout.on("data", (b) => (result += b));
  const exit = await new Promise((r) => cli.on("close", r));
  assert.equal(exit, 0);
  assert.equal(JSON.parse(result).paused, true);
  proc.kill("SIGTERM");
  await new Promise((r) => proc.once("close", r));
});
