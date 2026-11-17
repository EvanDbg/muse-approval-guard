"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const cp = require("node:child_process");
const net = require("node:net");
const { heartbeatHealthy } = require("../src/health.cjs");
const root = path.resolve(__dirname, "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "mg-"));
const run = (args, env = {}) =>
  new Promise((resolve) =>
    cp.execFile(
      process.execPath,
      args,
      { cwd: root, env: { ...process.env, ...env }, timeout: 5000 },
      (err, stdout, stderr) =>
        resolve({ code: err?.code || 0, stdout, stderr }),
    ),
  );
function spawn(dir) {
  return new Promise((resolve, reject) => {
    const p = cp.spawn(process.execPath, ["test/fixtures/runner.cjs", dir], {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const t = setTimeout(() => {
      p.kill("SIGKILL");
      reject(new Error("startup timeout"));
    }, 5000);
    p.once("exit", (code) => {
      clearTimeout(t);
      reject(new Error("startup exit " + code));
    });
    p.stdout.on("data", (b) => {
      if (b.toString().includes("READY")) {
        clearTimeout(t);
        resolve(p);
      }
    });
  });
}
async function stop(p) {
  if (p.exitCode !== null) return;
  await new Promise((r) => {
    p.once("exit", r);
    p.kill("SIGTERM");
  });
}
test("heartbeat is service liveness, independent of blocked upstream", () => {
  assert.equal(
    heartbeatHealthy({ heartbeat: 100, status: "blocked" }, 110, 20),
    true,
  );
  assert.equal(heartbeatHealthy({ heartbeat: 1 }, 100, 20), false);
  assert.equal(heartbeatHealthy({}, 100, 20), false);
  assert.equal(heartbeatHealthy({ heartbeat: 120 }, 110, 20), false);
});
test("fresh-process CLI uses owner socket, persists pause and prevents duplicate owner", async () => {
  const dir = tmp();
  let p = await spawn(dir);
  try {
    const cli = (cmd) => run(["src/cli.cjs", cmd], { MUSE_DATA_DIR: dir });
    let r = await cli("status");
    assert.equal(r.code, 0);
    assert.equal(JSON.parse(r.stdout).mode, "observe");
    assert.equal((await cli("pause")).code, 0);
    assert.equal(JSON.parse((await cli("status")).stdout).paused, true);
    const second = await run(["test/fixtures/runner.cjs", dir]);
    assert.notEqual(second.code, 0);
    assert.equal((await cli("pending")).code, 0);
    assert.equal((await cli("history")).code, 0);
    assert.equal((await cli("check")).code, 0);
    await stop(p);
    p = await spawn(dir);
    assert.equal(JSON.parse((await cli("status")).stdout).paused, true);
    assert.equal((await cli("resume")).code, 0);
    assert.equal(JSON.parse((await cli("status")).stdout).mode, "observe");
    assert.equal(
      (await run(["src/health.cjs"], { MUSE_DATA_DIR: dir })).code,
      0,
    );
  } finally {
    await stop(p);
  }
  assert.equal(fs.existsSync(path.join(dir, "control.sock")), false);
});
test("failed resume persistence remains fail-closed in memory", async () => {
  const dir = tmp(),
    p = await spawn(dir);
  const cli = (cmd) => run(["src/cli.cjs", cmd], { MUSE_DATA_DIR: dir });
  try {
    assert.equal((await cli("pause")).code, 0);
    fs.chmodSync(dir, 0o500);
    assert.notEqual((await cli("resume")).code, 0);
    const s = JSON.parse((await cli("status")).stdout);
    assert.equal(s.paused, true);
    assert.equal(s.reason, "STATE_WRITE_FAILED");
  } finally {
    fs.chmodSync(dir, 0o700);
    await stop(p);
  }
});
test("stale socket recovery works after killed owner", async () => {
  const dir = tmp();
  let p = await spawn(dir);
  await new Promise((r) => {
    p.once("exit", r);
    p.kill("SIGKILL");
  });
  assert.equal(fs.existsSync(path.join(dir, "control.sock")), true);
  p = await spawn(dir);
  await stop(p);
});
test("unconfigured production CLI imports only while paused, preserves breaker and stays offline", async () => {
  const dir = tmp(),
    secrets = path.join(dir, "secrets"),
    cfg = path.join(dir, "config.json");
  fs.mkdirSync(secrets);
  fs.writeFileSync(cfg, "{}");
  const { Store } = require("../src/state.cjs");
  const s = new Store(dir);
  s.state.login.terminal = "CAPTCHA";
  s.save();
  fs.writeFileSync(
    path.join(secrets, "cookies.json"),
    JSON.stringify([{ name: "hatch_sess", value: "synthetic-import-only" }]),
  );
  const p = cp.spawn(process.execPath, ["src/main.cjs"], {
    cwd: root,
    env: {
      ...process.env,
      MUSE_DATA_DIR: dir,
      MUSE_CONFIG: cfg,
      MUSE_SECRETS_DIR: secrets,
    },
    stdio: "ignore",
  });
  const cli = (cmd) => run(["src/cli.cjs", cmd], { MUSE_DATA_DIR: dir });
  try {
    let r;
    for (let i = 0; i < 40; i++) {
      r = await cli("status");
      if (!r.code) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(r.code, 0);
    assert.notEqual((await cli("import-session")).code, 0);
    await cli("pause");
    assert.equal((await cli("import-session")).code, 0);
    assert.equal(
      JSON.parse((await cli("status")).stdout).login.terminal,
      "CAPTCHA",
    );
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(dir, "cookies.json")))[0].value,
      "synthetic-import-only",
    );
    assert.equal((await cli("check")).code, 0);
    assert.equal(
      JSON.parse((await cli("status")).stdout).reason,
      "EXPLICIT_VM_REQUIRED",
    );
  } finally {
    await stop(p);
  }
});
test("production entry with no session stays alive blocked, never auto login by default", async () => {
  const dir = tmp(),
    cfg = path.join(dir, "config.json");
  fs.writeFileSync(cfg, JSON.stringify({ vms: [{ id: "synthetic-vm" }] }));
  const p = cp.spawn(process.execPath, ["src/main.cjs"], {
    cwd: root,
    env: {
      ...process.env,
      MUSE_DATA_DIR: dir,
      MUSE_CONFIG: cfg,
      MUSE_SECRETS_DIR: dir,
    },
    stdio: "ignore",
  });
  try {
    let r;
    for (let i = 0; i < 40; i++) {
      r = await run(["src/cli.cjs", "status"], { MUSE_DATA_DIR: dir });
      if (r.code === 0 && JSON.parse(r.stdout).upstream === "blocked") break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(r.code, 0);
    assert.equal(JSON.parse(r.stdout).upstream, "blocked");
    assert.equal(p.exitCode, null);
    assert.equal(
      (await run(["src/cli.cjs", "check"], { MUSE_DATA_DIR: dir })).code,
      0,
    );
  } finally {
    await stop(p);
  }
});
