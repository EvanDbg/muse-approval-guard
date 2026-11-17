"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { parseConfig } = require("../src/config.cjs");
const { Store, Cookies } = require("../src/state.cjs");
const { classify, parsePending } = require("../src/policy.cjs");
const { Engine } = require("../src/engine.cjs");
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), "muse-test-"));
// v0.3 fixtures advertise capabilities explicitly; the old minimal schema
// is separately asserted ineligible in decision-policy.test.cjs.
const netApproval = { ...require("./fixtures/approval-policy.cjs").legacy(), approval_id: "a" };
const active = () =>
  parseConfig({ mode: "approve", vms: [{ id: "test-vm", name: "test-vm" }] });
function fixture(
  config = active(),
  decide = async () => ({ approval: { ...netApproval, status: "approved" } }),
) {
  const dir = temp(),
    store = new Store(dir);
  let sends = 0,
    reads = 0;
  const api = {
    list: async () => ({ pending: [netApproval, netApproval] }),
    detail: async () => {
      reads++;
      return {
        approval: { ...netApproval, status: sends ? "approved" : "pending" },
      };
    },
    decide: async (...a) => {
      sends++;
      return decide(...a);
    },
    close() {},
  };
  return {
    dir,
    store,
    api,
    engine: new Engine(config, store, () => api),
    get sends() {
      return sends;
    },
    get reads() {
      return reads;
    },
  };
}
test("strict configuration defaults; explicit VM required for approval", () => {
  assert.equal(parseConfig({}).mode, "observe");
  assert.equal(parseConfig({}).intervalMs, 10000);
  assert.equal(parseConfig({}).autoLogin, false);
  for (const input of [
    { mode: "aprove" },
    { unknown: true },
    { mode: "approve" },
    { autoLogin: "true" },
    { intervalMs: 1 },
    { vms: [{ id: "bad/id" }] },
    { hostnames: ["*.example.com"] },
    { vms: [{ id: "x", foo: true }] },
  ])
    assert.throws(() => parseConfig(input));
});
test("classification accepts only documented narrow network authorization schema", () => {
  assert.equal(classify(netApproval, active()).eligible, true);
  for (const item of [
    { ...netApproval, type: "reader" },
    { ...netApproval, type: "unknown" },
    { ...netApproval, destination: { url: "https://example.com" } },
    { ...netApproval, reader_grant: {} },
    { ...netApproval, permissions: ["read"] },
    { ...netApproval, status: "approved" },
    { ...netApproval, destination: { hostname: "example.com", port: 443 } },
    { ...netApproval, grant_scope: "unknown" },
  ])
    assert.equal(classify(item, active()).eligible, false);
  assert.equal(
    classify(netApproval, parseConfig({ hostnames: ["other.example"] }))
      .eligible,
    false,
  );
  assert.equal(
    classify(
      { ...netApproval, destination: { hostname: "EXAMPLE.com" } },
      active(),
    ).eligible,
    false,
  );
});
test("list parser fails closed on unexpected shapes and deduplicates IDs", () => {
  assert.equal(parsePending({ pending: [netApproval, netApproval] }).length, 1);
  assert.throws(() => parsePending({ items: [netApproval] }));
  assert.throws(() =>
    parsePending({
      pending: [netApproval, { ...netApproval, type: "reader" }],
    }),
  );
});
test("atomic state is private, pause survives restart and corrupt state is fatal", () => {
  const dir = temp(),
    s = new Store(dir);
  s.state.paused = true;
  s.save();
  assert.equal(new Store(dir).state.paused, true);
  assert.equal(fs.statSync(path.join(dir, "state.json")).mode & 0o777, 0o600);
  fs.writeFileSync(path.join(dir, "state.json"), "{}");
  assert.throws(() => new Store(dir));
});
test("cookie bootstrap never overwrites rotated session; invalid existing jar fails", () => {
  const dir = temp(),
    secret = path.join(dir, "import.json");
  fs.writeFileSync(
    secret,
    JSON.stringify([{ name: "hatch_sess", value: "initial" }]),
  );
  const c = new Cookies(dir, secret);
  assert.equal(c.header(), "hatch_sess=initial");
  c.rotate(["hatch_sess=rotated; Path=/"]);
  assert.equal(new Cookies(dir, secret).header(), "hatch_sess=rotated");
  assert.equal(fs.statSync(path.join(dir, "cookies.json")).mode & 0o777, 0o600);
  fs.writeFileSync(path.join(dir, "cookies.json"), "invalid");
  assert.throws(() => new Cookies(dir, secret));
});
test("observe and pause never decide even after resume in observe mode", async () => {
  const f = fixture(parseConfig({ vms: [{ id: "test-vm" }] }));
  await f.engine.poll();
  assert.equal(f.sends, 0);
  f.store.state.paused = true;
  await f.engine.poll();
  f.store.state.paused = false;
  await f.engine.poll();
  assert.equal(f.sends, 0);
});
test("approve persists submission before send, reads back and deduplicates across restart", async () => {
  const f = fixture(active(), async () => {
    const disk = new Store(f.dir);
    assert.equal(disk.state.submissions["test-vm:a"].status, "uncertain");
    return { approval: { ...netApproval, status: "approved" } };
  });
  await f.engine.poll();
  await f.engine.poll();
  const e = new Engine(active(), new Store(f.dir), () => f.api);
  await e.poll();
  assert.equal(f.sends, 1);
  assert.ok(f.reads >= 2);
  assert.equal(f.store.state.submissions["test-vm:a"].status, "approved");
});
test("timeout has no fallback or resubmit; unknown detail stays quarantined across restart", async () => {
  const f = fixture(active(), async () => {
    throw Object.assign(new Error("timeout"), { code: "TIMEOUT" });
  });
  f.api.detail = async () => ({
    approval: { ...netApproval, status: "pending" },
  });
  await f.engine.poll();
  await f.engine.poll();
  await new Engine(active(), new Store(f.dir), () => f.api).poll();
  assert.equal(f.sends, 1);
  assert.equal(f.store.state.submissions["test-vm:a"].status, "uncertain");
});
test("timeout reconciles explicit authoritative approved state without retry", async () => {
  const f = fixture(active(), async () => {
    throw Object.assign(new Error("timeout"), { code: "TIMEOUT" });
  });
  await f.engine.poll();
  assert.equal(f.sends, 1);
  assert.equal(f.store.state.submissions["test-vm:a"].status, "approved");
});
test("success-shaped decision response alone is not approval", async () => {
  const f = fixture();
  let n = 0;
  f.api.detail = async () => ({
    approval: { ...netApproval, status: ++n === 1 ? "pending" : "unknown" },
  });
  await f.engine.poll();
  assert.equal(f.store.state.submissions["test-vm:a"].status, "uncertain");
});
test("allow_always carries only destination scope, errors never fall back", async () => {
  const cfg = active();
  cfg.decision = "allow_always";
  const f = fixture(cfg, async (id, p) => {
    assert.deepEqual(p, {
      decision: "allow_always",
      always_scope: "destination_domain",
      allow_always_scope: "destination_domain",
    });
    throw new Error("denied");
  });
  await f.engine.poll();
  assert.equal(f.sends, 1);
});
test("shutdown closes a connection that finishes after stop without polling", async () => {
  const store = new Store(temp());
  let release,
    closed = 0,
    listed = 0;
  const api = {
    close() {
      closed++;
    },
    list: async () => {
      listed++;
      return { pending: [] };
    },
  };
  const e = new Engine(
    active(),
    store,
    () => new Promise((r) => (release = r)),
  );
  const p = e.poll();
  e.close();
  release(api);
  await p;
  assert.equal(closed, 1);
  assert.equal(listed, 0);
  assert.equal(e.clients.size, 0);
});
for (const afterSend of [false, true]) {
  test(`reconciliation write failure latches closed with real filesystem permissions (${afterSend ? "after send" : "existing uncertain"})`, async () => {
    assert.notEqual(process.getuid(), 0, "permission regression must run as nonroot");
    const dir = temp();
    const store = new Store(dir);
    const key = "test-vm:a";
    if (!afterSend) {
      store.state.submissions[key] = { status: "uncertain", at: 1 };
      store.save();
    }
    let sends = 0;
    let failWrite = true;
    let closed = 0;
    const api = {
      list: async () => ({ pending: failWrite ? [netApproval] : [netApproval, { ...netApproval, approval_id: "b" }] }),
      detail: async (id) => {
        if (id === "a" && (!afterSend || sends)) {
          if (failWrite) fs.chmodSync(dir, 0o500);
          return { approval: { ...netApproval, status: "approved" } };
        }
        return { approval: { ...netApproval, approval_id: id } };
      },
      decide: async () => { sends++; },
      close: () => { closed++; },
    };
    const engine = new Engine(active(), store, () => api);
    try {
      await engine.poll();
      assert.deepEqual(
        {
          paused: store.state.paused,
          stopping: engine.stopping,
          upstream: engine.upstream,
          reason: engine.reason,
          memory: store.state.submissions[key].status,
          disk: JSON.parse(fs.readFileSync(store.file)).submissions[key].status,
        },
        { paused: true, stopping: true, upstream: "blocked", reason: "STATE_WRITE_FAILED", memory: "uncertain", disk: "uncertain" },
      );
      assert.equal(store.state.history.some((entry) => entry.event === "reconciled"), false);
      assert.equal(closed, 1);
      assert.equal(engine.clients.size, 0);
      assert.equal(sends, afterSend ? 1 : 0);
      // Unwritable storage also refuses a fresh process; no in-memory latch can
      // be durably saved until the filesystem is repaired.
      assert.throws(() => new Store(dir), { code: "STATE_WRITE_FAILED" });
      fs.chmodSync(dir, 0o700);
      failWrite = false;
      await engine.poll();
      assert.equal(sends, afterSend ? 1 : 0);
      assert.equal(store.state.paused, true);
      assert.equal(engine.stopping, true);
      // Restart uses committed state: the ID is still quarantined, never sent
      // again. Reconcile it read-only after repair before operator recovery.
      const restartedStore = new Store(dir);
      assert.equal(restartedStore.state.submissions[key].status, "uncertain");
      const restarted = new Engine(active(), restartedStore, () => api);
      try {
        await restarted.poll({ readOnly: true, allowLogin: false });
        assert.equal(sends, afterSend ? 1 : 0);
        assert.equal(new Store(dir).state.submissions[key].status, "approved");
      } finally { restarted.close(); }
    } finally {
      engine.close();
      fs.chmodSync(dir, 0o700);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("poll mutex suppresses concurrent polls", async () => {
  const f = fixture();
  let release;
  f.api.list = () => new Promise((r) => (release = r));
  const p = f.engine.poll();
  await f.engine.poll();
  await new Promise((r) => setImmediate(r));
  release({ pending: [] });
  await p;
  assert.equal(f.sends, 0);
});
