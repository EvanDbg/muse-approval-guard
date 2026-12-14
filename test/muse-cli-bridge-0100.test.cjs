"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { createMuseCliBridge } = require("../src/muse-cli-bridge.cjs");
const { hashPassword } = require("../src/admin-auth.cjs");
const { generateAgentToken, hashAgentToken } = require("../src/agent-auth.cjs");
const { startMultiService } = require("../src/multi-service.cjs");
const { startService } = require("../src/service.cjs");
const { parseConfig } = require("../src/config.cjs");

const PUBLIC_ORIGIN = "https://muse-guard.runner.cc.cd";
const PUBLIC_HOST = "muse-guard.runner.cc.cd";

function apiReq(port, method, route, { token = "", host = PUBLIC_HOST, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? "" : JSON.stringify(body);
    const headers = {
      Host: host,
      Connection: "close",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(method === "POST"
        ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }
        : {}),
    };
    const req = http.request({ host: "127.0.0.1", port, method, path: route, headers, agent: false }, (res) => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { raw += c; });
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(raw); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, json });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function makeConfig(extra = {}) {
  return parseConfig({
    mode: "observe",
    vms: [],
    approvalStrategy: "upstream",
    upstreamRetryPending: true,
    decision: "allow_once",
    intervalMs: 60000,
    ...extra,
  });
}

test("0100 bridge: isolates HOME/cookies.txt (0600), preserves tokens.json when cookie unchanged, invalidates on rotation, and strips sensitive env", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "b10-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const prevSecret = process.env.MUSE_ADMIN_AUTH_FILE;
  process.env.MUSE_ADMIN_AUTH_FILE = "/secret/should-not-leak";
  t.after(() => {
    if (prevSecret === undefined) delete process.env.MUSE_ADMIN_AUTH_FILE;
    else process.env.MUSE_ADMIN_AUTH_FILE = prevSecret;
  });

  const calls = [];
  const bridge = createMuseCliBridge({
    bin: "/fake/muse-cli",
    runtimeRoot: path.join(dir, "runtime"),
    runner: async ({ bin, args, env, cwd, timeoutMs }) => {
      const cookiesFile = path.join(env.HOME, ".config", "muse-cli", "cookies.txt");
      const cookieContent = fs.readFileSync(cookiesFile, "utf8");
      calls.push({ bin, args, env, cwd, timeoutMs, cookieContent });
      if (args[0] === "threads") {
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            { session_id: "s-main", title: "Main Chat", thread: false, pinned: false, archived: false, updated: "2026-12-15 10:00" },
            { session_id: "s-work", title: "Work Notes", thread: true, pinned: true, archived: false, updated: "2026-12-15 10:05" },
          ]),
          stderr: "",
          timedOut: false,
          spawnErrorCode: null,
        };
      }
      if (args[0] === "send") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ sent: true, stream: "st-1", note: "fire-and-forget" }),
          stderr: "",
          timedOut: false,
          spawnErrorCode: null,
        };
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: "", timedOut: false, spawnErrorCode: null };
    },
  });

  let currentCookie = "sess_alpha_1111111111111111";
  const ctxFn = () => ({ accountId: "default", cookieValue: currentCookie, vmId: "vm-alpha" });

  const list = await bridge.threads(ctxFn);
  assert.equal(list.ok, true);
  assert.equal(list.threads.length, 2);

  const first = calls[0];
  assert.equal(first.cookieContent, "hatch_sess=sess_alpha_1111111111111111\n");
  assert.equal(first.env.MUSE_VM_ID, "vm-alpha");
  assert.equal(first.env.MUSE_NO_UPDATE_CHECK, "1");
  assert.equal(first.env.MUSE_CLI_UI, "plain");
  assert.equal(first.env.MUSE_ADMIN_AUTH_FILE, undefined);

  const cookiesPath = path.join(first.env.HOME, ".config", "muse-cli", "cookies.txt");
  const mode = fs.statSync(cookiesPath).mode & 0o777;
  assert.equal(mode, 0o600);

  // Plant a cached tokens.json and ensure unchanged cookie keeps it intact.
  const tokensPath = path.join(first.env.HOME, ".config", "muse-cli", "tokens.json");
  fs.writeFileSync(tokensPath, JSON.stringify({ key: "same", at: 1 }), { mode: 0o600 });

  await bridge.send(ctxFn, { text: "- buy milk", thread: "s-work", wait: 0 });
  assert.equal(fs.existsSync(tokensPath), true, "tokens.json should stay cached while cookie unchanged");
  assert.deepEqual(calls[1].args, ["send", "--thread", "s-work", "--wait", "0", "--", "- buy milk"]);

  // Rotate cookie: cookies.txt updates and stale tokens.json is invalidated.
  currentCookie = "sess_beta_2222222222222222";
  await bridge.threads(ctxFn);
  assert.equal(fs.existsSync(tokensPath), false, "tokens.json should be invalidated on cookie change");
  assert.equal(calls[2].cookieContent, "hatch_sess=sess_beta_2222222222222222\n");

  // Forbidden commands & flags rejected before spawning.
  await assert.rejects(() => bridge.cli(ctxFn, { command: "auth", args: ["export"] }), (e) => e.code === "CLI_COMMAND_FORBIDDEN");
  await assert.rejects(() => bridge.cli(ctxFn, { command: "tui", args: [] }), (e) => e.code === "CLI_COMMAND_FORBIDDEN");
  await assert.rejects(() => bridge.cli(ctxFn, { command: "download", args: ["sandbox://x"] }), (e) => e.code === "CLI_COMMAND_FORBIDDEN");
  await assert.rejects(() => bridge.cli(ctxFn, { command: "history", args: ["--download", "/tmp"] }), (e) => e.code === "CLI_COMMAND_FORBIDDEN");
  await assert.rejects(() => bridge.cli(ctxFn, { command: "raw", args: ["chat.history", "-o", "/tmp/x"] }), (e) => e.code === "CLI_COMMAND_FORBIDDEN");
  await assert.rejects(() => bridge.cli(ctxFn, { command: "raw", args: ["chat.history", "--output=/tmp/x"] }), (e) => e.code === "CLI_COMMAND_FORBIDDEN");
});

test("0100 bridge: error mapping for ENOENT, timeout, auth expired", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "e10-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const makeBridge = (res) =>
    createMuseCliBridge({
      bin: "/missing/muse-cli",
      runtimeRoot: path.join(dir, "rt"),
      runner: async () => res,
    });
  const ctx = () => ({ accountId: "default", cookieValue: "sess_err_1234567890", vmId: "vm-1" });

  await assert.rejects(
    () => makeBridge({ exitCode: 1, stdout: "", stderr: "", timedOut: false, spawnErrorCode: "ENOENT" }).threads(ctx),
    (e) => e.code === "MUSE_CLI_UNAVAILABLE",
  );
  await assert.rejects(
    () => makeBridge({ exitCode: 4, stdout: "", stderr: "timeout: gateway timed out", timedOut: false, spawnErrorCode: null }).threads(ctx),
    (e) => e.code === "MUSE_CLI_TIMEOUT",
  );
  await assert.rejects(
    () => makeBridge({ exitCode: 2, stdout: "", stderr: "auth error: 401 unauthorized", timedOut: false, spawnErrorCode: null }).threads(ctx),
    (e) => e.code === "MUSE_AUTH_EXPIRED",
  );
  await assert.rejects(
    () => makeBridge({ exitCode: 3, stdout: "", stderr: "gateway error: 500", timedOut: false, spawnErrorCode: null }).threads(ctx),
    (e) => e.code === "MUSE_CLI_FAILED",
  );
});

test("0100 multi-account HTTP API: threads, channel-resolved send, history, cli allowlist, cookie-renew sync, and auto-relogin retry", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "m10-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dataDir = path.join(dir, "d");
  const secretsDir = path.join(dir, "s");
  fs.mkdirSync(dataDir, { mode: 0o700 });
  fs.mkdirSync(secretsDir, { mode: 0o700 });

  const agentToken = generateAgentToken();
  const agentMaterial = hashAgentToken(agentToken);
  const adminMaterial = await hashPassword("AdminPass0100!!LongEnough");

  const cliCalls = [];
  let failOnceWithAuthExpired = false;
  let reloginCalls = 0;

  const fakeRunner = async ({ args, env }) => {
    const cookieLine = fs.readFileSync(path.join(env.HOME, ".config", "muse-cli", "cookies.txt"), "utf8").trim();
    cliCalls.push({ args, vmId: env.MUSE_VM_ID, cookieLine });
    if (failOnceWithAuthExpired) {
      failOnceWithAuthExpired = false;
      return { exitCode: 2, stdout: "", stderr: "auth error: HTTP 401 expired", timedOut: false, spawnErrorCode: null };
    }
    if (args[0] === "threads") {
      const includeAll = args.includes("--all");
      const rows = [
        { session_id: "sess-main", title: "Main Chat", thread: false, pinned: false, archived: false, updated: "2026-12-15 09:00" },
        { session_id: "sess-idea", title: "灵感收集", thread: true, pinned: true, archived: false, updated: "2026-12-15 09:10" },
        { session_id: "sess-dev1", title: "Project Alpha", thread: true, pinned: false, archived: false, updated: "2026-12-15 09:15" },
        { session_id: "sess-dev2", title: "Project Beta", thread: true, pinned: false, archived: false, updated: "2026-12-15 09:20" },
      ];
      if (includeAll) {
        rows.push({ session_id: "sess-old", title: "Old Archive", thread: true, pinned: false, archived: true, updated: "2026-10-01 08:00" });
      }
      return { exitCode: 0, stdout: JSON.stringify(rows), stderr: "", timedOut: false, spawnErrorCode: null };
    }
    if (args[0] === "send") {
      const waitIdx = args.indexOf("--wait");
      const waitSec = waitIdx >= 0 ? Number(args[waitIdx + 1]) : 0;
      const text = args[args.length - 1];
      if (waitSec > 0) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            sent: true,
            stream: "st-wait",
            reply: { seq: 42, role: "assistant", message_id: "m-42", text: `Echo: ${text}` },
          }),
          stderr: "",
          timedOut: false,
          spawnErrorCode: null,
        };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({ sent: true, stream: "st-fast", note: "fire-and-forget" }),
        stderr: "",
        timedOut: false,
        spawnErrorCode: null,
      };
    }
    if (args[0] === "history") {
      return {
        exitCode: 0,
        stdout: JSON.stringify([
          { seq: 1, role: "user", message_id: "u-1", text: "你好" },
          { seq: 2, role: "assistant", message_id: "a-1", text: "在的！" },
        ]),
        stderr: "",
        timedOut: false,
        spawnErrorCode: null,
      };
    }
    if (args[0] === "status") {
      return {
        exitCode: 0,
        stdout: JSON.stringify({ vm_id: env.MUSE_VM_ID, unread: 0 }),
        stderr: "",
        timedOut: false,
        spawnErrorCode: null,
      };
    }
    return { exitCode: 0, stdout: "{}", stderr: "", timedOut: false, spawnErrorCode: null };
  };

  const svc = await startMultiService({
    dataDir,
    secretsDir,
    config: makeConfig(),
    admin: {
      origin: PUBLIC_ORIGIN,
      host: "127.0.0.1",
      port: 0,
      auth: adminMaterial,
      agentAuth: agentMaterial,
    },
    onboardingCheck: async (_cookie, vm) => ({
      candidates: [{ id: "vm-default", name: "My Muse VM" }],
      vmChecked: Boolean(vm),
    }),
    providerOptions: {
      connectImpl: async () => ({
        list: async () => ({ pending: [] }),
        detail: async () => ({ approval: { status: "approved" } }),
        decide: async () => {},
        close() {},
      }),
    },
    sessionOptions: {
      relogin: async (jar) => {
        reloginCalls++;
        jar.rotate(["hatch_sess=sess_relogged_9999999999; Path=/; HttpOnly"]);
        return true;
      },
    },
    museCliOptions: {
      bin: "/fake/muse-cli",
      runner: fakeRunner,
    },
  });
  t.after(() => svc.stop());

  // Create and onboard a single account (shorthand routes automatically pick it when 1 active account exists).
  const created = await svc.accounts.create("Evan");
  const accId = created.id;
  await svc.accounts.save(accId, "sess_initial_1111111111");
  await svc.accounts.check(accId);
  const rev = svc.accounts.snapshot().accounts.find((a) => a.id === accId).onboarding.revision;
  await svc.accounts.select(accId, "vm-default", rev);
  await svc.accounts.check(accId);
  await svc.accounts.finish(accId);

  const port = svc.admin.address().port;

  // 1. Auth boundary
  const noAuth = await apiReq(port, "GET", "/api/agent/muse/threads");
  assert.equal(noAuth.status, 401);
  const wrongScope = await apiReq(port, "GET", "/api/status", { token: agentToken });
  assert.equal(wrongScope.status, 401);

  // 2. GET threads (shorthand & explicit account)
  const th1 = await apiReq(port, "GET", "/api/agent/muse/threads", { token: agentToken });
  assert.equal(th1.status, 200);
  assert.equal(th1.json.ok, true);
  assert.equal(th1.json.accountId, accId);
  assert.equal(th1.json.threads.length, 4);
  assert.equal(cliCalls[0].cookieLine, "hatch_sess=sess_initial_1111111111");
  assert.equal(cliCalls[0].vmId, "vm-default");

  const thAll = await apiReq(port, "POST", `/api/agent/accounts/${accId}/muse/threads`, {
    token: agentToken,
    body: { all: true },
  });
  assert.equal(thAll.status, 200);
  assert.equal(thAll.json.threads.length, 5);

  // 3. Send to channel by Chinese title (exact match) & fast wait=0
  const sendFast = await apiReq(port, "POST", "/api/agent/muse/send", {
    token: agentToken,
    body: { channel: "灵感收集", text: "今天下午三点开会" },
  });
  assert.equal(sendFast.status, 200);
  assert.equal(sendFast.json.sent, true);
  assert.equal(sendFast.json.thread, "sess-idea");
  assert.equal(sendFast.json.channelTitle, "灵感收集");
  assert.equal(sendFast.json.replyText, "");

  // 3b. iOS Shortcuts quirks: wait as string "0", channel with trailing newline, numeric text
  const sendIosQuirks = await apiReq(port, "POST", "/api/agent/muse/send", {
    token: agentToken,
    body: { channel: "灵感收集\n", text: 12345, wait: "0" },
  });
  assert.equal(sendIosQuirks.status, 200);
  assert.equal(sendIosQuirks.json.sent, true);
  assert.equal(sendIosQuirks.json.thread, "sess-idea");

  // 4. Send with wait > 0 returns top-level replyText for iOS Shortcuts
  const sendWait = await apiReq(port, "POST", "/api/agent/muse/send", {
    token: agentToken,
    body: { channel: "alpha", text: "ping", wait: 15 },
  });
  assert.equal(sendWait.status, 200);
  assert.equal(sendWait.json.thread, "sess-dev1");
  assert.equal(sendWait.json.channelTitle, "Project Alpha");
  assert.equal(sendWait.json.replyText, "Echo: ping");

  // 5. Channel not found (404) & ambiguous (409)
  const notFound = await apiReq(port, "POST", "/api/agent/muse/send", {
    token: agentToken,
    body: { channel: "不存在的频道", text: "hi" },
  });
  assert.equal(notFound.status, 404);
  assert.equal(notFound.json.error, "CHANNEL_NOT_FOUND");

  const ambiguous = await apiReq(port, "POST", "/api/agent/muse/send", {
    token: agentToken,
    body: { channel: "Project", text: "hi" },
  });
  assert.equal(ambiguous.status, 409);
  assert.equal(ambiguous.json.error, "CHANNEL_AMBIGUOUS");

  // 6. History by channel
  const hist = await apiReq(port, "POST", "/api/agent/muse/history", {
    token: agentToken,
    body: { channel: "灵感收集", limit: 5 },
  });
  assert.equal(hist.status, 200);
  assert.equal(hist.json.thread, "sess-idea");
  assert.equal(hist.json.messages.length, 2);

  // 7. Generic CLI allowlist & forbidden guard
  const cliOk = await apiReq(port, "POST", "/api/agent/muse/cli", {
    token: agentToken,
    body: { command: "status", args: [] },
  });
  assert.equal(cliOk.status, 200);
  assert.equal(cliOk.json.data.vm_id, "vm-default");

  const cliBadCmd = await apiReq(port, "POST", "/api/agent/muse/cli", {
    token: agentToken,
    body: { command: "auth", args: ["export"] },
  });
  assert.equal(cliBadCmd.status, 403);
  assert.equal(cliBadCmd.json.error, "CLI_COMMAND_FORBIDDEN");

  const cliBadFlag = await apiReq(port, "POST", "/api/agent/muse/cli", {
    token: agentToken,
    body: { command: "history", args: ["--download", "/tmp"] },
  });
  assert.equal(cliBadFlag.status, 403);
  assert.equal(cliBadFlag.json.error, "CLI_COMMAND_FORBIDDEN");

  // 8. Auto-relogin retry when muse-cli exits with auth error (exit code 2)
  failOnceWithAuthExpired = true;
  const retried = await apiReq(port, "POST", "/api/agent/muse/send", {
    token: agentToken,
    body: { text: "主聊天消息" },
  });
  assert.equal(retried.status, 200);
  assert.equal(retried.json.sent, true);
  assert.equal(retried.json.thread, null);
  assert.equal(reloginCalls, 1);
  assert.equal(cliCalls[cliCalls.length - 1].cookieLine, "hatch_sess=sess_relogged_9999999999");

  // 9. Cookie update via agent cookie-renew immediately propagates to muse-cli
  const renewed = await apiReq(port, "POST", `/api/agent/accounts/${accId}/cookie-renew`, {
    token: agentToken,
    body: { cookie: "sess_renewed_5555555555", resume: false },
  });
  assert.equal(renewed.status, 200);
  const afterRenew = await apiReq(port, "GET", "/api/agent/muse/threads", { token: agentToken });
  assert.equal(afterRenew.status, 200);
  assert.equal(cliCalls[cliCalls.length - 1].cookieLine, "hatch_sess=sess_renewed_5555555555");

  // 10. Verify accounts/<id> namespace stays untouched (runtime lives in dataDir/muse-cli-runtime)
  assert.equal(fs.existsSync(path.join(dataDir, "accounts", accId, "muse-cli-runtime")), false);
  assert.equal(fs.existsSync(path.join(dataDir, "muse-cli-runtime", accId, ".config", "muse-cli", "cookies.txt")), true);
});

test("0100 single-account HTTP API: /api/agent/muse/threads and /api/agent/muse/send", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "s10-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dataDir = path.join(dir, "d");
  const secretsDir = path.join(dir, "s");
  fs.mkdirSync(dataDir, { mode: 0o700 });
  fs.mkdirSync(secretsDir, { mode: 0o700 });

  const agentToken = generateAgentToken();
  const agentMaterial = hashAgentToken(agentToken);
  const adminMaterial = await hashPassword("AdminPass0100!!SingleMode");

  const svc = await startService({
    dataDir,
    secretsDir,
    config: makeConfig(),
    startPaused: true,
    admin: {
      origin: PUBLIC_ORIGIN,
      host: "127.0.0.1",
      port: 0,
      auth: adminMaterial,
      agentAuth: agentMaterial,
    },
    onboardingCheck: async (_cookie, vm) => ({
      candidates: [{ id: "vm-single" }],
      vmChecked: Boolean(vm),
    }),
    providerOptions: {
      connectImpl: async () => ({
        list: async () => ({ pending: [] }),
        detail: async () => ({ approval: { status: "approved" } }),
        decide: async () => {},
        close() {},
      }),
    },
    museCliOptions: {
      bin: "/fake/muse-cli",
      runner: async ({ args }) => {
        if (args[0] === "threads") {
          return {
            exitCode: 0,
            stdout: JSON.stringify([{ session_id: "s-1", title: "Daily", thread: true, pinned: false, archived: false, updated: "2026-12-15 10:00" }]),
            stderr: "",
            timedOut: false,
            spawnErrorCode: null,
          };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({ sent: true, stream: "st-single", note: "fire-and-forget" }),
          stderr: "",
          timedOut: false,
          spawnErrorCode: null,
        };
      },
    },
  });
  t.after(() => svc.stop());
  await new Promise((r) => setImmediate(r));

  await svc.onboarding.save("sess_single_88888888");
  await svc.onboarding.check();
  await svc.onboarding.select("vm-single", svc.onboarding.status().revision);
  await svc.onboarding.check();
  await svc.onboarding.finish();

  const port = svc.admin.address().port;
  const th = await apiReq(port, "GET", "/api/agent/muse/threads", { token: agentToken });
  assert.equal(th.status, 200);
  assert.equal(th.json.threads[0].title, "Daily");

  const sent = await apiReq(port, "POST", "/api/agent/muse/send", {
    token: agentToken,
    body: { channel: "Daily", text: "hello single" },
  });
  assert.equal(sent.status, 200);
  assert.equal(sent.json.sent, true);
  assert.equal(sent.json.thread, "s-1");
});
