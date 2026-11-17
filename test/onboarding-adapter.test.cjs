"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");
const { Store, fault, readJSON } = require("../src/state.cjs");
const { LoginGuard } = require("../src/auth.cjs");
const { Onboarding } = require("../src/onboarding.cjs");
const { makeOnboardingCheck } = require("../src/provider.cjs");
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adapter-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  store.state.paused = true;
  store.save();
  return { dir, store };
}
function controller(dir, store, check, onStorageFault = () => {}) {
  return new Onboarding({
    dataDir: dir,
    store,
    check,
    onStorageFault,
    config: { mode: "observe", autoLogin: false, vms: [] },
  });
}
const schemas = [
  [
    "vm_id array",
    {
      vms: [
        { vm_id: "vm-a", name: "A", is_preferred: true },
        { vm_id: "vm-b", vm_name: "B" },
      ],
    },
    [
      { id: "vm-a", name: "A" },
      { id: "vm-b", name: "B" },
    ],
  ],
  [
    "vm_id singleton",
    { vm_id: "vm-b", vm_name: "B" },
    [{ id: "vm-b", name: "B" }],
  ],
  [
    "empty-array singleton fallback",
    { vms: [], vm_id: "vm-b", vm_name: "B" },
    [{ id: "vm-b", name: "B" }],
  ],
  [
    "historical assigned",
    { status: "assigned", vm_id: "vm-b", vm_state: "running" },
    [{ id: "vm-b" }],
  ],
  [
    "internal compatibility",
    { vms: [{ id: "vm-b", name: "B" }] },
    [{ id: "vm-b", name: "B" }],
  ],
  [
    "observed simultaneous list and singleton metadata (synthetic values)",
    {
      vms: [{ id: "vm-b", vm_id: "vm-b", name: "B", vm_state: "running" }],
      vm_id: "vm-b",
      vm_name: "B",
      status: "assigned",
      vm_state: "running",
    },
    [{ id: "vm-b", name: "B" }],
  ],
  [
    "multiple VMs retain explicit selection independent of top/preferred VM",
    {
      vms: [
        { id: "vm-a", vm_id: "vm-a", name: "A", is_preferred: true },
        { vm_id: "vm-b", name: "B" },
      ],
      vm_id: "vm-a",
      vm_name: "A",
    },
    [{ id: "vm-a", name: "A" }, { id: "vm-b", name: "B" }],
  ],
  [
    "simultaneous matching top aliases",
    {
      vms: [{ vm_id: "vm-b", vm_name: "B" }],
      id: "vm-b", vm_id: "vm-b", name: "B", vm_name: "B",
    },
    [{ id: "vm-b", name: "B" }],
  ],
  [
    "simultaneous top identity without optional name",
    { vms: [{ vm_id: "vm-b", name: "B" }], vm_id: "vm-b" },
    [{ id: "vm-b", name: "B" }],
  ],
  [
    "simultaneous named metadata does not enrich unnamed list entries",
    { vms: [{ vm_id: "vm-b" }], vm_id: "vm-b", vm_name: "B" },
    [{ id: "vm-b" }],
  ],
  [
    "matching aliases",
    { vms: [{ id: "vm-b", vm_id: "vm-b", name: "B", vm_name: "B" }] },
    [{ id: "vm-b", name: "B" }],
  ],
];
for (const [label, json, expected] of schemas)
  test(`real adapter onboarding flow: ${label}`, async (t) => {
    const { dir, store } = fixture(t);
    const calls = [];
    const check = makeOnboardingCheck({
      store,
      http: async () => ({ json, cookies: [] }),
      connectImpl: async (vm) => {
        calls.push(vm);
        return {
          list: async () => ({ pending: [] }),
          close() {},
          decide() {
            assert.fail("no decide");
          },
        };
      },
    });
    assert.deepEqual((await check("synthetic", null)).candidates, expected);
    const repo = controller(dir, store, check);
    await repo.save("synthetic");
    await repo.check();
    assert.deepEqual(repo.status().candidates, expected);
    assert.equal(repo.status().selectedVM, null);
    assert.equal(repo.status().vmChecked, false);
    assert.equal(repo.active(), null);
    assert.equal(calls.length, 0);
    await assert.rejects(repo.finish(), { code: "CHECK_SELECTED_VM_REQUIRED" });
    await repo.select("vm-b", repo.status().revision);
    assert.equal(calls.length, 0);
    await assert.rejects(repo.finish(), { code: "CHECK_SELECTED_VM_REQUIRED" });
    await repo.check();
    await repo.finish();
    assert.deepEqual(repo.active().vm, expected.at(-1));
    assert.deepEqual(calls, [expected.at(-1)]);
    assert.equal(store.state.paused, true);
  });
test("real adapter rejects conflicting aliases and malformed IDs without repairing", async (t) => {
  const { store } = fixture(t);
  const invalid = [
    { vms: [{ id: "vm-a", vm_id: "vm-b" }] },
    { vms: [{ id: "vm-a", name: "A", vm_name: "B" }] },
    { vm_id: "vm-a", id: "vm-b" },
    { vm_id: "vm-a", name: "A", vm_name: "B" },
    { vms: [{ vm_id: "vm-a" }], vm_id: "vm-b" },
    { vms: [{ vm_id: "vm-a" }, { id: "vm-a" }] },
    { vms: null, vm_id: "vm-a" },
    {},
    { status: "assigned" },
    ...[
      " VM-a ",
      "VM-a",
      "vm.a",
      "vm-a/",
      "vm-a\n",
      "",
      123,
      null,
      "a".repeat(64),
    ].map((vm_id) => ({ vms: [{ id: "vm-a", vm_id }] })),
    ...[" vm-a", "VM-a", "vm-a\n", "vm.a", "", 123, null].map((vm_id) => ({
      vm_id,
    })),
    { vms: [{ vm_id: "vm-a", vm_name: "bad\nname" }] },
  ];
  for (const json of invalid) {
    const check = makeOnboardingCheck({
      store,
      http: async () => ({ json }),
      connectImpl: async () => assert.fail("invalid discovery connected"),
    });
    await assert.rejects(
      check("synthetic", null),
      { code: "CHECK_ERROR" },
      JSON.stringify(json),
    );
  }
});
const simultaneousConflicts = [
  ["unmatched top ID", { vm_id: "vm-c", vm_name: "A" }],
  ["conflicting top ID aliases", { id: "vm-b", vm_id: "vm-a" }],
  ["conflicting top name aliases", { vm_id: "vm-a", name: "A", vm_name: "B" }],
  ["top name differs from matching list entry", { vm_id: "vm-a", vm_name: "B" }],
  ["top name alias differs from matching list entry", { vm_id: "vm-a", name: "B" }],
  ["name-only metadata is ambiguous", { vm_name: "A" }],
  ["id-only top metadata lacks source-backed vm_id", { id: "vm-a" }],
  ["malformed top name", { vm_id: "vm-a", vm_name: "bad\nname" }],
  ["null top name", { vm_id: "vm-a", vm_name: null }],
  ...[" vm-a", "vm-a ", "VM-a", "vm.a", "vm-a/", "vm-a\n", "", 123, null, "a".repeat(64)]
    .map((vm_id, i) => [`malformed top ID ${i}`, { vm_id }]),
];
for (const [label, metadata] of simultaneousConflicts)
  test(`simultaneous metadata fail-closed: ${label}`, async (t) => {
    const { dir, store } = fixture(t);
    const vms = [{ id: "vm-a", vm_id: "vm-a", name: "A" }, { vm_id: "vm-b", name: "B" }];
    let json = { vms };
    let connects = 0;
    const check = makeOnboardingCheck({
      store,
      http: async () => ({ json, cookies: [] }),
      connectImpl: async () => {
        connects++;
        return { list: async () => ({ pending: [] }), close() {} };
      },
    });
    const repo = controller(dir, store, check);
    await repo.save("synthetic");
    await repo.check();
    await repo.select("vm-b", repo.status().revision);
    await repo.check();
    assert.equal(repo.status().vmChecked, true);
    assert.equal(connects, 1);
    json = { vms, ...metadata };
    await assert.rejects(check("synthetic", null), { code: "CHECK_ERROR" });
    await repo.check();
    assert.equal(repo.status().connection, "error");
    assert.deepEqual(repo.status().candidates, []);
    assert.equal(repo.status().selectedVM, null);
    assert.equal(repo.status().vmChecked, false);
    assert.equal(repo.active(), null);
    await assert.rejects(repo.finish(), { code: "CHECK_SELECTED_VM_REQUIRED" });
    assert.equal(connects, 1); // No token/Noise connection on rejected discovery.
    assert.equal(store.state.paused, true);
    assert.equal(store.state.login.terminal, null);
  });
test("onboarding adapter cannot be constructed without durable guard storage", () => {
  assert.throws(() => makeOnboardingCheck(), { code: "STATE_INVALID" });
});
test("existing durable terminal prevents ALL onboarding upstream calls", async (t) => {
  const { dir, store } = fixture(t);
  new LoginGuard(store).stop("CAPTCHA");
  let httpCalls = 0,
    connects = 0;
  const check = makeOnboardingCheck({
    store: new Store(dir),
    http: async () => {
      httpCalls++;
      return { json: { vms: [{ id: "vm-a" }] } };
    },
    connectImpl: async () => {
      connects++;
      return { list: async () => ({ pending: [] }), close() {} };
    },
  });
  await assert.rejects(check("synthetic", { id: "vm-a" }), {
    code: "LOGIN_TERMINAL",
  });
  assert.equal(httpCalls, 0);
  assert.equal(connects, 0);
});
for (const code of ["NO_MATCH", "CAPTCHA", "RATE_LIMIT"])
  test(`onboarding ${code} persists across restart; paused operator reset permits retry`, async (t) => {
    const { dir, store } = fixture(t);
    let httpCalls = 0,
      connects = 0,
      broken = true;
    const options = {
      http: async () => {
        httpCalls++;
        return { json: { vms: [{ id: "vm-a" }] } };
      },
      connectImpl: async (vm, jar) => {
        connects++;
        jar.rotate(["hatch_sess=synthetic-rotated"]);
        if (broken)
          throw Object.assign(new Error("PRIVATE_UPSTREAM_BODY"), { code });
        return { list: async () => ({ pending: [] }), close() {} };
      },
    };
    let repo = controller(
      dir,
      store,
      makeOnboardingCheck({ store, ...options }),
    );
    await repo.save("synthetic");
    await repo.check();
    await repo.select("vm-a", repo.status().revision);
    await repo.check();
    assert.equal(store.state.login.terminal, code);
    assert.equal(
      readJSON(path.join(dir, "onboarding.json")).draft.cookie,
      "synthetic-rotated",
    );
    assert.equal(repo.status().connection, "error");
    assert.equal(JSON.stringify(repo.status()).includes("PRIVATE"), false);
    await repo.check();
    assert.equal(httpCalls, 2);
    assert.equal(connects, 1);
    const restarted = new Store(dir);
    assert.equal(restarted.state.login.terminal, code);
    repo = controller(
      dir,
      restarted,
      makeOnboardingCheck({ store: restarted, ...options }),
    );
    await repo.save("synthetic-replacement"); // saving/importing is NOT a reset
    await repo.check();
    assert.equal(httpCalls, 2);
    assert.equal(connects, 1);
    restarted.state.paused = false;
    assert.throws(() => new LoginGuard(restarted).reset(), {
      code: "PAUSE_REQUIRED",
    });
    restarted.state.paused = true;
    new LoginGuard(restarted).reset();
    broken = false;
    await repo.check();
    await repo.select("vm-a", repo.status().revision);
    await repo.check();
    await repo.finish();
    assert.equal(connects, 2);
    assert.equal(new Store(dir).state.login.terminal, null);
  });
test("discovery terminal faults also persist and sanitized failures retain rotation", async (t) => {
  const { store } = fixture(t);
  const check = makeOnboardingCheck({
    store,
    http: async () => {
      throw fault("RATE_LIMIT");
    },
  });
  await assert.rejects(
    check("synthetic", null),
    (e) =>
      e.code === "RATE_LIMIT" &&
      e.message === "RATE_LIMIT" &&
      e.onboardingCookie === "synthetic" &&
      !JSON.stringify(e).includes("synthetic"),
  );
  assert.equal(store.state.login.terminal, "RATE_LIMIT");
});
test("breaker persistence failure propagates and latches onboarding closed with rotated cookie", async (t) => {
  const { dir, store } = fixture(t);
  let connects = 0,
    storageFaults = 0;
  const check = makeOnboardingCheck({
    store,
    http: async () => ({ json: { vms: [{ id: "vm-a" }] } }),
    connectImpl: async (vm, jar) => {
      connects++;
      jar.rotate(["hatch_sess=synthetic-rotated"]);
      // Actual atomic rename failure for state.json, while onboarding.json stays writable.
      fs.renameSync(store.file, store.file + ".backup");
      fs.mkdirSync(store.file);
      throw fault("NO_MATCH");
    },
  });
  const repo = controller(dir, store, check, () => storageFaults++);
  await repo.save("synthetic");
  await repo.check();
  await repo.select("vm-a", repo.status().revision);
  await assert.rejects(repo.check(), { code: "STATE_WRITE_FAILED" });
  assert.equal(storageFaults, 1);
  assert.equal(
    readJSON(path.join(dir, "onboarding.json")).draft.cookie,
    "synthetic-rotated",
  );
  fs.rmdirSync(store.file);
  fs.renameSync(store.file + ".backup", store.file);
  await assert.rejects(repo.check(), { code: "STATE_WRITE_FAILED" });
  await assert.rejects(repo.save("synthetic-new"), {
    code: "STATE_WRITE_FAILED",
  });
  assert.equal(connects, 1);
});
