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

test("new accounts are isolated, paused observe; save is network-free and root CLI is cached", async (t) => {
  const d = dir(t),
    b = boundary(),
    s = await start(t, d, b.options);
  const a = await s.accounts.create("A"),
    c = await s.accounts.create("B");
  assert.match(a.id, /^[a-f0-9]{32}$/);
  assert.notEqual(a.id, c.id);
  await s.accounts.save(a.id, "synthetic-one");
  assert.equal(b.jars.length, 0);
  assert.equal(row(s, a.id).ops.status.mode, "observe");
  assert.equal(row(s, a.id).ops.status.paused, true);
  assert.equal(row(s, a.id).onboarding.activeVM, null);
  assert.equal((await request("accounts", d)).accounts.length, 2);
  assert.equal(s.accounts.snapshot().version, "0.7.0");
  assert.equal(
    JSON.stringify(s.accounts.snapshot()).includes("synthetic-one"),
    false,
  );
  await assert.rejects(startService({ dataDir: d, config: config() }), {
    code: "ALREADY_RUNNING",
  });
  await assert.rejects(s.controller.save("anything"), {
    code: "ACCOUNT_REQUIRED",
  });
  await assert.rejects(s.accounts.control("../bad", "resume"));
});

test("same approval ID sends and reads back independently with distinct Cookies; slow account never blocks sibling", async (t) => {
  const d = dir(t),
    b = boundary();
  let release;
  b.setSlow(new Promise((r) => (release = r)));
  const s = await start(t, d, b.options);
  t.after(() => release());
  const a = await s.accounts.create("A"),
    c = await s.accounts.create("B");
  await onboard(s, a.id, "synthetic-one");
  await onboard(s, c.id, "synthetic-two", "vm-b");
  for (const id of [a.id, c.id]) {
    await s.accounts.control(id, "approve");
    await s.accounts.control(id, "resume");
  }
  await until(() => b.sends.length === 1);
  assert.equal(b.sends[0].vm, "vm-b");
  release();
  await until(
    () =>
      b.sends.length === 2 &&
      row(s, a.id).ops.history.length &&
      row(s, c.id).ops.history.length,
  );
  assert.deepEqual(
    new Set(b.sends.map((x) => x.cookie)),
    new Set(["hatch_sess=synthetic-one", "hatch_sess=synthetic-two"]),
  );
  for (const id of [a.id, c.id]) {
    await s.accounts.control(id, "pause");
    assert.equal(row(s, id).ops.history[0].status, "approved");
    await s.accounts.control(id, "archive");
    assert.equal(row(s, id).ops.capacity.archived, 1);
  }
  await s.accounts.control(a.id, "observe");
  await onboard(s, a.id, "synthetic-refresh");
  assert.equal(row(s, a.id).ops.capacity.archived, 1);
  assert.equal(row(s, a.id).ops.history[0].totalAttempts, 1);
  await s.accounts.control(a.id, "approve");
  await s.accounts.control(a.id, "resume");
  await until(() =>
    b.jars.some((j) => j.cookie === "hatch_sess=synthetic-refresh"),
  );
  await s.accounts.control(a.id, "pause");
  assert.equal(b.sends.length, 2);
  await s.stop();
  const again = await start(t, d, b.options);
  await immediate();
  assert.equal(b.sends.length, 2);
  assert.equal(row(again, a.id).ops.capacity.archived, 1);
  assert.equal(row(again, c.id).ops.capacity.archived, 1);
});

test("VM ownership reserves forever including removed accounts; refresh preserves namespace and history", async (t) => {
  const d = dir(t),
    b = boundary(),
    s = await start(t, d, b.options);
  const a = await s.accounts.create("A"),
    c = await s.accounts.create("B");
  await onboard(s, a.id, "synthetic-one");
  await s.accounts.save(a.id, "synthetic-refresh");
  await s.accounts.check(a.id);
  await s.accounts.select(a.id, "vm-c", row(s, a.id).onboarding.revision);
  await s.accounts.check(a.id);
  await assert.rejects(s.accounts.finish(a.id), {
    code: "VM_BINDING_IMMUTABLE",
  });
  await s.accounts.remove(a.id);
  await s.accounts.save(c.id, "synthetic-one");
  await s.accounts.check(c.id);
  await s.accounts.select(c.id, "vm-a", row(s, c.id).onboarding.revision);
  await s.accounts.check(c.id);
  await assert.rejects(s.accounts.finish(c.id), { code: "VM_ALREADY_MANAGED" });
  await s.accounts.control(a.id, "restore");
  assert.equal(row(s, a.id).removed, false);
  assert.equal(row(s, a.id).ops.status.paused, true);
  await onboard(s, a.id, "synthetic-refresh");
  assert.equal(
    readJSON(path.join(ns(d, a.id), "onboarding.json")).active.cookie,
    "synthetic-refresh",
  );
  assert.equal(row(s, c.id).onboarding.activeVM, null);
});

test("durable global pause immediately latches during pending check and restart; resume only clears global latch", async (t) => {
  const d = dir(t),
    b = boundary();
  let release;
  let hold = false;
  b.options.onboardingCheck = async (cookie, vm) => {
    if (hold) await new Promise((r) => (release = r));
    return { candidates: [{ id: "vm-a" }], vmChecked: !!vm };
  };
  const s = await start(t, d, b.options),
    a = await s.accounts.create("A");
  await onboard(s, a.id, "synthetic-one");
  hold = true;
  const pending = s.accounts.check(a.id);
  await until(() => release);
  await s.control("pause");
  assert.equal(row(s, a.id).ops.status.paused, true);
  assert.equal(readJSON(path.join(d, "registry.json")).globalPaused, true);
  await assert.rejects(s.accounts.control(a.id, "resume"), {
    code: "GLOBAL_PAUSED",
  });
  release();
  await pending;
  await s.stop();
  let connections = 0;
  const again = await start(t, d, {
    ...b.options,
    providerOptions: {
      connectImpl: async () => {
        connections++;
        throw Error("forbidden");
      },
    },
  });
  await immediate();
  assert.equal(connections, 0);
  assert.equal(again.status().globalPaused, true);
  await again.control("resume");
  assert.equal(row(again, a.id).ops.status.paused, true);
  await again.accounts.control(a.id, "disable");
  await assert.rejects(again.accounts.control(a.id, "resume"), {
    code: "ACCOUNT_DISABLED",
  });
  await again.accounts.control(a.id, "enable");
  assert.equal(row(again, a.id).ops.status.paused, true);
});

test("account credential corruption blocks only that account; required missing ledger/archive never regenerated", async (t) => {
  const d = dir(t),
    b = boundary(),
    s = await start(t, d, b.options);
  const a = await s.accounts.create("A"),
    c = await s.accounts.create("B");
  await onboard(s, a.id, "synthetic-one");
  await onboard(s, c.id, "synthetic-two", "vm-b");
  await s.stop();
  fs.writeFileSync(path.join(ns(d, a.id), "onboarding.json"), "broken");
  const again = await start(t, d, b.options);
  assert.equal(row(again, a.id).ops.status.upstream, "blocked");
  await again.accounts.control(c.id, "approve");
  await again.accounts.control(c.id, "resume");
  await until(() => b.sends.length === 1);
  assert.equal(b.sends[0].vm, "vm-b");
  await again.stop();
  fs.unlinkSync(path.join(ns(d, c.id), "state.json"));
  const third = await start(t, d, b.options);
  assert.equal(row(third, c.id).ops.status.paused, true);
  assert.equal(fs.existsSync(path.join(ns(d, c.id), "state.json")), false);
  await assert.rejects(third.accounts.control(c.id, "resume"));
  await third.stop();
  fs.unlinkSync(path.join(ns(d, a.id), "archive.sqlite"));
  const fourth = await start(t, d, b.options);
  assert.equal(fs.existsSync(path.join(ns(d, a.id), "archive.sqlite")), false);
  assert.equal(fourth.status().storageBlocked, false);
});

test("root registry write failure latches all siblings and rejects further resume", async (t) => {
  const d = dir(t),
    b = boundary(),
    s = await start(t, d, b.options),
    a = await s.accounts.create("A"),
    c = await s.accounts.create("B");
  await onboard(s, a.id, "synthetic-one");
  await onboard(s, c.id, "synthetic-two", "vm-b");
  await s.accounts.control(a.id, "resume");
  await s.accounts.control(c.id, "resume");
  fs.renameSync(path.join(d, "registry.json"), path.join(d, "registry.saved"));
  fs.mkdirSync(path.join(d, "registry.json"));
  await assert.rejects(s.accounts.rename(a.id, "new"), {
    code: "STATE_WRITE_FAILED",
  });
  assert.equal(s.status().storageBlocked, true);
  for (const id of [a.id, c.id])
    assert.equal(row(s, id).ops.status.paused, true);
  await assert.rejects(s.control("resume"), { code: "STATE_WRITE_FAILED" });
  await assert.rejects(s.accounts.control(c.id, "resume"), {
    code: "STATE_WRITE_FAILED",
  });
  assert.equal(b.sends.length, 0);
});

test("corrupt/duplicate binding root manifests fail closed before child work; symlink selectors rejected", async (t) => {
  const d = dir(t),
    b = boundary(),
    s = await start(t, d, b.options),
    a = await s.accounts.create("A"),
    c = await s.accounts.create("B");
  await onboard(s, a.id, "synthetic-one");
  await onboard(s, c.id, "synthetic-two", "vm-b");
  await s.stop();
  const file = path.join(d, "registry.json"),
    reg = readJSON(file);
  reg.accounts[1].boundVmId = "vm-a";
  atomicJSON(file, reg);
  await assert.rejects(start(t, d, b.options), { code: "REGISTRY_INVALID" });
  assert.equal(b.jars.length, 0);
  reg.accounts[1].boundVmId = "vm-b";
  atomicJSON(file, reg);
  fs.renameSync(ns(d, c.id), ns(d, c.id) + "-saved");
  fs.symlinkSync(ns(d, c.id) + "-saved", ns(d, c.id));
  await assert.rejects(start(t, d, b.options));
  assert.equal(b.jars.length, 0);
});

test("legacy migration preserves cookie/VM, archive identity, retries, controls, session and old byte backup; downgrade cannot replay", async (t) => {
  const d = dir(t),
    st = new Store(d);
  st.state.paused = true;
  st.state.submissions["legacy-vm:done"] = {
    status: "approved",
    at: 1,
    decision: "allow_always",
    totalAttempts: 3,
    totalCycles: 1,
  };
  st.state.submissions["legacy-vm:retry"] = {
    status: "uncertain",
    at: 2,
    totalAttempts: 4,
    totalCycles: 2,
    attempts: [{ at: 2, stage: "always", decision: "allow_always" }],
  };
  st.save();
  const arc = new Archive({ dataDir: d, store: st });
  arc.compact({ force: true });
  arc.close();
  atomicJSON(path.join(d, "cookies.json"), [
    { name: "hatch_sess", value: "synthetic-legacy" },
  ]);
  atomicJSON(path.join(d, "controls.json"), {
    version: 1,
    mode: "approve",
    policy: "retry_always",
  });
  const sessionState = {
    lastTokenMint: 123,
    lastCookieRotation: 122,
    lastTouch: 121,
    nextTouchAt: null,
    lastTouchError: null,
    touchFailures: 0,
  };
  const notificationState = {
    version: 1,
    sequence: 4,
    active: {},
    candidates: {},
    cooldowns: {},
    outbox: [],
    lastSentAt: 120,
    lastError: null,
    lastReceipt: { messageId: 4, chatId: "12345" },
  };
  atomicJSON(path.join(d, "session-state.json"), sessionState);
  atomicJSON(path.join(d, "notifications-state.json"), notificationState);
  let forbiddenNetwork = 0;
  const before = fs.readFileSync(path.join(d, "state.json")),
    identity = st.state.archiveId;
  const s = await start(t, d, {
    providerOptions: {
      connectImpl: async () => {
        forbiddenNetwork++;
        throw Error("no network");
      },
    },
  });
  const a = row(s, "default");
  assert.equal(a.onboarding.activeVM.id, "legacy-vm");
  assert.equal(a.ops.status.mode, "approve");
  assert.equal(a.ops.capacity.archived, 1);
  const child = readJSON(path.join(ns(d, "default"), "state.json"));
  assert.equal(child.archiveId, identity);
  assert.equal(child.submissions["legacy-vm:retry"].totalAttempts, 4);
  assert.deepEqual(
    child.submissions["legacy-vm:retry"].attempts,
    st.state.submissions["legacy-vm:retry"].attempts,
  );
  assert.deepEqual(
    readJSON(path.join(ns(d, "default"), "session-state.json")),
    sessionState,
  );
  assert.deepEqual(
    readJSON(path.join(ns(d, "default"), "notifications-state.json")),
    notificationState,
  );
  assert.equal(a.ops.history[0].totalAttempts, 3);
  assert.equal(forbiddenNetwork, 0);
  assert.deepEqual(
    fs.readFileSync(path.join(d, "legacy-backup", "state.json")),
    before,
  );
  assert.equal(
    readJSON(path.join(ns(d, "default"), "onboarding.json")).active.cookie,
    "synthetic-legacy",
  );
  await s.stop();
  await assert.rejects(startService({ dataDir: d, config: config() }), {
    code: "STATE_CORRUPT",
  });
  const again = await start(t, d);
  assert.equal(again.accounts.snapshot().accounts.length, 1);
  assert.equal(row(again, "default").ops.capacity.archived, 1);
});

test("registry binding versus child active VM mismatch blocks all before connect", async (t) => {
  const d = dir(t),
    b = boundary(),
    s = await start(t, d, b.options),
    a = await s.accounts.create("A");
  await onboard(s, a.id, "synthetic-one");
  await s.stop();
  const f = path.join(ns(d, a.id), "onboarding.json"),
    doc = readJSON(f);
  doc.active.vm.id = "vm-b";
  atomicJSON(f, doc);
  await assert.rejects(start(t, d, b.options), { code: "VM_BINDING_MISMATCH" });
  assert.equal(b.jars.length, 0);
});
