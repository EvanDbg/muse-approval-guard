"use strict";
const path = require("node:path");
const { Cookies, rotatedSession, readJSON, atomicJSON, fault } = require("./state.cjs");
const { LoginGuard, login, credentialsValid } = require("./auth.cjs");
const { connect } = require("./transport.cjs");
function makeProvider({
  dataDir,
  secretsDir,
  store,
  config,
  connectImpl = connect,
  loginImpl = login,
  cookieFactory,
  session,
  accountCredentials = null,
  clock = Date.now,
}) {
  async function attemptAccountRelogin(cookies) {
    if (!accountCredentials?.canAutoRelogin()) return false;
    const cred = accountCredentials.get();
    if (!credentialsValid(cred)) return false;
    try {
      await loginImpl(
        cred,
        cookies,
        new LoginGuard(store, clock),
        undefined,
        config.timeoutMs,
      );
      accountCredentials.recordSuccess(clock());
      return true;
    } catch (err) {
      accountCredentials.recordFailure(err?.code || "LOGIN_FAILED");
      throw err;
    }
  }
  return async (vm, { allowLogin = false } = {}) => {
    if (store.state.login.terminal) throw fault("LOGIN_TERMINAL");
    const jar = cookieFactory?.() || new Cookies(dataDir, path.join(secretsDir, "cookies.json"));
    const cookies = session ? session.cookies(jar) : jar;
    let reloggedIn = false;
    try {
      cookies.header();
    } catch (e) {
      if (e.code !== "NO_SESSION" || !allowLogin) throw e;
      if (accountCredentials?.canAutoRelogin()) {
        await attemptAccountRelogin(cookies);
        reloggedIn = true;
      } else {
        if (!config.autoLogin) throw e;
        let cred;
        try {
          cred = readJSON(path.join(secretsDir, "credentials.json"));
        } catch {
          throw fault("NO_CREDENTIALS");
        }
        if (!credentialsValid(cred)) throw fault("NO_CREDENTIALS");
        await loginImpl(
          cred,
          cookies,
          new LoginGuard(store, clock),
          undefined,
          config.timeoutMs,
        );
        reloggedIn = true;
      }
    }
    try {
      return await connectImpl(vm, cookies, config.timeoutMs);
    } catch (e) {
      if (
        !reloggedIn &&
        allowLogin &&
        ["HTTP_401", "NO_SESSION"].includes(e?.code) &&
        !store.state.login.terminal &&
        accountCredentials?.canAutoRelogin()
      ) {
        await attemptAccountRelogin(cookies);
        return await connectImpl(vm, cookies, config.timeoutMs);
      }
      if (["NO_MATCH", "CAPTCHA", "RATE_LIMIT"].includes(e.code))
        new LoginGuard(store, clock).stop(e.code);
      throw e;
    }
  };
}
function importSession(dataDir, secretsDir, store, onboarding, sessionMetrics) {
  if (!store.state.paused) throw fault("PAUSE_REQUIRED");
  // Validate in memory without touching the authoritative data jar first.
  const source = readJSON(path.join(secretsDir, "cookies.json"));
  const session = source?.filter?.((c) => c?.name === "hatch_sess");
  if (
    !Array.isArray(source) ||
    !session ||
    session.length !== 1 ||
    typeof session[0].value !== "string" ||
    !session[0].value ||
    /[\x00-\x20\x7f;,]/.test(session[0].value) ||
    session[0].value.length > 16384
  )
    throw fault("COOKIES_INVALID");
  const previous = onboarding?.activeCookies() || new Cookies(dataDir);
  let before = null;
  try { before = previous.header(); } catch (e) { if (e.code !== "NO_SESSION") throw e; }
  const recordRotation = () => { if (before !== "hatch_sess=" + session[0].value) sessionMetrics?.update({lastCookieRotation: sessionMetrics.clock()}); };
  if (onboarding?.importActive(session[0].value)) {
    recordRotation();
    store.event("session_imported");
    return;
  }
  atomicJSON(path.join(dataDir, "cookies.json"), [
    {
      name: "hatch_sess",
      value: session[0].value,
      domain: ".muse.ai",
      path: "/",
    },
  ]);
  recordRotation();
  store.event("session_imported"); // Deliberately never resets the login breaker.
}
// Source: pinned b624187 MuseAutoApprove/work/muse-rpc.cjs:38-44.
// Normalize wire aliases only; never repair identifiers or choose a preferred VM.
function sessionCandidates(json) {
  const { candidates } = require("./onboarding.cjs");
  const object = (v) => v && typeof v === "object" && !Array.isArray(v);
  if (!object(json)) throw fault("SESSION_SCHEMA");
  function normalize(v) {
    if (!object(v)) throw fault("SESSION_SCHEMA");
    for (const [a, b] of [
      ["id", "vm_id"],
      ["name", "vm_name"],
    ])
      if (Object.hasOwn(v, a) && Object.hasOwn(v, b) && v[a] !== v[b])
        throw fault("SESSION_SCHEMA");
    return {
      id: Object.hasOwn(v, "vm_id") ? v.vm_id : v.id,
      ...(Object.hasOwn(v, "vm_name") || Object.hasOwn(v, "name")
        ? { name: Object.hasOwn(v, "vm_name") ? v.vm_name : v.name }
        : {}),
    };
  }
  if (Object.hasOwn(json, "vms")) {
    if (!Array.isArray(json.vms) || json.vms.length > 100)
      throw fault("SESSION_SCHEMA");
    if (!json.vms.length && Object.hasOwn(json, "vm_id"))
      return candidates([normalize(json)]);
    const found = candidates(json.vms.map(normalize));
    // Observed session responses repeat one list VM in top-level metadata.
    // Validate agreement, but keep the complete list and never select that VM.
    if (["id", "vm_id", "vm_name"].some((k) => Object.hasOwn(json, k))) {
      if (!Object.hasOwn(json, "vm_id")) throw fault("SESSION_SCHEMA");
      const [metadata] = candidates([normalize(json)]);
      const match = found.find((v) => v.id === metadata.id);
      if (
        !match ||
        (match.name !== undefined &&
          metadata.name !== undefined &&
          match.name !== metadata.name)
      )
        throw fault("SESSION_SCHEMA");
    }
    return found;
  }
  if (!Object.hasOwn(json, "vm_id")) throw fault("SESSION_SCHEMA");
  return candidates([normalize(json)]);
}
// Dependency injection is only a module API for offline tests, never an env switch.
function makeOnboardingCheck({
  store,
  approvalStrategy = "strict",
  session,
  timeoutMs = 15000,
  http = require("./transport.cjs").httpJSON,
  connectImpl = connect,
} = {}) {
  if (!store?.state?.login || typeof store.save !== "function")
    throw fault("STATE_INVALID");
  const guard = new LoginGuard(store);
  const { rawCookie } = require("./onboarding.cjs");
  const { headers } = require("./transport.cjs");
  const parsePending = approvalStrategy === "upstream"
    ? require("./upstream.cjs").parseIDs : require("./policy.cjs").parsePending;
  return async (cookie, selected, onRotate = () => {}, wakeSelected) => {
    let value = rawCookie(cookie);
    const rawJar = {
      header() {
        if (!value) throw fault("NO_SESSION");
        return "hatch_sess=" + value;
      },
      rotate(sets) {
        const rotated = rotatedSession(sets);
        if (rotated !== undefined) {
          const next = rotated ? rawCookie(rotated) : null;
          if (next !== value) { onRotate(next); value = next; }
        }
      },
    };
    const jar = session ? session.cookies(rawJar) : rawJar;
    try {
      if (store.state.login.terminal) throw fault("LOGIN_TERMINAL");
      const response = await http(
        "https://muse.ai/api/session",
        { method: "GET", headers: { ...headers, Cookie: jar.header() }, onCookies: sets => jar.rotate(sets) },
        timeoutMs,
      );
      jar.rotate(response.cookies || []);
      jar.header();
      const found = sessionCandidates(response.json);
      let vmChecked = false;
      if (selected) {
        const vm = found.find((v) => v.id === selected.id);
        if (!vm) throw fault("VM_NOT_DISCOVERED");
        let client;
        try {
          try {
            client = await connectImpl(vm, jar, timeoutMs);
          } catch (err) {
            // Only a failed WS upgrade after a successful mint can request a wake.
            // Retry the connection exactly once with the latest rotated draft Cookie.
            if (err?.code !== "WS_OPEN" || ![502,503,504].includes(err.upgradeStatus) ||
                !value || !wakeSelected || !(await wakeSelected(vm.id, value))) throw err;
            client = await connectImpl(vm, jar, timeoutMs);
          }
          parsePending(await client.list());
          jar.header();
          vmChecked = true;
        } finally {
          client?.close();
        }
      }
      return { candidates: found, cookie: value, vmChecked };
    } catch (error) {
      if (["NO_MATCH", "CAPTCHA", "RATE_LIMIT"].includes(error?.code)) {
        try {
          guard.stop(error.code);
        } catch {
          // Never turn a failed durable breaker write into an ordinary check.
          error = fault("STATE_WRITE_FAILED");
        }
      }
      // Rotation precedes Noise establishment. Preserve it even on later failure;
      // only the controller consumes this private field, never an HTTP response.
      const failure = fault(
        [
          "HTTP_401",
          "HTTP_403",
          "NO_SESSION",
          "LOGIN_TERMINAL",
          "NO_MATCH",
          "CAPTCHA",
          "RATE_LIMIT",
          "STATE_WRITE_FAILED",
          "STATE_INVALID",
        ].includes(error?.code)
          ? error.code
          : "CHECK_ERROR",
      );
      Object.defineProperty(failure, "onboardingCookie", { value });
      throw failure;
    }
  };
}
module.exports = { makeProvider, importSession, makeOnboardingCheck };
