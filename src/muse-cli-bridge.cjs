"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");
const { fault } = require("./state.cjs");

const DEFAULT_BIN = "/opt/muse-cli-venv/bin/muse-cli";
const DEFAULT_PYTHON_BIN = "/opt/muse-cli-venv/bin/python";
const DEFAULT_SEND_SCRIPT = path.join(__dirname, "../scripts/muse-send.py");
const ACCOUNT_ID_RE = /^(?:default|[a-f0-9]{32})$/;
const MAX_TEXT_BYTES = 32768;
const MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const MAX_WAIT_SECONDS = 60;
const MAX_HISTORY_LIMIT = 100;
const MAX_CLI_ARGS = 32;
const MAX_QUEUE_LENGTH = 8;

const ALLOWED_CLI_COMMANDS = Object.freeze(
  new Set([
    "status",
    "threads",
    "history",
    "send",
    "unread",
    "seen",
    "files",
    "feed",
    "feed-status",
    "feed-react",
    "feed-prompt",
    "goals",
    "goal",
    "ideas",
    "idea",
    "idea-exec",
    "tasks",
    "task-runs",
    "task-run",
    "task-pause",
    "task-resume",
    "task-delete",
    "voices",
    "voice",
    "email",
    "email-thread",
    "email-message",
    "peers",
    "peers-suggestions",
    "peers-inbox",
    "session-start",
    "session-rename",
    "session-pin",
    "session-unpin",
    "session-archive",
    "session-unarchive",
    "wake",
    "search",
    "activity",
    "goal-actions",
    "connectors",
    "connector",
    "spaces",
    "space-rename",
    "space-side-chat",
    "space-share",
    "nodes",
    "travelers",
    "avatar",
    "raw",
  ]),
);

function isForbiddenFlag(arg) {
  if (typeof arg !== "string") return true;
  if (
    arg === "-o" ||
    arg.startsWith("-o=") ||
    arg === "--output" ||
    arg.startsWith("--output=") ||
    arg === "--download" ||
    arg.startsWith("--download=") ||
    arg === "--browser" ||
    arg.startsWith("--browser=")
  ) {
    return true;
  }
  return false;
}

function validThreadId(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    !value.startsWith("-") &&
    !/[\x00-\x1f\x7f\s]/.test(value)
  );
}

function validChannelName(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= 128 &&
    !/[\x00-\x1f\x7f]/.test(trimmed)
  );
}

function ensurePrivateDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw fault("NAMESPACE_UNSAFE");
  }
  try {
    fs.chmodSync(dir, 0o700);
  } catch {}
}

function writePrivateAtomic(filePath, content) {
  const tmp = `${filePath}.${crypto.randomUUID()}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmp, "wx", 0o600);
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, filePath);
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    try {
      fs.unlinkSync(tmp);
    } catch {}
  }
}

function syncAccountRuntime(runtimeRoot, accountId, cookieValue) {
  if (!ACCOUNT_ID_RE.test(accountId)) throw fault("ACCOUNT_NOT_FOUND");
  if (typeof cookieValue !== "string" || !cookieValue.length) {
    throw fault("NO_SESSION");
  }
  ensurePrivateDir(runtimeRoot);
  const homeDir = path.join(runtimeRoot, accountId);
  const tmpDir = path.join(homeDir, "tmp");
  const dotConfig = path.join(homeDir, ".config");
  const cfgDir = path.join(dotConfig, "muse-cli");
  ensurePrivateDir(homeDir);
  ensurePrivateDir(tmpDir);
  ensurePrivateDir(dotConfig);
  ensurePrivateDir(cfgDir);

  const cookiesFile = path.join(cfgDir, "cookies.txt");
  const tokensFile = path.join(cfgDir, "tokens.json");
  const expected = `hatch_sess=${cookieValue}\n`;
  let current = null;
  if (fs.existsSync(cookiesFile)) {
    const st = fs.lstatSync(cookiesFile);
    if (!st.isFile() || st.isSymbolicLink()) throw fault("NAMESPACE_UNSAFE");
    current = fs.readFileSync(cookiesFile, "utf8");
  }
  if (current !== expected) {
    writePrivateAtomic(cookiesFile, expected);
    try {
      if (fs.existsSync(tokensFile)) fs.unlinkSync(tokensFile);
    } catch {}
  }
  return { homeDir, tmpDir, cfgDir, cookiesFile };
}

function buildChildEnv({ homeDir, tmpDir, vmId }) {
  const pathParts = ["/opt/muse-cli-venv/bin"];
  if (process.env.PATH) pathParts.push(process.env.PATH);
  else pathParts.push("/usr/local/bin", "/usr/bin", "/bin");
  const env = {
    PATH: pathParts.join(":"),
    HOME: homeDir,
    TMPDIR: tmpDir,
    MUSE_NO_UPDATE_CHECK: "1",
    MUSE_CLI_UI: "plain",
    PYTHONUNBUFFERED: "1",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
  };
  if (vmId && typeof vmId === "string") {
    env.MUSE_VM_ID = vmId;
  }
  for (const k of [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
  ]) {
    if (typeof process.env[k] === "string" && process.env[k].length) {
      env[k] = process.env[k];
    }
  }
  return env;
}

function defaultExecRunner({ bin, args, env, cwd, timeoutMs }) {
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      {
        env,
        cwd,
        timeout: timeoutMs,
        maxBuffer: MAX_BUFFER_BYTES,
        encoding: "utf8",
        killSignal: "SIGKILL",
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({
            exitCode: 0,
            stdout: stdout || "",
            stderr: stderr || "",
            timedOut: false,
            spawnErrorCode: null,
          });
          return;
        }
        const spawnErrorCode =
          typeof error.code === "string" ? error.code : null;
        const timedOut =
          Boolean(error.killed) ||
          error.signal === "SIGKILL" ||
          error.code === "ETIMEDOUT";
        const exitCode = typeof error.code === "number" ? error.code : 1;
        resolve({
          exitCode,
          stdout: stdout || "",
          stderr: stderr || "",
          timedOut,
          spawnErrorCode,
        });
      },
    );
  });
}

function parseCliOutput(stdout) {
  const trimmed = (stdout || "").trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return trimmed;
  }
}

function classifyFailure(res) {
  if (
    res.spawnErrorCode === "ENOENT" ||
    res.spawnErrorCode === "EACCES" ||
    res.spawnErrorCode === "ENOTDIR"
  ) {
    return "MUSE_CLI_UNAVAILABLE";
  }
  const stderr = String(res.stderr || "");
  if (res.timedOut || res.exitCode === 4 || /^timeout:/i.test(stderr.trim())) {
    return "MUSE_CLI_TIMEOUT";
  }
  if (
    res.exitCode === 2 ||
    /auth error:|unauthorized|401|cookies.*expired|no cookies|login expired/i.test(
      stderr,
    )
  ) {
    return "MUSE_AUTH_EXPIRED";
  }
  return "MUSE_CLI_FAILED";
}

function scrubLogStderr(stderr, cookieValue) {
  let out = String(stderr || "").replace(/\s+/g, " ").trim();
  if (cookieValue && cookieValue.length > 4) {
    out = out.split(cookieValue).join("[REDACTED]");
  }
  return out.slice(0, 200);
}

function createMuseCliBridge({
  bin = process.env.MUSE_CLI_BIN || DEFAULT_BIN,
  pythonBin = process.env.MUSE_CLI_PYTHON || DEFAULT_PYTHON_BIN,
  sendScript = DEFAULT_SEND_SCRIPT,
  runtimeRoot,
  maxConcurrent = 2,
  runner = defaultExecRunner,
} = {}) {
  if (!runtimeRoot || typeof runtimeRoot !== "string") {
    throw fault("CONFIG_INVALID");
  }
  let activeCount = 0;
  const waiters = [];
  const accountChains = new Map();

  async function withGlobalSlot(fn) {
    if (activeCount >= maxConcurrent) {
      if (waiters.length >= MAX_QUEUE_LENGTH) throw fault("BUSY");
      await new Promise((resolve) => waiters.push(resolve));
    }
    activeCount++;
    try {
      return await fn();
    } finally {
      activeCount--;
      const next = waiters.shift();
      if (next) next();
    }
  }

  function withAccountLock(accountId, fn) {
    const prev = accountChains.get(accountId) || Promise.resolve();
    const next = prev.then(fn);
    const tail = next
      .catch(() => {})
      .finally(() => {
        if (accountChains.get(accountId) === tail) {
          accountChains.delete(accountId);
        }
      });
    accountChains.set(accountId, tail);
    return next;
  }

  async function execOnce(ctx, args, timeoutMs, binOverride = null) {
    const { homeDir, tmpDir } = syncAccountRuntime(
      runtimeRoot,
      ctx.accountId,
      ctx.cookieValue,
    );
    const env = buildChildEnv({ homeDir, tmpDir, vmId: ctx.vmId });
    const execBin = binOverride || bin;
    const res = await runner({ bin: execBin, args, env, cwd: tmpDir, timeoutMs });
    if (res.exitCode !== 0 || res.spawnErrorCode || res.timedOut) {
      const code = classifyFailure(res);
      console.error(
        JSON.stringify({
          event: "muse_cli_failed",
          accountId: ctx.accountId,
          command: binOverride ? "send" : args[0] || "unknown",
          code,
          exitCode: res.exitCode,
          stderr: scrubLogStderr(res.stderr, ctx.cookieValue),
        }),
      );
      throw fault(code);
    }
    return parseCliOutput(res.stdout);
  }

  async function invoke(getContext, args, { timeoutMs = 30000, binOverride = null } = {}) {
    let ctx = typeof getContext === "function" ? getContext() : getContext;
    if (!ctx || !ctx.accountId) throw fault("ACCOUNT_NOT_FOUND");
    if (!ctx.cookieValue) {
      if (typeof ctx.tryAutoRelogin === "function") {
        let ok = false;
        try {
          ok = Boolean(await ctx.tryAutoRelogin());
        } catch {}
        if (ok && typeof getContext === "function") {
          ctx = getContext();
        }
      }
      if (!ctx?.cookieValue) throw fault("NO_SESSION");
    }

    return withGlobalSlot(() =>
      withAccountLock(ctx.accountId, async () => {
        try {
          return await execOnce(ctx, args, timeoutMs, binOverride);
        } catch (err) {
          if (
            err?.code === "MUSE_AUTH_EXPIRED" &&
            typeof ctx.tryAutoRelogin === "function"
          ) {
            let relogged = false;
            try {
              relogged = Boolean(await ctx.tryAutoRelogin());
            } catch {}
            if (relogged && typeof getContext === "function") {
              const refreshed = getContext();
              if (refreshed?.cookieValue) {
                return await execOnce(refreshed, args, timeoutMs, binOverride);
              }
            }
          }
          throw err;
        }
      }),
    );
  }

  async function threads(getContext, { all = false } = {}) {
    if (typeof all !== "boolean") throw fault("BAD_REQUEST");
    const ctx = typeof getContext === "function" ? getContext() : getContext;
    const args = all ? ["threads", "--all"] : ["threads"];
    const data = await invoke(getContext, args, { timeoutMs: 30000 });
    return {
      ok: true,
      accountId: ctx.accountId,
      threads: Array.isArray(data) ? data : [],
    };
  }

  async function resolveTarget(getContext, { thread, channel }) {
    const cleanThread = typeof thread === "string" ? thread.trim() : thread;
    if (cleanThread !== undefined && cleanThread !== null && cleanThread !== "") {
      if (!validThreadId(cleanThread)) throw fault("BAD_REQUEST");
      return { threadId: cleanThread, channelTitle: null };
    }
    if (channel !== undefined && channel !== null && channel !== "") {
      if (!validChannelName(channel)) throw fault("BAD_REQUEST");
      const list = (await threads(getContext, { all: false })).threads;
      const q = channel.trim().toLowerCase();
      if (q === "main" || q === "主聊天") {
        const main = list.find((t) => t && t.thread === false);
        return { threadId: null, channelTitle: main?.title || "Main" };
      }
      const exact = list.filter(
        (t) =>
          t &&
          typeof t.title === "string" &&
          t.title.trim().toLowerCase() === q,
      );
      if (exact.length === 1) {
        const m = exact[0];
        return {
          threadId: m.thread === false ? null : m.session_id || null,
          channelTitle: m.title || null,
        };
      }
      if (exact.length > 1) throw fault("CHANNEL_AMBIGUOUS");
      const partial = list.filter(
        (t) =>
          t &&
          typeof t.title === "string" &&
          t.title.trim().toLowerCase().includes(q),
      );
      if (partial.length === 1) {
        const m = partial[0];
        return {
          threadId: m.thread === false ? null : m.session_id || null,
          channelTitle: m.title || null,
        };
      }
      if (partial.length > 1) throw fault("CHANNEL_AMBIGUOUS");
      throw fault("CHANNEL_NOT_FOUND");
    }
    return { threadId: null, channelTitle: null };
  }

  async function send(getContext, { text, thread, channel, wait = 0 } = {}) {
    if (
      typeof text !== "string" ||
      !text.trim().length ||
      Buffer.byteLength(text, "utf8") > MAX_TEXT_BYTES ||
      text.includes("\0")
    ) {
      throw fault("BAD_REQUEST");
    }
    if (!Number.isInteger(wait) || wait < 0 || wait > MAX_WAIT_SECONDS) {
      throw fault("BAD_REQUEST");
    }
    const ctx = typeof getContext === "function" ? getContext() : getContext;
    const target = await resolveTarget(getContext, { thread, channel });
    const useReliableSender =
      runner === defaultExecRunner &&
      typeof pythonBin === "string" &&
      typeof sendScript === "string" &&
      fs.existsSync(pythonBin) &&
      fs.existsSync(sendScript);
    const args = useReliableSender ? [sendScript] : ["send"];
    if (target.threadId) args.push("--thread", target.threadId);
    args.push("--wait", String(wait), "--", text);
    const timeoutMs = Math.min(72000, Math.max(30000, (wait + 20) * 1000));
    const data = await invoke(getContext, args, {
      timeoutMs,
      binOverride: useReliableSender ? pythonBin : null,
    });
    const reply = data && typeof data === "object" && data.reply ? data.reply : null;
    return {
      ok: true,
      accountId: ctx.accountId,
      thread: target.threadId,
      channelTitle: target.channelTitle,
      sent: Boolean(data && typeof data === "object" ? data.sent : true),
      delivered: Boolean(
        data && typeof data === "object" && "delivered" in data
          ? data.delivered
          : data && typeof data === "object"
            ? data.sent
            : true,
      ),
      ...(data && typeof data === "object" && Number.isFinite(data.user_seq)
        ? { userSeq: data.user_seq }
        : {}),
      stream: data && typeof data === "object" ? data.stream ?? null : null,
      reply,
      replyText: typeof reply?.text === "string" ? reply.text : "",
      ...(data && typeof data === "object" && typeof data.note === "string"
        ? { note: data.note }
        : {}),
    };
  }

  async function history(getContext, { thread, channel, limit = 10 } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_HISTORY_LIMIT) {
      throw fault("BAD_REQUEST");
    }
    const ctx = typeof getContext === "function" ? getContext() : getContext;
    const target = await resolveTarget(getContext, { thread, channel });
    const args = ["history", "--limit", String(limit)];
    if (target.threadId) args.push("--thread", target.threadId);
    const data = await invoke(getContext, args, { timeoutMs: 30000 });
    return {
      ok: true,
      accountId: ctx.accountId,
      thread: target.threadId,
      channelTitle: target.channelTitle,
      messages: Array.isArray(data) ? data : [],
    };
  }

  async function cli(getContext, { command, args = [] } = {}) {
    if (typeof command !== "string" || !ALLOWED_CLI_COMMANDS.has(command)) {
      throw fault("CLI_COMMAND_FORBIDDEN");
    }
    if (!Array.isArray(args) || args.length > MAX_CLI_ARGS) {
      throw fault("BAD_REQUEST");
    }
    for (const a of args) {
      if (
        typeof a !== "string" ||
        Buffer.byteLength(a, "utf8") > MAX_TEXT_BYTES ||
        a.includes("\0")
      ) {
        throw fault("BAD_REQUEST");
      }
      if (isForbiddenFlag(a)) {
        throw fault("CLI_COMMAND_FORBIDDEN");
      }
    }
    const ctx = typeof getContext === "function" ? getContext() : getContext;
    const data = await invoke(getContext, [command, ...args], {
      timeoutMs: 65000,
    });
    return {
      ok: true,
      accountId: ctx.accountId,
      command,
      data,
    };
  }

  // Scheduled polls must never wait behind chat jobs or enter automatic login.
  async function autoWake(ctx) {
    if (!ctx?.accountId || !ctx.vmId || !ctx.cookieValue) throw fault("NO_SESSION");
    if (activeCount >= maxConcurrent || accountChains.has(ctx.accountId)) throw fault("BUSY");
    return withGlobalSlot(() => withAccountLock(ctx.accountId, async () => {
      const data = await execOnce(ctx, ["wake"], 18000);
      return Number.isInteger(data?.status) && data.status >= 200 && data.status < 300 &&
        data.body?.ok !== false && data.body?.success !== false;
    }));
  }

  return {
    autoWake,
    threads,
    send,
    history,
    cli,
    syncAccountRuntime: (accountId, cookieValue) =>
      syncAccountRuntime(runtimeRoot, accountId, cookieValue),
  };
}

module.exports = {
  createMuseCliBridge,
  ALLOWED_CLI_COMMANDS,
  DEFAULT_BIN,
};
