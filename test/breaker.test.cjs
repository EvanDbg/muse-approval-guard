"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");
const { EventEmitter } = require("node:events");
const { spawn } = require("node:child_process");
const { Store, readJSON } = require("../src/state.cjs");
const { LoginGuard } = require("../src/auth.cjs");
const { Engine } = require("../src/engine.cjs");
const { parseConfig } = require("../src/config.cjs");
const { RpcClient, Inbox } = require("../src/transport.cjs");
const { makeOnboardingCheck } = require("../src/provider.cjs");
const { Onboarding } = require("../src/onboarding.cjs");
const { startService } = require("../src/service.cjs");
const approval = { ...require("./fixtures/approval-policy.cjs").legacy(), approval_id: "a" };
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "breaker-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, store: new Store(dir) };
}
// Real RpcClient + Inbox; only the socket and decrypted Noise boundary are synthetic.
function rpc(respond, calls) {
  let id = 0,
    request;
  const ws = new EventEmitter();
  ws.terminate = () => ws.emit("close");
  ws.send = () => {
    calls.push(request);
    const { status = 200, result = { pending: [] } } = respond(
      request,
      calls.length,
    );
    ws.emit(
      "message",
      Buffer.from(
        JSON.stringify({
          streamId: String(id),
          type: "response",
          status,
          body: Buffer.from(JSON.stringify({ ok: true, result })).toJSON().data,
          endBody: true,
        }),
      ),
      true,
    );
  };
  return new RpcClient(
    ws,
    {
      encryptHttpRequest: async (r) => {
        request = r;
        return { streamId: BigInt(++id), frames: [Buffer.from("synthetic")] };
      },
      decryptFrame: (b) => JSON.parse(b.toString()),
    },
    new Inbox(ws, 200),
    200,
  );
}
async function cli(dir, command) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ["src/cli.cjs", command], {
      cwd: path.join(__dirname, ".."),
      env: { ...process.env, MUSE_DATA_DIR: dir },
    });
    let stdout = "",
      stderr = "";
    p.stdout.on("data", (b) => (stdout += b));
    p.stderr.on("data", (b) => (stderr += b));
    p.on("error", reject);
    p.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
}
test("actual RPC 429 onboarding persists RATE_LIMIT and rotation until paused CLI reset across restart", async (t) => {
  const { dir, store } = fixture(t);
  store.state.paused = true;
  store.save();
  let discoveries = 0,
    connections = 0,
    limited = true;
  const calls = [];
  const options = {
    http: async () => {
      discoveries++;
      return { json: { vm_id: "vm-a" } };
    },
    connectImpl: async (vm, jar) => {
      connections++;
      jar.rotate(["hatch_sess=synthetic-rotated"]);
      return rpc(() => ({ status: limited ? 429 : 200 }), calls);
    },
  };
  const controller = (s) =>
    new Onboarding({
      dataDir: dir,
      store: s,
      config: parseConfig({}),
      check: makeOnboardingCheck({ store: s, ...options }),
    });
  let repo = controller(store);
  await repo.save("synthetic-initial");
  await repo.check();
  await repo.select("vm-a", repo.status().revision);
  await repo.check();
  assert.equal(repo.status().connection, "error");
  assert.equal(new Store(dir).state.login.terminal, "RATE_LIMIT");
  assert.equal(
    readJSON(path.join(dir, "onboarding.json")).draft.cookie,
    "synthetic-rotated",
  );
  await assert.rejects(
    makeOnboardingCheck({ store, ...options })("synthetic", { id: "vm-a" }),
    { code: "LOGIN_TERMINAL" },
  );
  await repo.check();
  repo = controller(new Store(dir));
  await repo.save("synthetic-replacement");
  await repo.check();
  assert.deepEqual([discoveries, connections, calls.length], [2, 1, 1]);
  // Exercise the actual CLI subprocess against a real offline service owner.
  const service = await startService({
    dataDir: dir,
    secretsDir: dir,
    config: parseConfig({}),
  });
  try {
    const refused = await cli(dir, "resume");
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, /LOGIN_TERMINAL/);
    assert.equal(new Store(dir).state.paused, true);
    assert.equal(new Store(dir).state.login.terminal, "RATE_LIMIT");
    assert.deepEqual([discoveries, connections, calls.length], [2, 1, 1]);
    assert.equal((await cli(dir, "reset-login-breaker")).code, 0);
    assert.equal(new Store(dir).state.login.terminal, null);
    assert.equal(new Store(dir).state.paused, true);
    assert.equal((await cli(dir, "resume")).code, 0);
    const unpausedReset = await cli(dir, "reset-login-breaker");
    assert.notEqual(unpausedReset.code, 0);
    assert.match(unpausedReset.stderr, /PAUSE_REQUIRED/);
    assert.equal((await cli(dir, "pause")).code, 0);
  } finally {
    await service.stop();
  }
  limited = false;
  repo = controller(new Store(dir));
  await repo.check();
  await repo.select("vm-a", repo.status().revision);
  await repo.check();
  await repo.finish();
  assert.equal(connections, 2);
  assert.equal(calls.length, 2);
  assert.equal(new Store(dir).state.login.terminal, null);
});
test("cached approve worker checks shared terminal before list or decide and discards all clients", async (t) => {
  const { store } = fixture(t);
  let connections = 0,
    lists = 0,
    decisions = 0,
    closes = 0;
  const config = parseConfig({
    mode: "approve",
    vms: [{ id: "vm-a" }, { id: "vm-b" }],
  });
  const engine = new Engine(config, store, async () => {
    connections++;
    return {
      list: async () => {
        lists++;
        return { pending: [approval] };
      },
      detail: async () => ({ approval }),
      decide: async () => {
        decisions++;
      },
      close: () => {
        closes++;
      },
    };
  });
  t.after(() => engine.close());
  await engine.poll({ readOnly: true });
  assert.equal(connections, 2);
  new LoginGuard(store).stop("CAPTCHA");
  await engine.poll();
  assert.equal(lists, 2, "cached clients must not list after shared breaker");
  assert.equal(decisions, 0);
  assert.equal(closes, 2);
  assert.equal(engine.upstream, "blocked");
  assert.equal(engine.reason, "LOGIN_TERMINAL");
  assert.equal(engine.clients.size, 0);
  assert.deepEqual(engine.pending, []);
  store.state.paused = true;
  new LoginGuard(store).reset();
  await engine.poll({ readOnly: true });
  assert.equal(connections, 4);
});
test("terminal raised during connection closes the late client without listing", async (t) => {
  const { store } = fixture(t);
  let closes = 0,
    lists = 0;
  const engine = new Engine(
    parseConfig({ vms: [{ id: "vm-a" }] }),
    store,
    async () => {
      new LoginGuard(store).stop("CAPTCHA");
      return {
        close: () => closes++,
        list: async () => {
          lists++;
          return { pending: [] };
        },
      };
    },
  );
  t.after(() => engine.close());
  await engine.poll();
  assert.equal(lists, 0);
  assert.equal(closes, 1);
  assert.equal(engine.reason, "LOGIN_TERMINAL");
});
test("worker rate-limit breaker write failure remains permanently storage-blocked", async (t) => {
  const { dir, store } = fixture(t);
  const calls = [];
  const engine = new Engine(
    parseConfig({ vms: [{ id: "vm-a" }] }),
    store,
    async () =>
      rpc(() => {
        fs.renameSync(store.file, store.file + ".backup");
        fs.mkdirSync(store.file);
        return { status: 429 };
      }, calls),
  );
  t.after(() => engine.close());
  await engine.poll();
  fs.rmdirSync(store.file);
  fs.renameSync(store.file + ".backup", store.file);
  assert.equal(engine.reason, "STATE_WRITE_FAILED");
  assert.equal(engine.stopping, true);
  assert.equal(store.state.paused, true);
  await engine.poll();
  assert.equal(calls.length, 1);
  assert.equal(engine.reason, "STATE_WRITE_FAILED");
  assert.equal(
    new Store(dir).state.login.terminal,
    null,
    "failed writes cannot claim durable terminal",
  );
});
for (const stage of ["list", "detail", "decide", "reconcile"])
  test(`actual worker RPC 429 at ${stage} is durable and prevents subsequent RPC`, async (t) => {
    const { dir, store } = fixture(t);
    const calls = [];
    let connections = 0;
    if (stage === "reconcile") {
      store.state.submissions["vm-a:a"] = { status: "uncertain", at: 1 };
      store.save();
    }
    const engine = new Engine(
      parseConfig({ mode: "approve", vms: [{ id: "vm-a" }] }),
      store,
      async () => {
        connections++;
        return rpc((r) => {
          const method = r.path.endsWith("/decide")
            ? "decide"
            : r.path.endsWith("/a")
              ? "detail"
              : "list";
          return {
            status:
              method === (stage === "reconcile" ? "detail" : stage) ? 429 : 200,
            result: method === "list" ? { pending: [approval] } : { approval },
          };
        }, calls);
      },
    );
    t.after(() => engine.close());
    await engine.poll();
    assert.equal(new Store(dir).state.login.terminal, "RATE_LIMIT");
    assert.equal(engine.upstream, "blocked");
    const before = calls.length;
    await engine.poll();
    assert.equal(calls.length, before);
    assert.equal(
      connections,
      1,
      "terminal errors cannot reconnect for reconciliation",
    );
    assert.equal(
      calls.filter((r) => r.path.endsWith("/decide")).length,
      stage === "decide" ? 1 : 0,
    );
  });
