"use strict";
const http = require("node:http"),
  fs = require("node:fs"),
  path = require("node:path");
const { AdminAuth, AdminSessionStore } = require("./admin-auth.cjs");
const { AdminPassword, SETUP_MIN_PASSWORD_LENGTH } = require("./admin-password.cjs");
const { AgentAuth, loadTokenFile } = require("./agent-auth.cjs");
const { fault, readJSON } = require("./state.cjs");
const STRICT_COOKIE = "__Host-muse_admin";
const FLEX_COOKIE = "muse_admin";
const securityHeaders = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};
const assets = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
};
function parseOrigin(origin) {
  let u;
  try {
    u = new URL(origin);
  } catch {
    throw fault("ADMIN_CONFIG_INVALID");
  }
  if (
    u.protocol !== "https:" ||
    u.hostname.includes("*") ||
    u.origin !== origin ||
    u.username ||
    u.password ||
    u.search ||
    u.hash
  )
    throw fault("ADMIN_CONFIG_INVALID");
  return u;
}
function validatedOrigins(origin, origins) {
  if (origins === undefined) return [parseOrigin(origin)];
  if (origin !== undefined || !Array.isArray(origins) ||
      origins.length < 1 || origins.length > 4 ||
      new Set(origins).size !== origins.length)
    throw fault("ADMIN_CONFIG_INVALID");
  return origins.map(parseOrigin);
}
function validFlexibleHost(host) {
  if (typeof host !== "string" || !host.length || host.length > 255) return false;
  if (!/^[a-z0-9.\[\]:-]+$/i.test(host) || host.includes("..")) return false;
  try {
    const u = new URL(`http://${host}`);
    return u.host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}
function matchesFlexibleOrigin(originHeader, hostHeader) {
  if (typeof originHeader !== "string" || typeof hostHeader !== "string") return false;
  let u;
  try {
    u = new URL(originHeader);
  } catch {
    return false;
  }
  if (!["http:", "https:"].includes(u.protocol)) return false;
  if (u.origin !== originHeader || u.username || u.password || u.search || u.hash) return false;
  return u.host.toLowerCase() === hostHeader.toLowerCase();
}
function adminEnvironment(env = process.env) {
  if (
    env.MUSE_ADMIN_ENABLED === undefined ||
    env.MUSE_ADMIN_ENABLED === "false"
  )
    return null;
  if (env.MUSE_ADMIN_ENABLED !== "true") throw fault("ADMIN_CONFIG_INVALID");
  const flexibleOrigins =
    env.MUSE_ADMIN_ORIGIN === undefined &&
    (env.MUSE_ADMIN_ORIGINS === undefined || env.MUSE_ADMIN_ORIGINS.trim() === "" || env.MUSE_ADMIN_ORIGINS.trim().toLowerCase() === "auto");
  let origins;
  if (!flexibleOrigins) {
    if (env.MUSE_ADMIN_ORIGINS !== undefined) {
      try { origins = JSON.parse(env.MUSE_ADMIN_ORIGINS); }
      catch { throw fault("ADMIN_CONFIG_INVALID"); }
    }
    validatedOrigins(env.MUSE_ADMIN_ORIGIN, origins);
  }
  const port = Number(env.MUSE_ADMIN_PORT || 8789);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw fault("ADMIN_CONFIG_INVALID");
  const dataDir = env.MUSE_DATA_DIR || "/app/data";
  const secretsDir = env.MUSE_SECRETS_DIR || "/app/secrets";
  const legacyAuthFile = path.join(secretsDir, "admin-auth.json");
  const authFile =
    env.MUSE_ADMIN_AUTH_FILE ||
    (fs.existsSync(legacyAuthFile) ? legacyAuthFile : path.join(dataDir, "admin-auth.json"));
  const allowSetup =
    env.MUSE_ADMIN_ALLOW_SETUP === "true" ||
    (flexibleOrigins && env.MUSE_ADMIN_ALLOW_SETUP !== "false");
  const authExists = fs.existsSync(authFile);
  if (!authExists && !allowSetup) readJSON(authFile);
  const sessionsFile = env.MUSE_ADMIN_SESSIONS_FILE || path.join(dataDir, "admin-sessions.json");
  const dataAgentToken = path.join(dataDir, "agent-api-token.json");
  const secretAgentToken = path.join(secretsDir, "agent-api-token.json");
  const agentTokenFile =
    env.MUSE_AGENT_TOKEN_FILE ||
    (fs.existsSync(dataAgentToken) ? dataAgentToken : fs.existsSync(secretAgentToken) ? secretAgentToken : undefined);
  const sessionTtlMs = env.MUSE_ADMIN_SESSION_TTL_MS ? Number(env.MUSE_ADMIN_SESSION_TTL_MS) : undefined;
  return {
    ...(flexibleOrigins ? { flexibleOrigins: true } : origins === undefined ? { origin: env.MUSE_ADMIN_ORIGIN } : { origins }),
    host: env.MUSE_ADMIN_HOST || "127.0.0.1",
    port,
    authFile,
    sessionsFile,
    ...(agentTokenFile ? { agentTokenFile } : {}),
    ...(Number.isSafeInteger(sessionTtlMs) && sessionTtlMs >= 60000 ? { sessionTtlMs } : {}),
    ...(authExists ? { auth: readJSON(authFile) } : { auth: null, allowSetup: true }),
  };
}
function body(req, timeoutMs) {
  return new Promise((resolve, reject) => {
    let size = 0,
      parts = [],
      done = false;
    const finish = (err, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      req.off("data", data);
      req.off("end", end);
      req.off("aborted", abort);
      req.off("error", abort);
      parts = [];
      if (err) {
        req.resume();
        reject(err);
      } else resolve(value);
    };
    const timer = setTimeout(() => finish(fault("BODY_TIMEOUT")), timeoutMs);
    const abort = () => finish(fault("BAD_REQUEST"));
    const data = (b) => {
      size += b.length;
      if (size > 65536) finish(fault("BODY_LIMIT"));
      else parts.push(b);
    };
    const end = () => {
      try {
        const text = Buffer.concat(parts).toString("utf8");
        const value = text ? JSON.parse(text) : {};
        if (!value || typeof value !== "object" || Array.isArray(value))
          throw 0;
        finish(null, value);
      } catch {
        finish(fault("BAD_REQUEST"));
      }
    };
    req.on("data", data);
    req.on("end", end);
    req.on("aborted", abort);
    req.on("error", abort);
    if (Number(req.headers["content-length"]) > 65536)
      finish(fault("BODY_LIMIT"));
  });
}
function sessionId(req, cookieName) {
  const values = (req.headers.cookie || "")
    .split(";")
    .map((x) => x.trim())
    .filter((x) => x.startsWith(cookieName + "="));
  if (values.length !== 1) return "";
  const id = values[0].slice(cookieName.length + 1);
  return /^[a-f0-9]{64}$/.test(id) ? id : "";
}
function shape(value, keys) {
  if (Object.keys(value).some((k) => !keys.includes(k)))
    throw fault("BAD_REQUEST");
}
async function createAdmin({
  origin,
  origins,
  flexibleOrigins = false,
  allowSetup = false,
  host = "127.0.0.1",
  port = 8789,
  auth: material,
  authFile,
  sessionsFile,
  agentAuth,
  agentTokenFile,
  agent,
  controller,
  operations,
  accounts,
  clock,
  sessionTtlMs,
  bodyTimeoutMs = 5000,
}) {
  const configured = flexibleOrigins ? [] : validatedOrigins(origin, origins);
  const cookieName = flexibleOrigins ? FLEX_COOKIE : STRICT_COOKIE;
  const limiter = { inflight: 0 };
  const sessionStore = sessionsFile ? new AdminSessionStore(sessionsFile) : null;
  const resolvedAgentMaterial = agentAuth || (agentTokenFile ? loadTokenFile(agentTokenFile) : null);
  const agentVerifier = resolvedAgentMaterial ? new AgentAuth(resolvedAgentMaterial, { clock }) : null;
  let currentMaterial = material;
  const authorities = new Map(configured.map(url => [url.host, {
    origin: url.origin,
    auth: new AdminAuth(currentMaterial, { clock, sessionTtlMs, limiter,
      sessionStore,
      authorityKey: url.host,
      allowSetup,
      maxSessions: Math.floor(128 / configured.length),
      maxFailures: Math.floor(256 / configured.length) }),
    controlTimes: [],
  }]));
  // Validate material eagerly in flexibleOrigins mode when setup is not enabled.
  if (flexibleOrigins && !(currentMaterial === null && allowSetup)) {
    new AdminAuth(currentMaterial, { clock, sessionTtlMs, limiter });
  }
  function resolveScope(hostHeader) {
    if (!flexibleOrigins) return authorities.get(hostHeader);
    if (!validFlexibleHost(hostHeader)) return null;
    const key = hostHeader.toLowerCase();
    let scope = authorities.get(key);
    if (!scope) {
      if (authorities.size >= 16) return null;
      scope = {
        origin: null,
        auth: new AdminAuth(currentMaterial, {
          clock,
          sessionTtlMs,
          limiter,
          sessionStore,
          authorityKey: key,
          allowSetup: currentMaterial === null && allowSetup,
          maxSessions: 32,
          maxFailures: 64,
        }),
        controlTimes: [],
      };
      authorities.set(key, scope);
    }
    return scope;
  }
  const password = new AdminPassword(authFile, authorities, limiter, (replacement) => {
    currentMaterial = replacement;
  });
  const now = clock || Date.now;
  const actions = ["pause", "resume", "observe", "approve", "policy_once", "policy_retry", "reset-login-breaker", "check", "archive", "test-notification", "notifications_on", "notifications_off", "clear-alert-history", "auto_relogin_on", "auto_relogin_off", "vm_wake_on", "vm_wake_off"];
  const accountActions = [...actions, "enable", "disable", "restore"];
  function controlBudget(scope, emergency) {
    scope.controlTimes = scope.controlTimes.filter(at => now() - at < 60000);
    // No user-supplied account ID ever becomes a rate-limiter map key.
    if (emergency) return;
    if (scope.controlTimes.length >= 60) throw fault("RATE_LIMIT");
    scope.controlTimes.push(now());
  }
  // Preload only fixed assets; missing assets are a startup error, not a partial UI.
  const staticFiles = new Map(
    Object.entries(assets).map(([url, [file, type]]) => [
      url,
      {
        type,
        content: fs.readFileSync(path.join(__dirname, "../public", file)),
      },
    ]),
  );
  const server = http.createServer(
    { maxHeaderSize: 8192, requestTimeout: 10000, headersTimeout: 10000 },
    async (req, res) => {
      let forceClose = false;
      const send = (status, value, extra = {}) => {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(status, {
          ...securityHeaders,
          "Content-Type": "application/json; charset=utf-8",
          ...extra,
          ...(forceClose ? { Connection: "close" } : {}),
        });
        res.end(JSON.stringify(value));
      };
      try {
        let hosts = 0, originHeaders = 0;
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          const name = req.rawHeaders[i].toLowerCase();
          if (name === "host") hosts++;
          if (name === "origin") originHeaders++;
        }
        const scope = resolveScope(req.headers.host);
        const validOrigin = !originHeaders
          ? true
          : flexibleOrigins
            ? matchesFlexibleOrigin(req.headers.origin, req.headers.host)
            : req.headers.origin === scope?.origin;
        if (hosts !== 1 || originHeaders > 1 || !scope || !validOrigin)
          throw fault("FORBIDDEN");
        const { auth } = scope;
        const credentialEpoch = auth.epoch;
        const useSecureCookie = !flexibleOrigins ||
          (typeof req.headers.origin === "string" && req.headers.origin.startsWith("https://")) ||
          String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase() === "https";
        const buildCookieHeader = (val, maxAge) =>
          `${cookieName}=${val}; Path=/; ${useSecureCookie ? "Secure; " : ""}HttpOnly; SameSite=Strict; Max-Age=${maxAge}`;
        if (
          !req.url.startsWith("/") ||
          req.url.includes("?") ||
          req.url.includes("#")
        )
          throw fault("BAD_REQUEST");
        if (req.method === "GET" && staticFiles.has(req.url)) {
          const asset = staticFiles.get(req.url);
          res.writeHead(200, {
            ...securityHeaders,
            "Content-Type": asset.type,
          });
          res.end(asset.content);
          return;
        }
        if (req.url.startsWith("/api/agent/")) {
          if (!agentVerifier || !agent) {
            send(404, { error: "NOT_FOUND" });
            return;
          }
          agentVerifier.verify(req.headers.authorization, req.socket.remoteAddress || "unknown");
          if (req.method === "GET") {
            if (req.url === "/api/agent/accounts" && agent.listAccounts) {
              agentVerifier.budget("read");
              send(200, agent.listAccounts());
              return;
            }
            if (req.url === "/api/agent/cookie-status" && !agent.listAccounts && agent.cookieStatus) {
              agentVerifier.budget("read");
              send(200, agent.cookieStatus());
              return;
            }
            const statusMatch = agent.listAccounts && /^\/api\/agent\/accounts\/(default|[a-f0-9]{32})\/cookie-status$/.exec(req.url);
            if (statusMatch && agent.cookieStatus) {
              agentVerifier.budget("read");
              send(200, agent.cookieStatus(statusMatch[1]));
              return;
            }
            if (req.url === "/api/agent/muse/threads" && agent.museThreads) {
              agentVerifier.budget("read");
              const out = agent.listAccounts
                ? await agent.museThreads(null, { all: false })
                : await agent.museThreads({ all: false });
              send(200, out);
              return;
            }
            const museThreadsMatch = agent.listAccounts && /^\/api\/agent\/accounts\/(default|[a-f0-9]{32})\/muse\/threads$/.exec(req.url);
            if (museThreadsMatch && agent.museThreads) {
              agentVerifier.budget("read");
              send(200, await agent.museThreads(museThreadsMatch[1], { all: false }));
              return;
            }
            send(404, { error: "NOT_FOUND" });
            return;
          }
          if (req.method !== "POST") {
            send(404, { error: "NOT_FOUND" });
            return;
          }
          const multiPost = agent.listAccounts && /^\/api\/agent\/accounts\/(default|[a-f0-9]{32})\/(cookie-check|cookie-renew|password-relogin)$/.exec(req.url);
          const singlePost = !agent.listAccounts && /^\/api\/agent\/(cookie-check|cookie-renew|password-relogin)$/.exec(req.url);
          const multiMusePost = agent.listAccounts && /^\/api\/agent\/accounts\/(default|[a-f0-9]{32})\/muse\/(threads|send|history|cli)$/.exec(req.url);
          const shortMusePost = /^\/api\/agent\/muse\/(threads|send|history|cli)$/.exec(req.url);
          if (!multiPost && !singlePost && !multiMusePost && !shortMusePost) {
            send(404, { error: "NOT_FOUND" });
            return;
          }
          if (
            !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"] || "") ||
            req.headers["content-encoding"]
          ) {
            throw fault("CONTENT_TYPE");
          }
          let input;
          try {
            input = await body(req, bodyTimeoutMs);
          } catch (e) {
            if (multiMusePost || shortMusePost) {
              console.error(
                JSON.stringify({
                  event: "agent_muse_bad_body",
                  url: req.url,
                  code: e?.code || "BAD_REQUEST",
                  contentType: req.headers["content-type"] || null,
                  contentLength: req.headers["content-length"] || null,
                }),
              );
            }
            throw e;
          }
          if (multiMusePost || shortMusePost) {
            const museKind = multiMusePost ? multiMusePost[2] : shortMusePost[1];
            const museTargetId = multiMusePost ? multiMusePost[1] : null;
            const badMuseReq = (reason) => {
              console.error(
                JSON.stringify({
                  event: "agent_muse_bad_request",
                  kind: museKind,
                  reason,
                  keys: Object.keys(input),
                  types: Object.fromEntries(
                    Object.entries(input).map(([k, v]) => [k, v === null ? "null" : Array.isArray(v) ? "array" : typeof v]),
                  ),
                }),
              );
              throw fault("BAD_REQUEST");
            };
            const coerceInt = (val, fallback) => {
              if (val === undefined || val === null || val === "") return fallback;
              if (typeof val === "number" && Number.isInteger(val)) return val;
              if (typeof val === "string" && /^\s*\d+\s*$/.test(val)) return Number(val.trim());
              return NaN;
            };
            const coerceBool = (val, fallback) => {
              if (val === undefined || val === null || val === "") return fallback;
              if (typeof val === "boolean") return val;
              if (typeof val === "string") {
                const s = val.trim().toLowerCase();
                if (s === "true" || s === "1") return true;
                if (s === "false" || s === "0") return false;
              }
              return null;
            };
            if (museKind === "threads") {
              if (!agent.museThreads) { send(404, { error: "NOT_FOUND" }); return; }
              if (Object.keys(input).some((k) => !["all"].includes(k))) badMuseReq("extra_key");
              const all = coerceBool(input.all, false);
              if (all === null) badMuseReq("invalid_all");
              agentVerifier.budget("read");
              const out = agent.listAccounts
                ? await agent.museThreads(museTargetId, { all })
                : await agent.museThreads({ all });
              send(200, out);
              return;
            }
            if (museKind === "history") {
              if (!agent.museHistory) { send(404, { error: "NOT_FOUND" }); return; }
              if (Object.keys(input).some((k) => !["thread", "channel", "limit"].includes(k))) badMuseReq("extra_key");
              if (input.thread !== undefined && input.thread !== null && typeof input.thread !== "string") badMuseReq("invalid_thread");
              if (input.channel !== undefined && input.channel !== null && typeof input.channel !== "string") badMuseReq("invalid_channel");
              const limit = coerceInt(input.limit, 10);
              if (!Number.isInteger(limit)) badMuseReq("invalid_limit");
              agentVerifier.budget("read");
              const payload = { thread: input.thread, channel: input.channel, limit };
              const out = agent.listAccounts
                ? await agent.museHistory(museTargetId, payload)
                : await agent.museHistory(payload);
              send(200, out);
              return;
            }
            if (museKind === "send") {
              if (!agent.museSend) { send(404, { error: "NOT_FOUND" }); return; }
              if (Object.keys(input).some((k) => !["text", "message", "thread", "channel", "wait"].includes(k))) badMuseReq("extra_key");
              const rawText = input.text !== undefined ? input.text : input.message;
              const text = typeof rawText === "number" ? String(rawText) : rawText;
              if (typeof text !== "string" || !text.trim().length) badMuseReq("invalid_text");
              if (input.thread !== undefined && input.thread !== null && typeof input.thread !== "string") badMuseReq("invalid_thread");
              if (input.channel !== undefined && input.channel !== null && typeof input.channel !== "string") badMuseReq("invalid_channel");
              const wait = coerceInt(input.wait, 0);
              if (!Number.isInteger(wait)) badMuseReq("invalid_wait");
              agentVerifier.budget("write");
              const payload = { text, thread: input.thread, channel: input.channel, wait };
              const out = agent.listAccounts
                ? await agent.museSend(museTargetId, payload)
                : await agent.museSend(payload);
              send(200, out);
              return;
            }
            if (!agent.museCli) { send(404, { error: "NOT_FOUND" }); return; }
            if (Object.keys(input).some((k) => !["command", "args"].includes(k))) badMuseReq("extra_key");
            if (typeof input.command !== "string") badMuseReq("invalid_command");
            if (input.args !== undefined && !Array.isArray(input.args)) badMuseReq("invalid_args");
            agentVerifier.budget("write");
            const out = agent.listAccounts
              ? await agent.museCli(museTargetId, input)
              : await agent.museCli(input);
            send(200, out);
            return;
          }
          agentVerifier.budget("write");
          const actionKind = multiPost ? multiPost[2] : singlePost[1];
          const targetId = multiPost ? multiPost[1] : null;
          if (actionKind === "cookie-check") {
            shape(input, []);
            const out = targetId ? await agent.cookieCheck(targetId) : await agent.cookieCheck();
            send(200, out);
            return;
          }
          if (actionKind === "password-relogin") {
            shape(input, ["email", "password", "save", "autoRelogin", "useSaved", "mode", "resume", "enableIfDisabled"]);
            if (input.email !== undefined && typeof input.email !== "string") throw fault("BAD_REQUEST");
            if (input.password !== undefined && typeof input.password !== "string") throw fault("BAD_REQUEST");
            if (input.save !== undefined && typeof input.save !== "boolean") throw fault("BAD_REQUEST");
            if (input.autoRelogin !== undefined && typeof input.autoRelogin !== "boolean") throw fault("BAD_REQUEST");
            if (input.useSaved !== undefined && typeof input.useSaved !== "boolean") throw fault("BAD_REQUEST");
            if (input.mode !== undefined && typeof input.mode !== "string") throw fault("BAD_REQUEST");
            if (input.resume !== undefined && typeof input.resume !== "boolean") throw fault("BAD_REQUEST");
            if (input.enableIfDisabled !== undefined && typeof input.enableIfDisabled !== "boolean") throw fault("BAD_REQUEST");
            const out = targetId
              ? await agent.passwordRelogin(targetId, input)
              : await agent.passwordRelogin(input);
            send(200, out);
            return;
          }
          shape(input, ["cookie", "mode", "resume", "enableIfDisabled"]);
          if (typeof input.cookie !== "string") throw fault("BAD_REQUEST");
          if (input.mode !== undefined && typeof input.mode !== "string") throw fault("BAD_REQUEST");
          if (input.resume !== undefined && typeof input.resume !== "boolean") throw fault("BAD_REQUEST");
          if (input.enableIfDisabled !== undefined && typeof input.enableIfDisabled !== "boolean") throw fault("BAD_REQUEST");
          const out = targetId
            ? await agent.renewCookie(targetId, input)
            : await agent.renewCookie(input);
          send(200, out);
          return;
        }
        if (req.method === "GET" && req.url === "/api/setup/status") {
          send(200, { setupRequired: auth.setupRequired, minPasswordLength: SETUP_MIN_PASSWORD_LENGTH });
          return;
        }
        const id = sessionId(req, cookieName),
          session = auth.get(id);
        const cookieMaxAge = Math.max(1, Math.floor(auth.ttl / 1000));
        const slideCookie = () => {
          if (!session?.cookieNeedsRefresh) return {};
          session.cookieNeedsRefresh = false;
          return { "Set-Cookie": buildCookieHeader(id, cookieMaxAge) };
        };
        if (req.method === "GET" && req.url === "/api/status") {
          if (auth.setupRequired) {
            send(401, { error: "SETUP_REQUIRED", setupRequired: true, minPasswordLength: SETUP_MIN_PASSWORD_LENGTH });
            return;
          }
          if (!session) throw fault("UNAUTHORIZED");
          send(200, { ...controller.status(), csrfToken: session.csrf, passwordChangeAvailable: password.available }, slideCookie());
          return;
        }
        if (accounts && req.method === "GET" && req.url === "/api/accounts") {
          if (auth.setupRequired) throw fault("SETUP_REQUIRED");
          if (!session) throw fault("UNAUTHORIZED");
          send(200, accounts.snapshot(), slideCookie());
          return;
        }
        if (req.method === "GET" && req.url === "/api/ops") {
          if (auth.setupRequired) throw fault("SETUP_REQUIRED");
          if (!session) throw fault("UNAUTHORIZED");
          if (!operations) throw fault("NOT_READY");
          send(200, operations.snapshot(), slideCookie());
          return;
        }
        const accountRoute = accounts && /^\/api\/accounts\/(default|[a-f0-9]{32})\/(session|check|select-vm|finish|label|control|remove|credentials-login|credentials-clear)$/.exec(req.url);
        const accountCreate = accounts && req.url === "/api/accounts";
        if (
          req.method !== "POST" ||
          (!accountRoute && !accountCreate && ![
            "/api/setup",
            "/api/login",
            "/api/logout",
            "/api/admin/password",
            "/api/session",
            "/api/check",
            "/api/select-vm",
            "/api/finish",
            "/api/credentials-login",
            "/api/credentials-clear",
            "/api/ops/control",
          ].includes(req.url))
        ) {
          send(404, { error: "NOT_FOUND" });
          return;
        }
        const postOriginOk = flexibleOrigins
          ? matchesFlexibleOrigin(req.headers.origin, req.headers.host)
          : req.headers.origin === scope.origin;
        if (!postOriginOk) throw fault("FORBIDDEN");
        if (
          !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(
            req.headers["content-type"] || "",
          ) ||
          req.headers["content-encoding"]
        )
          throw fault("CONTENT_TYPE");
        if (req.url === "/api/setup") {
          if (!auth.setupRequired) throw fault("SETUP_ALREADY_COMPLETED");
          const input = await body(req, bodyTimeoutMs);
          shape(input, ["password", "confirmPassword"]);
          if (Object.keys(input).length !== 2) throw fault("BAD_REQUEST");
          await password.setup(input);
          const created = auth.createSession();
          send(200, { ok: true }, { "Set-Cookie": buildCookieHeader(created.id, cookieMaxAge) });
          return;
        }
        if (auth.setupRequired) throw fault("SETUP_REQUIRED");
        if (req.url !== "/api/login") {
          if (!session) throw fault("UNAUTHORIZED");
          if (req.headers["x-csrf-token"] !== session.csrf)
            throw fault("FORBIDDEN");
        }
        const input = await body(req, bodyTimeoutMs);
        if (credentialEpoch !== auth.epoch) throw fault("UNAUTHORIZED");
        // Expiry and logout can race a slow request body. Recheck before action.
        if (req.url !== "/api/login" && auth.get(id) !== session)
          throw fault("UNAUTHORIZED");
        if (req.url === "/api/login") {
          shape(input, ["password"]);
          const created = await auth.login(
            input.password,
            req.socket.remoteAddress || "unknown",
            credentialEpoch,
          );
          auth.logout(id);
          send(
            200,
            { ok: true },
            {
              "Set-Cookie": buildCookieHeader(created.id, cookieMaxAge),
            },
          );
          return;
        }
        if (req.url === "/api/admin/password") {
          shape(input, ["currentPassword", "newPassword", "confirmPassword"]);
          if (Object.keys(input).length !== 3) throw fault("BAD_REQUEST");
          await password.change(auth, id, session, input, req.socket.remoteAddress || "unknown");
          send(200, { ok: true, reauthenticate: true }, {
            "Set-Cookie": buildCookieHeader("", 0),
          });
          return;
        }
        if (req.url === "/api/logout") {
          shape(input, []);
          auth.logout(id);
          send(
            200,
            { ok: true },
            {
              "Set-Cookie": buildCookieHeader("", 0),
            },
          );
          return;
        }
        if (req.url === "/api/ops/control") {
          shape(input, ["action"]);
          if (Object.keys(input).length !== 1 || !(accounts ? ["pause", "resume", "notifications_on", "notifications_off"] : actions).includes(input.action)) throw fault("BAD_REQUEST");
          if (!operations) throw fault("NOT_READY");
          controlBudget(scope, input.action === "pause");
          const ops = await operations.control(input.action);
          send(200, {ok:true, ops}, slideCookie());
          return;
        }
        if (accountCreate || accountRoute) {
          const accountId = accountRoute?.[1];
          const route = accountCreate ? "create" : accountRoute[2];
          if (route === "credentials-login") {
            shape(input, ["email", "password", "save", "autoRelogin", "useSaved"]);
            if (input.email !== undefined && typeof input.email !== "string") throw fault("BAD_REQUEST");
            if (input.password !== undefined && typeof input.password !== "string") throw fault("BAD_REQUEST");
            if (input.save !== undefined && typeof input.save !== "boolean") throw fault("BAD_REQUEST");
            if (input.autoRelogin !== undefined && typeof input.autoRelogin !== "boolean") throw fault("BAD_REQUEST");
            if (input.useSaved !== undefined && typeof input.useSaved !== "boolean") throw fault("BAD_REQUEST");
            controlBudget(scope, false);
            const loginRes = await accounts.credentialsLogin(accountId, input);
            send(200, { ok: true, autoBound: Boolean(loginRes?.autoBound), previousMode: loginRes?.previousMode || "observe", accounts: accounts.snapshot() });
            return;
          }
          if (route === "credentials-clear") {
            shape(input, []);
            controlBudget(scope, false);
            await accounts.credentialsClear(accountId);
            send(200, { ok: true, accounts: accounts.snapshot() });
            return;
          }
          const fields = { create: ["label"], session: ["cookie"], check: input.wakeRevision === undefined ? [] : ["wakeRevision"],
            "select-vm": ["vmId", "revision"], finish: [], label: ["label"],
            control: ["action"], remove: [] }[route];
          shape(input, fields);
          for (const key of fields) {
            if (["revision", "wakeRevision"].includes(key) ? !Number.isSafeInteger(input[key]) : typeof input[key] !== "string")
              throw fault("BAD_REQUEST");
          }
          if (route === "control" && !accountActions.includes(input.action))
            throw fault("BAD_REQUEST");
          controlBudget(scope, route === "control" && input.action === "pause");
          let created;
          switch (route) {
            case "create": created = await accounts.create(input.label); break;
            case "session": await accounts.save(accountId, input.cookie); break;
            case "check":
              if (input.wakeRevision === undefined) await accounts.check(accountId);
              else await accounts.check(accountId, input.wakeRevision);
              break;
            case "select-vm": await accounts.select(accountId, input.vmId, input.revision); break;
            case "finish": await accounts.finish(accountId); break;
            case "label": await accounts.rename(accountId, input.label); break;
            case "control": await accounts.control(accountId, input.action); break;
            case "remove": await accounts.remove(accountId); break;
          }
          send(200, { ok: true, ...(accountCreate ? {accountId: created.id} : {}), accounts: accounts.snapshot() });
          return;
        }
        let result;
        if (req.url === "/api/session") {
          shape(input, ["cookie"]);
          result = await controller.save(input.cookie);
        }
        if (req.url === "/api/select-vm") {
          shape(input, ["vmId", "revision"]);
          if (
            typeof input.vmId !== "string" ||
            !Number.isSafeInteger(input.revision)
          )
            throw fault("BAD_REQUEST");
          result = await controller.select(input.vmId, input.revision);
        }
        if (req.url === "/api/check") {
          shape(input, ["wakeRevision"]);
          if (input.wakeRevision !== undefined && !Number.isSafeInteger(input.wakeRevision)) throw fault("BAD_REQUEST");
          result = await controller.check(input.wakeRevision);
        }
        if (req.url === "/api/finish") {
          shape(input, []);
          result = await controller.finish();
        }
        if (req.url === "/api/credentials-login") {
          shape(input, ["email", "password", "save", "autoRelogin", "useSaved"]);
          if (input.email !== undefined && typeof input.email !== "string") throw fault("BAD_REQUEST");
          if (input.password !== undefined && typeof input.password !== "string") throw fault("BAD_REQUEST");
          if (input.save !== undefined && typeof input.save !== "boolean") throw fault("BAD_REQUEST");
          if (input.autoRelogin !== undefined && typeof input.autoRelogin !== "boolean") throw fault("BAD_REQUEST");
          if (input.useSaved !== undefined && typeof input.useSaved !== "boolean") throw fault("BAD_REQUEST");
          if (typeof controller.credentialsLogin !== "function") throw fault("NOT_READY");
          controlBudget(scope, false);
          const loginRes = await controller.credentialsLogin(input);
          send(200, { ok: true, autoBound: Boolean(loginRes?.autoBound), previousMode: loginRes?.previousMode || "observe", onboarding: loginRes.onboarding, ops: loginRes.ops });
          return;
        }
        if (req.url === "/api/credentials-clear") {
          shape(input, []);
          if (typeof controller.credentialsClear !== "function") throw fault("NOT_READY");
          controlBudget(scope, false);
          const cleared = await controller.credentialsClear();
          send(200, { ok: true, ops: cleared.ops });
          return;
        }
        send(200, { ...result, csrfToken: session.csrf });
      } catch (e) {
        const codes = {
          UNAUTHORIZED: 401,
          SETUP_REQUIRED: 503,
          SETUP_ALREADY_COMPLETED: 409,
          SETUP_PASSWORD_INVALID: 400,
          CURRENT_PASSWORD_INVALID: 403,
          PASSWORD_CONFIRM_MISMATCH: 400,
          PASSWORD_INVALID: 400,
          PASSWORD_UNCHANGED: 400,
          PASSWORD_CHANGE_BUSY: 409,
          PASSWORD_CHANGE_UNAVAILABLE: 503,
          ADMIN_AUTH_WRITE_FAILED: 503,
          FORBIDDEN: 403,
          BAD_REQUEST: 400,
          CONTENT_TYPE: 415,
          BODY_LIMIT: 413,
          BODY_TIMEOUT: 408,
          RATE_LIMIT: 429,
          COOKIES_INVALID: 400,
          BUSY: 409,
          STALE_REVISION: 409,
          VM_NOT_DISCOVERED: 409,
          NO_SESSION: 409,
          OBSERVE_PAUSE_REQUIRED: 409,
          CHECK_SELECTED_VM_REQUIRED: 409,
          COOKIE_CHECK_FAILED: 409,
          CREDENTIALS_INVALID: 400,
          NO_CREDENTIALS: 409,
          LOGIN_BREAKER: 409,
          LOGIN_OTP_UNCERTAIN: 409,
          NO_MATCH: 401,
          CAPTCHA: 409,
          PASSWORD_LOGIN_UNAVAILABLE: 409,
          TWO_FACTOR_REQUIRED: 409,
          ACCOUNT_SELECTION_REQUIRED: 409,
          COMPLETION_REQUIRED: 409,
          REGION_NOT_SUPPORTED: 403,
          AUTH_FLOW_EXPIRED: 409,
          PENDING_CONFIRMATION: 409,
          OTP_SEND_FAILED: 502,
          LOGIN_SCHEMA: 502,
          LOGIN_NO_SESSION: 502,
          LOGIN_FAILED: 502,
          HTTP_400: 400,
          HTTP_401: 401,
          HTTP_403: 403,
          HTTP_NETWORK: 502,
          TIMEOUT: 504,
          AGENT_AUTH_INVALID: 503,
          STOPPING: 503,
          PAUSE_REQUIRED: 409,
          LOGIN_TERMINAL: 409,
          EXPLICIT_VM_REQUIRED: 409,
          STATE_WRITE_FAILED: 503,
          STATE_CORRUPT: 503,
          NOT_READY: 503,
          ACCOUNT_NOT_FOUND: 409,
          ACCOUNT_REQUIRED: 409,
          ACCOUNT_LIMIT: 409,
          VM_ALREADY_MANAGED: 409,
          VM_BINDING_IMMUTABLE: 409,
          ACCOUNT_DISABLED: 409,
          ACCOUNT_REMOVED: 409,
          GLOBAL_PAUSED: 409,
          REGISTRY_CORRUPT: 503,
          ACCOUNT_STORAGE_BLOCKED: 503,
          LABEL_INVALID: 400,
          INVALID_LABEL: 400,
          MUSE_CLI_UNAVAILABLE: 503,
          MUSE_CLI_FAILED: 502,
          MUSE_CLI_TIMEOUT: 504,
          MUSE_AUTH_EXPIRED: 401,
          CHANNEL_NOT_FOUND: 404,
          CHANNEL_AMBIGUOUS: 409,
          CLI_COMMAND_FORBIDDEN: 403,
        };
        const code = typeof e?.code === "string" && Object.hasOwn(codes, e.code)
          ? e.code : "REQUEST_FAILED";
        const status = codes[code] || 500;
        // Never return caught messages, unknown codes, fragments or request bodies.
        forceClose = true;
        req.resume();
        send(
          status,
          { error: code },
          status === 429 ? { "Retry-After": "60" } : {},
        );
        // A slow sender must not retain an abandoned socket after the response.
        res.once("finish", () => req.socket.destroy());
      }
    },
  );
  server.maxConnections = 64;
  server.keepAliveTimeout = 5000;
  server.on("clientError", (_, socket) => socket.destroy());
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  let stopping = false;
  return {
    address: () => server.address(),
    healthy: () => server.listening && !stopping,
    async stop() {
      if (stopping) return;
      stopping = true;
      for (const { auth } of authorities.values()) auth.sessions.clear();
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
    },
  };
}
module.exports = { createAdmin, adminEnvironment, securityHeaders };
