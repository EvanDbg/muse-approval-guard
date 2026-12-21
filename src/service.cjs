"use strict";
const net = require("node:net"),
  fs = require("node:fs"),
  path = require("node:path");
const { Store, Cookies, atomicJSON, fault, uncertainSince } = require("./state.cjs");
const { Engine } = require("./engine.cjs");
const { LoginGuard, login, credentialsValid } = require("./auth.cjs");
const {
  makeProvider,
  importSession,
  makeOnboardingCheck,
} = require("./provider.cjs");
const { Onboarding, Exclusive, normalizeCookie } = require("./onboarding.cjs");
const { createAdmin } = require("./admin.cjs");
const { Session, storageError } = require("./session.cjs");
const { Controls, snapshot } = require("./operations.cjs");
const { Archive } = require("./archive.cjs");
const { VmWake } = require("./vm-wake.cjs");
const { Notifications } = require("./notifications.cjs");
const { NotificationPrefs, AlertHistory } = require("./alert-log.cjs");
const { buildAccountCookieView } = require("./agent-api.cjs");
const { AccountCredentials } = require("./account-credentials.cjs");
const { createMuseCliBridge } = require("./muse-cli-bridge.cjs");
async function probe(socket) {
  return new Promise((resolve, reject) => {
    const c = net.createConnection(socket);
    c.setTimeout(1000);
    c.once("connect", () => {
      c.destroy();
      resolve(true);
    });
    c.once("timeout", () => {
      c.destroy();
      reject(fault("SOCKET_PROBE_TIMEOUT"));
    });
    c.once("error", (e) => {
      if (["ECONNREFUSED", "ENOENT"].includes(e.code)) resolve(false);
      else reject(fault("SOCKET_PROBE_FAILED"));
    });
  });
}
async function listen(server, socket) {
  await new Promise((resolve, reject) => {
    const bad = (e) => {
        server.off("listening", ok);
        reject(e);
      },
      ok = () => {
        server.off("error", bad);
        resolve();
      };
    server.once("error", bad);
    server.once("listening", ok);
    server.listen(socket);
  });
}
async function claim(server, socket) {
  try {
    await listen(server, socket);
  } catch (e) {
    if (e.code !== "EADDRINUSE") throw fault("SOCKET_BIND_FAILED");
    if (await probe(socket)) throw fault("ALREADY_RUNNING");
    const recovery = socket + ".recovery";
    try {
      fs.mkdirSync(recovery, { mode: 0o700 });
    } catch {
      throw fault("SOCKET_RECOVERY_BUSY");
    }
    try {
      if (await probe(socket)) throw fault("ALREADY_RUNNING");
      try {
        if (!fs.lstatSync(socket).isSocket()) throw fault("SOCKET_PATH_UNSAFE");
        fs.unlinkSync(socket);
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
      await listen(server, socket);
    } finally {
      fs.rmdirSync(recovery);
    }
  }
  fs.chmodSync(socket, 0o600);
}
async function startService({
  dataDir,
  config,
  secretsDir = "/app/secrets",
  clientFactory,
  admin = null,
  onboardingCheck,
  providerOptions = {},
  clock = Date.now,
  timers = globalThis,
  sessionOptions = {},
  notificationOptions = {},
  notificationSecretsDir = secretsDir,
  notificationPrefs = null,
  accountId,
  accountActive = () => true,
  canWake = () => true,
  wakeDelay = ms => new Promise(resolve => setTimeout(resolve, ms)),
  startPaused = false,
  activationGuard,
  controlGuard = () => {},
  museCli = null,
  museCliOptions = {},
}) {
  if (admin && config.autoLogin) throw fault("ADMIN_AUTOLOGIN_FORBIDDEN");
  config = structuredClone(config);
  const gate = new Exclusive();
  let onboarding, adminServer, session, controls, archive, notifications, alertHistory, notifPrefs, accountCreds, opsTimer, cookieStatus, renewCookie, loginWithCredentials, clearCredentials, museContext;
  let archiveMetrics = {count:0,bytes:0,approvedScopeMismatch:0,healthy:true}, archiveRows = [];
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const socket = path.join(dataDir, "control.sock");
  let ready = false,
    store,
    engine,
    heartbeatTimer,
    pollTimer,
    pollPromise,
    stopped = false,
    storageFailed = false;
  const peers = new Set();
  const status = () => ({
    mode: config.mode,
    paused: store.state.paused,
    upstream: engine.upstream,
    reason: engine.reason,
    busy: gate.busy || engine.busy,
    readbackDegraded: engine.readbackDegraded,
    lastPoll: engine.lastPoll,
    retryWaiting: Object.values(store.state.submissions).filter(s => s.status === "uncertain" && s.retryWaiting).length,
    nextRetryAt: Object.values(store.state.submissions).reduce((next, s) =>
      s.status === "uncertain" && s.retryWaiting && Number.isFinite(s.nextRetryAt)
        ? next === null ? s.nextRetryAt : Math.min(next, s.nextRetryAt) : next, null),
    heartbeat: Date.now(),
    login: {
      attempts: store.state.login.attempts.length,
      terminal: store.state.login.terminal,
      otpUncertain: store.state.login.otpIntent,
    },
    approvedScopeMismatch: Object.values(store.state.submissions).filter(
      (s) => s.status === "approved" && s.scopeConformity === "mismatch",
    ).length,
    uncertain: Object.values(store.state.submissions).filter(
      (s) => s.status === "uncertain",
    ).length,
  });
  function storageFault() {
    storageFailed = true;
    engine?.close();
    store.state.paused = true;
    if (onboarding) onboarding.failed = true;
    if (engine) {
      engine.upstream = "blocked";
      engine.reason = "STATE_WRITE_FAILED";
    }
  }
  const pushMeta = () => {
    const active = accountActive() !== false;
    const global = notifPrefs ? notifPrefs.globalEnabled() : true;
    const account = notifPrefs ? notifPrefs.accountEnabled(accountId || "default") : true;
    return {
      global,
      account,
      effective: active && global && account,
      policy: notifications?.pushPolicy || notificationOptions?.pushPolicy || "legacy",
    };
  };
  const refreshPushState = () => {
    if (notifications) {
      const active = accountActive() !== false;
      const prefOn = notifPrefs ? notifPrefs.effective(accountId || "default") : true;
      notifications.setPushEnabled(active && prefOn);
    }
  };
  let vmWake;
  const ops = () => ({vmWake: {
    ...vmWake.status(),
    pending: engine.vmWakePending === true && engine.reason === "UPSTREAM_UNAVAILABLE" &&
      !storageFailed && !store.state.login.terminal && !store.state.login.otpIntent,
  }, ...snapshot({
    config, store, engine, gate, session, archiveMetrics, archiveRows, notifications,
    alertHistory: alertHistory ? alertHistory.list() : [],
    pushMeta: pushMeta(),
    accountCredentials: accountCreds,
  })});
  function refreshArchive() { archiveMetrics = archive.metrics(); archiveRows = archive.recent(100); }
  function monitor() {
    if (!engine || !notifications || !session) return;
    refreshPushState();
    const o = ops(), values = Object.values(store.state.submissions).filter(s => s.status === "uncertain");
    const ages = values.map(uncertainSince).filter(at => at !== null);
    const observed = notifications.observe({now:clock(), paused:o.status.paused, upstream:o.status.upstream, reason:o.status.reason, loginTerminal:o.status.login.terminal,
      lastPoll:o.status.lastPoll, uncertain:o.status.uncertain, oldestUncertainAt:ages.length ? Math.min(...ages) : null,
      retryWaiting:o.status.retryWaiting, readbackDegraded:o.status.readbackDegraded, stateBytes:o.capacity.stateBytes, submissionCount:o.capacity.submissions,
      archivedCount:o.capacity.archived, capacityWarning:o.capacity.warning, sessionTouchEnabled:o.session.enabled, lastTouchError:o.session.lastTouchError,
      lastTouch:o.session.lastTouch, nextTouchAt:o.session.nextTouchAt, storageFailed});
    alertHistory?.sync(observed.active);
    // Outbox transport never occupies the approval/admin gate.
    Promise.resolve(notifications.flush()).catch(() => {});
  }
  function afterWork() {
    if (storageFailed || engine?.reason === "STATE_WRITE_FAILED") storageFault();
    try { if (!storageFailed && archive) { archive.compact(); refreshArchive(); } }
    catch (e) { if (storageError(e)) { archiveMetrics.healthy = false; storageFault(); } else throw e; }
    try { monitor(); } catch { /* Notification-owned storage is independent. */ }
  }
  async function opsTick() {
    if (stopped) return;
    opsTimer = timers.setTimeout(opsTick, 1000);
    try {
      const enabled = config.sessionTouchEnabled && config.vms.length && !store.state.paused && !store.state.login.terminal && !storageFailed && !engine.stopping;
      if (!enabled) { if (!storageFailed) session.suspend(); }
      else {
        session.schedule();
        if (!gate.busy && clock() >= session.state.nextTouchAt) {
          await gate.run(async () => {
            if (stopped || store.state.paused || storageFailed || store.state.login.terminal) return;
            const jar = onboarding.activeCookies() || new Cookies(dataDir, path.join(secretsDir, "cookies.json"));
            await session.touch(config.vms[0], jar);
          });
        }
      }
    } catch (e) {
      if (storageError(e)) storageFault();
      engine.blockTerminal();
    } finally {
      try { monitor(); } catch {}
      // A separate scheduled tick keeps notifications live during slow touch IO.
    }
  }
  async function command(cmd) {
    if (!ready) throw fault("STARTING");
    controlGuard(cmd);
    if (cmd === "status") return status();
    if (cmd === "ops") return ops();
    if (cmd === "pending")
      return { cachedAt: engine.lastPoll, pending: engine.pending };
    if (cmd === "history")
      return {
        history: store.state.history,
        submissions: store.state.submissions,
      };
    if (cmd === "pause") {
      // Synchronous latch precedes fsync and deliberately bypasses Exclusive.
      latchPause();
      if (storageFailed) throw fault("STATE_WRITE_FAILED");
      return status();
    }
    if (cmd === "test-notification") { await notifications.test(); return status(); }
    if (cmd === "notifications_on" || cmd === "notifications_off") {
      if (storageFailed) throw fault("STATE_WRITE_FAILED");
      const enabled = cmd === "notifications_on";
      if (accountId !== undefined) notifPrefs.setAccount(accountId, enabled);
      else notifPrefs.setGlobal(enabled);
      refreshPushState();
      return status();
    }
    if (cmd === "clear-alert-history") {
      if (storageFailed) throw fault("STATE_WRITE_FAILED");
      alertHistory?.clearResolved();
      return status();
    }
    if (cmd === "vm_wake_on" || cmd === "vm_wake_off") {
      if (storageFailed || engine.stopping) throw fault("STATE_WRITE_FAILED");
      vmWake.set(cmd === "vm_wake_on");
      return status();
    }
    if (cmd === "auto_relogin_on" || cmd === "auto_relogin_off") {
      if (storageFailed) throw fault("STATE_WRITE_FAILED");
      accountCreds.setAutoRelogin(cmd === "auto_relogin_on");
      return status();
    }
    if (storageFailed || engine.stopping || session.failed) throw fault("STATE_WRITE_FAILED");
    if (cmd === "resume") {
      if (store.state.login.terminal || store.state.login.otpIntent) throw fault("LOGIN_TERMINAL");
      store.state.paused = false;
      try { store.event("resume"); }
      catch (e) { storageFault(); throw e; }
      return status();
    }
    if (["observe", "approve", "policy_once", "policy_retry", "archive"].includes(cmd)) {
      if (!store.state.paused) throw fault("PAUSE_REQUIRED");
      if (cmd === "archive") { archive.compact({force:true}); refreshArchive(); }
      else {
        if (cmd === "approve" && !config.vms.length) throw fault("EXPLICIT_VM_REQUIRED");
        controls.set(cmd.startsWith("policy_") ? {policy:cmd === "policy_once" ? "allow_once" : "retry_always"} : {mode:cmd});
      }
      return status();
    }
    if (cmd === "check") {
      await engine.poll({ readOnly: true, allowLogin: false });
      if (engine.reason === "STATE_WRITE_FAILED") { storageFault(); throw fault("STATE_WRITE_FAILED"); }
      return status();
    }
    if (cmd === "reset-login-breaker") {
      if (engine.busy) throw fault("BUSY");
      new LoginGuard(store).reset();
      for (const vm of config.vms) engine.reset(vm);
      engine.upstream = "blocked"; engine.reason = "NOT_CHECKED";
      return status();
    }
    if (cmd === "import-session") {
      if (engine.busy) throw fault("BUSY");
      importSession(dataDir, secretsDir, store, onboarding, session);
      for (const vm of config.vms) engine.reset(vm);
      if (
        ["NO_SESSION", "HTTP_401", "HTTP_403", "COOKIES_INVALID"].includes(
          engine.reason,
        )
      ) {
        engine.upstream = "blocked";
        engine.reason = "SESSION_IMPORTED_NOT_CHECKED";
      }
      return status();
    }
    throw fault("UNKNOWN_COMMAND");
  }
  function latchPause() {
    store.state.paused = true;
    try { store.event("pause"); session?.suspend(); }
    catch (e) { storageFault(); throw e; }
  }
  async function dispatch(cmd) {
    try {
      return await (["status", "pending", "history", "ops", "pause", "test-notification", "notifications_on", "notifications_off", "clear-alert-history", "auto_relogin_on", "auto_relogin_off", "vm_wake_on", "vm_wake_off"].includes(cmd)
        ? command(cmd) : gate.run(() => command(cmd)));
    } catch (e) {
      if (storageError(e)) { storageFault(); throw fault("STATE_WRITE_FAILED"); }
      throw e;
    }
    finally {
      // Cached GETs do not mutate, touch upstream or evaluate notifications.
      if (!["status", "pending", "history", "ops"].includes(cmd)) {
        if (!gate.busy) afterWork();
        else { try { monitor(); } catch {} }
      }
    }
  }
  const server = net.createServer((peer) => {
    peers.add(peer);
    peer.on("close", () => peers.delete(peer));
    peer.on("error", () => {});
    peer.setTimeout(65000, () => peer.destroy());
    let input = "",
      handled = false;
    peer.on("data", (b) => {
      if (handled) return;
      input += b.toString();
      if (input.length > 1024) {
        peer.destroy();
        return;
      }
      if (!input.includes("\n")) return;
      handled = true;
      let cmd;
      try {
        const j = JSON.parse(input.slice(0, input.indexOf("\n")));
        if (Object.keys(j).length !== 1 || typeof j.command !== "string")
          throw 0;
        cmd = j.command;
      } catch {
        peer.end(JSON.stringify({ ok: false, error: "BAD_REQUEST" }) + "\n");
        return;
      }
      dispatch(cmd).then(
        (result) => peer.end(JSON.stringify({ ok: true, result }) + "\n"),
        (e) => {
          if (e.code === "STATE_WRITE_FAILED") storageFault();
          peer.end(
            JSON.stringify({
              ok: false,
              error: [
                "PAUSE_REQUIRED",
                "LOGIN_TERMINAL",
                "EXPLICIT_VM_REQUIRED",
                "BUSY",
                "UNKNOWN_COMMAND",
                "STARTING",
                "COOKIES_INVALID",
                "STATE_CORRUPT",
                "STATE_WRITE_FAILED",
              ].includes(e.code)
                ? e.code
                : "COMMAND_FAILED",
            }) + "\n",
          );
        },
      );
    });
  });
  await claim(server, socket);
  const socketStat = fs.statSync(socket);
  function unlinkOwned() {
    try {
      const s = fs.lstatSync(socket);
      if (s.ino === socketStat.ino && s.dev === socketStat.dev)
        fs.unlinkSync(socket);
    } catch {}
  }
  try {
    const fresh = !fs.existsSync(path.join(dataDir, "state.json"));
    store = new Store(dataDir);
    if (startPaused) { store.state.paused = true; store.save(); }
    controls = new Controls(dataDir, config);
    vmWake = new VmWake(dataDir, clock);
    if (admin && fresh) { controls.set({mode:"observe"}); store.state.paused = true; store.save(); }
    accountCreds = new AccountCredentials(dataDir, { clock });
    const effectiveLogin = providerOptions.loginImpl || login;
    const sessionRelogin = async (wrappedCookies) => {
      if (!accountCreds?.canAutoRelogin()) return false;
      const cred = accountCreds.get();
      if (!credentialsValid(cred)) return false;
      try {
        await effectiveLogin(cred, wrappedCookies, new LoginGuard(store, clock), undefined, config.timeoutMs);
        accountCreds.recordSuccess(clock());
        return true;
      } catch (err) {
        accountCreds.recordFailure(err?.code || "LOGIN_FAILED");
        throw err;
      }
    };
    session = new Session({
      ...sessionOptions,
      dataDir,
      config,
      store,
      clock,
      onStorageFault: storageFault,
      relogin: sessionOptions.relogin !== undefined ? sessionOptions.relogin : sessionRelogin,
    });
    try { archive = new Archive({dataDir, store, clock}); refreshArchive(); }
    catch (e) {
      if (!storageError(e)) throw e;
      archiveMetrics.healthy = false;
      archive?.close(); archive = null;
      storageFault();
    }
    notifPrefs = notificationPrefs || new NotificationPrefs(dataDir);
    alertHistory = new AlertHistory(dataDir, { clock });
    notifications = new Notifications({...notificationOptions, dataDir, secretsDir:notificationSecretsDir, clock, accountId});
    refreshPushState();
    alertHistory.sync(notifications.status().active);
    const activate = (active) => {
      if (engine) for (const vm of config.vms) engine.reset(vm);
      config.vms = active ? [active.vm] : config.vms;
      if (engine) {
        engine.pending = [];
        engine.lastPoll = null;
        engine.upstream = "blocked";
        engine.reason = "SESSION_IMPORTED_NOT_CHECKED";
      }
    };
    // Called inside the onboarding gate only for an explicitly selected revision.
    async function wakeForValidation(vmId, cookieValue, revision) {
      const allowed = () => {
        const h = onboarding.status();
        return ready && !stopped && !storageFailed && !session.failed && !engine.stopping &&
          h.paused && h.mode === "observe" && h.revision === revision && h.selectedVM?.id === vmId &&
          (!h.activeVM || h.activeVM.id === vmId) && accountActive() && canWake(vmId, !h.activeVM) &&
          !store.state.login.terminal && !store.state.login.otpIntent && vmWake.status().enabled;
      };
      if (!allowed()) return false;
      const accepted = await vmWake.attempt(() => getSingleMuseBridge().autoWake({
        accountId: accountId || "default", vmId, cookieValue,
      }));
      if (!accepted || !allowed()) return false;
      await wakeDelay(7000);
      return allowed();
    }
    const checkOnboarding = onboardingCheck || ((...args) =>
      makeOnboardingCheck({ store, session, timeoutMs: config.timeoutMs, approvalStrategy: config.approvalStrategy })(...args));
    onboarding = new Onboarding({
      dataDir,
      store,
      config,
      gate,
      check: async (cookie, selected, rotate, wakeRevision) => {
        try {
          const wake = wakeRevision === undefined ? undefined :
            (id, value) => wakeForValidation(id, value, wakeRevision);
          const result = await checkOnboarding(cookie, selected, rotate, wake);
          if (wake && result.vmChecked) vmWake.healthy();
          return result;
        } finally {
          // Invalidate workers before releasing the shared onboarding/poll gate.
          engine?.blockTerminal();
        }
      },
      activate,
      activationGuard,
      onStorageFault: storageFault,
    });
    activate(onboarding.active());
    engine = new Engine(
      config,
      store,
      clientFactory ||
        makeProvider({
          ...providerOptions,
          dataDir,
          secretsDir,
          store,
          config,
          cookieFactory: () => onboarding.activeCookies(),
          session,
          accountCredentials: accountCreds,
          clock,
        }),
      archive,
    );
    if (storageFailed) storageFault();
    cookieStatus = () =>
      buildAccountCookieView({
        id: accountId || "default",
        label: accountId || "Default",
        enabled: accountActive() !== false,
        removed: false,
        onboarding: onboarding.status(),
        ops: ops(),
      });
    renewCookie = async ({ cookie, mode = "preserve", resume = true, boundVmId = null } = {}) => {
      if (!ready) throw fault("STARTING");
      if (!["preserve", "approve", "observe"].includes(mode) || typeof resume !== "boolean") {
        throw fault("BAD_REQUEST");
      }
      normalizeCookie(cookie);
      if (storageFailed || engine.stopping || session.failed) throw fault("STATE_WRITE_FAILED");
      const targetVmId = boundVmId || onboarding.status().activeVM?.id;
      if (!targetVmId) throw fault("EXPLICIT_VM_REQUIRED");
      const previousMode = config.mode;
      const targetMode = mode === "preserve" ? previousMode : mode;
      if (!store.state.paused) await dispatch("pause");
      for (let i = 0; i < 60 && (gate.busy || engine.busy); i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      let switchedToObserve = false;
      try {
        if (config.mode !== "observe") {
          await dispatch("observe");
          switchedToObserve = true;
        }
        if (
          !store.state.login.otpIntent &&
          (store.state.login.terminal || (Array.isArray(store.state.login.attempts) && store.state.login.attempts.length >= 2))
        ) {
          await dispatch("reset-login-breaker");
        }
        await onboarding.save(cookie);
        const checked = await onboarding.check();
        if (checked.connection !== "connected") {
          const checkErrCode = onboarding.lastCheckError;
          const passthrough = ["CAPTCHA", "REGION_NOT_SUPPORTED", "RATE_LIMIT", "HTTP_401", "HTTP_403"].includes(checkErrCode)
            ? checkErrCode
            : "COOKIE_CHECK_FAILED";
          console.error(JSON.stringify({
            event: "credentials_check_failed",
            accountId: accountId || "default",
            code: passthrough,
            rawCheckError: checkErrCode || null,
          }));
          throw fault(passthrough);
        }
        if (!checked.candidates.some((v) => v.id === targetVmId)) throw fault("VM_NOT_DISCOVERED");
        const selected = await onboarding.select(targetVmId, checked.revision);
        const verified = await onboarding.check(selected.revision);
        if (!verified.vmChecked) throw fault("CHECK_SELECTED_VM_REQUIRED");
        await onboarding.finish();
        switchedToObserve = false;
      } catch (err) {
        if (switchedToObserve && previousMode === "approve" && store.state.paused && !storageFailed && !engine.stopping) {
          try { await dispatch("approve"); } catch {}
        }
        throw err;
      }
      try { monitor(); } catch {}
      if (targetMode === "approve") await dispatch("approve");
      let resumed = false;
      let resumeBlockedReason = null;
      if (resume) {
        try {
          await dispatch("resume");
          resumed = true;
        } catch (e) {
          if (e?.code === "GLOBAL_PAUSED") resumeBlockedReason = "GLOBAL_PAUSED";
          else throw e;
        }
      }
      return {
        ok: true,
        renewed: true,
        resumed,
        ...(resumeBlockedReason ? { resumeBlockedReason } : {}),
        previousMode,
        mode: config.mode,
        checkedAt: clock(),
        account: cookieStatus(),
      };
    };
    loginWithCredentials = async ({
      email = "",
      password = "",
      save = true,
      autoRelogin = true,
      useSaved = false,
      boundVmId = null,
      resume = false,
      mode = "preserve",
    } = {}) => {
      if (!ready) throw fault("STARTING");
      if (
        !["preserve", "approve", "observe"].includes(mode) ||
        typeof save !== "boolean" ||
        typeof autoRelogin !== "boolean" ||
        typeof useSaved !== "boolean" ||
        typeof resume !== "boolean"
      ) {
        throw fault("BAD_REQUEST");
      }
      if (storageFailed || engine.stopping || session.failed) throw fault("STATE_WRITE_FAILED");
      let cred;
      if (useSaved) {
        cred = accountCreds.get();
        if (!cred) throw fault("NO_CREDENTIALS");
      } else {
        cred = { email: typeof email === "string" ? email.trim() : "", password };
        if (!credentialsValid(cred)) throw fault("CREDENTIALS_INVALID");
      }
      const existingBoundVmId = boundVmId || onboarding.status().activeVM?.id || null;
      const previousMode = config.mode;
      const targetMode = mode === "preserve" ? previousMode : mode;
      if (!store.state.paused) await dispatch("pause");
      for (let i = 0; i < 60 && (gate.busy || engine.busy); i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      let switchedToObserve = false;
      let freshCookie = "";
      let autoBound = false;
      try {
        if (config.mode !== "observe") {
          await dispatch("observe");
          switchedToObserve = true;
        }
        if (
          !store.state.login.otpIntent &&
          (store.state.login.terminal || (Array.isArray(store.state.login.attempts) && store.state.login.attempts.length >= 2))
        ) {
          await dispatch("reset-login-breaker");
        }
        const captureJar = {
          rotate(sets) {
            for (const sc of sets || []) {
              const m = /^hatch_sess=([^;]+)/.exec(sc);
              if (m && m[1]) freshCookie = m[1];
            }
          },
        };
        try {
          await effectiveLogin(cred, captureJar, new LoginGuard(store, clock), undefined, config.timeoutMs);
        } catch (loginErr) {
          console.error(JSON.stringify({
            event: "credentials_login_failed",
            accountId: accountId || "default",
            code: loginErr?.code || "LOGIN_FAILED",
            step: loginErr?.loginStep || null,
            httpStatus: loginErr?.httpStatus || null,
            problemType: loginErr?.problemType || null,
            registrationState: loginErr?.registrationState || null,
          }));
          if (useSaved) accountCreds.recordFailure(loginErr?.code || "LOGIN_FAILED");
          throw loginErr;
        }
        if (!freshCookie) throw fault("LOGIN_NO_SESSION");
        await onboarding.save(freshCookie);
        freshCookie = "";
        const checked = await onboarding.check();
        if (checked.connection !== "connected") {
          const checkErrCode = onboarding.lastCheckError;
          const passthrough = ["CAPTCHA", "REGION_NOT_SUPPORTED", "RATE_LIMIT", "HTTP_401", "HTTP_403"].includes(checkErrCode)
            ? checkErrCode
            : "COOKIE_CHECK_FAILED";
          console.error(JSON.stringify({
            event: "credentials_check_failed",
            accountId: accountId || "default",
            code: passthrough,
            rawCheckError: checkErrCode || null,
          }));
          throw fault(passthrough);
        }
        if (existingBoundVmId) {
          if (!checked.candidates.some((v) => v.id === existingBoundVmId)) {
            throw fault("VM_NOT_DISCOVERED");
          }
          if (!useSaved && save) {
            accountCreds.save({ email: cred.email, password: cred.password, autoRelogin });
          }
          accountCreds.recordSuccess(clock());
          const selected = await onboarding.select(existingBoundVmId, checked.revision);
          const verified = await onboarding.check(selected.revision);
          if (!verified.vmChecked) throw fault("CHECK_SELECTED_VM_REQUIRED");
          await onboarding.finish();
          autoBound = true;
          switchedToObserve = false;
        } else {
          if (!useSaved && save) {
            accountCreds.save({ email: cred.email, password: cred.password, autoRelogin });
          }
          accountCreds.recordSuccess(clock());
        }
      } catch (err) {
        freshCookie = "";
        if (switchedToObserve && previousMode === "approve" && store.state.paused && !storageFailed && !engine.stopping) {
          try { await dispatch("approve"); } catch {}
        }
        throw err;
      } finally {
        freshCookie = "";
        cred = null;
      }
      try { monitor(); } catch {}
      let resumed = false;
      let resumeBlockedReason = null;
      if (autoBound && resume) {
        if (targetMode === "approve") await dispatch("approve");
        try {
          await dispatch("resume");
          resumed = true;
        } catch (e) {
          if (e?.code === "GLOBAL_PAUSED") resumeBlockedReason = "GLOBAL_PAUSED";
          else throw e;
        }
      }
      return {
        ok: true,
        loggedIn: true,
        autoBound,
        resumed,
        ...(resumeBlockedReason ? { resumeBlockedReason } : {}),
        previousMode,
        mode: config.mode,
        checkedAt: clock(),
        account: cookieStatus(),
        onboarding: onboarding.status(),
        ops: ops(),
      };
    };
    clearCredentials = () => {
      if (!ready) throw fault("STARTING");
      if (storageFailed || engine.stopping) throw fault("STATE_WRITE_FAILED");
      accountCreds.clear();
      return { ok: true, ops: ops() };
    };
    const readActiveCookieValue = () => {
      const jar = onboarding.activeCookies() || new Cookies(dataDir, path.join(secretsDir, "cookies.json"));
      try {
        const header = jar.header();
        if (typeof header === "string" && header.startsWith("hatch_sess=")) {
          return header.slice("hatch_sess=".length);
        }
      } catch (e) {
        if (e?.code !== "NO_SESSION") throw e;
      }
      return "";
    };
    const tryAutoReloginForMuse = async () => {
      if (stopped || storageFailed || engine?.stopping) return false;
      const reloginFn = sessionOptions.relogin !== undefined ? sessionOptions.relogin : sessionRelogin;
      if (typeof reloginFn !== "function") return false;
      if (sessionOptions.relogin === undefined && !accountCreds?.canAutoRelogin()) return false;
      const jar = onboarding.activeCookies() || new Cookies(dataDir, path.join(secretsDir, "cookies.json"));
      try {
        return await gate.run(async () => {
          if (stopped || storageFailed || engine?.stopping) return false;
          const ok = await reloginFn(jar);
          if (ok) {
            for (const vm of config.vms) engine.reset(vm);
            try { monitor(); } catch {}
          }
          return Boolean(ok);
        });
      } catch {
        return false;
      }
    };
    museContext = () => ({
      accountId: accountId || "default",
      cookieValue: readActiveCookieValue(),
      vmId: onboarding.status().activeVM?.id || config.vms[0]?.id || null,
      tryAutoRelogin: tryAutoReloginForMuse,
    });
    let singleMuseBridge = museCli;
    const getSingleMuseBridge = () => {
      if (!singleMuseBridge) {
        singleMuseBridge = createMuseCliBridge({
          runtimeRoot: path.join(dataDir, "muse-cli-runtime"),
          ...museCliOptions,
        });
      }
      return singleMuseBridge;
    };
    const singleAgent = {
      cookieStatus: () => ({ ok: true, checkedAt: clock(), account: cookieStatus() }),
      cookieCheck: async () => {
        await dispatch("check");
        return { ok: true, checkedAt: clock(), account: cookieStatus() };
      },
      renewCookie: (input) => renewCookie(input),
      passwordRelogin: (input = {}) =>
        loginWithCredentials({
          ...input,
          useSaved: input.useSaved !== undefined ? input.useSaved : (!input.email && !input.password),
          resume: input.resume !== undefined ? input.resume : true,
          mode: input.mode || "preserve",
        }),
      museThreads: (input = {}) => {
        if (!ready) throw fault("STARTING");
        return getSingleMuseBridge().threads(museContext, input);
      },
      museSend: (input = {}) => {
        if (!ready) throw fault("STARTING");
        return getSingleMuseBridge().send(museContext, input);
      },
      museHistory: (input = {}) => {
        if (!ready) throw fault("STARTING");
        return getSingleMuseBridge().history(museContext, input);
      },
      museCli: (input = {}) => {
        if (!ready) throw fault("STARTING");
        return getSingleMuseBridge().cli(museContext, input);
      },
    };
    const singleController = {
      status: () => onboarding.status(),
      save: (c) => onboarding.save(c),
      check: wakeRevision => onboarding.check(wakeRevision),
      select: (vm, rev) => onboarding.select(vm, rev),
      finish: () => onboarding.finish(),
      credentialsLogin: (input) => loginWithCredentials({ ...input, resume: false }),
      credentialsClear: () => clearCredentials(),
    };
    if (admin)
      adminServer = await createAdmin({ ...admin, controller: singleController, operations: {snapshot:ops, control:async action => { await dispatch(action); return ops(); }}, agent: singleAgent });
    const beat = () =>
      atomicJSON(path.join(dataDir, "heartbeat.json"), {
        heartbeat: Date.now(),
        adminRequired: !!admin,
        adminReady: !!adminServer?.healthy(),
      });
    beat();
    heartbeatTimer = setInterval(() => {
      try {
        beat();
      } catch {
        storageFault();
      }
    }, 5000);
    ready = true;
    async function scheduledPoll() {
      if (store.state.paused || storageFailed || stopped) return;
      let target = null;
      await engine.poll({onUpgradeFailure: id => { target = id; }});
      if (stopped || storageFailed || engine.stopping || store.state.paused ||
          session.failed || store.state.login.terminal || store.state.login.otpIntent || !accountActive()) return;
      if (engine.upstream === "healthy") return vmWake.healthy();
      if (!target || engine.reason !== "UPSTREAM_UNAVAILABLE" || config.vms.length !== 1 ||
          !vmWake.status().enabled || !canWake(target) || onboarding.status().activeVM?.id !== target) return;
      const cookieValue = readActiveCookieValue();
      if (!cookieValue) return;
      // The next ordinary poll verifies readiness. Never replay a decision or start a second loop.
      await vmWake.attempt(() => getSingleMuseBridge().autoWake({
        accountId: accountId || "default", vmId: target, cookieValue,
      }));
    }
    const loop = () => {
      if (stopped) return;
      pollPromise = gate
        .run(scheduledPoll)
        .catch((e) => {
          if (storageError(e)) storageFault();
          else if (e.code !== "BUSY" && !storageFailed) { engine.upstream = "degraded"; engine.reason = "POLL_FAILED"; }
        })
        .finally(() => {
          if (!stopped && !gate.busy) afterWork();
          if (!stopped) pollTimer = setTimeout(loop, config.intervalMs);
        });
    };
    loop();
    opsTimer = timers.setTimeout(opsTick, 1000);
  } catch (e) {
    timers.clearTimeout(opsTimer);
    await notifications?.close();
    archive?.close();
    clearInterval(heartbeatTimer);
    clearTimeout(pollTimer);
    engine?.close();
    await adminServer?.stop();
    try {
      fs.unlinkSync(path.join(dataDir, "heartbeat.json"));
    } catch {}
    server.close();
    for (const peer of peers) peer.destroy();
    unlinkOwned();
    throw e;
  }
  return {
    status,
    ops,
    control: dispatch,
    onboarding,
    latchPause,
    refreshPushState,
    cookieStatus,
    renewCookie,
    loginWithCredentials,
    clearCredentials,
    museContext,
    admin: adminServer,
    async stop() {
      if (stopped) return;
      stopped = true;
      ready = false;
      timers.clearTimeout(opsTimer);
      const notificationStop = notifications.close();
      session.close();
      clearInterval(heartbeatTimer);
      clearTimeout(pollTimer);
      engine.close();
      await adminServer?.stop();
      await gate.close();
      archive?.close();
      for (const peer of peers) peer.destroy();
      await new Promise((resolve) => server.close(resolve));
      unlinkOwned();
      try {
        fs.unlinkSync(path.join(dataDir, "heartbeat.json"));
      } catch {}
      await pollPromise;
      await notificationStop;
    },
  };
}
module.exports = { startService, probe, claim };
