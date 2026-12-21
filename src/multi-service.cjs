"use strict";
// The supervisor owns no upstream client. Every worker owns its complete durable namespace.
const fs = require("node:fs"),
  path = require("node:path"),
  net = require("node:net"),
  crypto = require("node:crypto");
const { startService, claim } = require("./service.cjs");
const { Store, Cookies, atomicJSON, readJSON, fault } = require("./state.cjs");
const { Archive } = require("./archive.cjs");
const { Controls } = require("./operations.cjs");
const { Session } = require("./session.cjs");
const { Onboarding, Exclusive, normalizeCookie } = require("./onboarding.cjs");
const { parseConfig } = require("./config.cjs");
const { createAdmin } = require("./admin.cjs");
const { NotificationPrefs } = require("./alert-log.cjs");
const { buildAccountCookieView } = require("./agent-api.cjs");
const { createMuseCliBridge } = require("./muse-cli-bridge.cjs");
const REGISTRY_FILE = "registry.json",
  LIMIT = 32;
const LEGACY_FILES = Object.freeze([
  "state.json",
  "onboarding.json",
  "controls.json",
  "session-state.json",
  "notifications-state.json",
  "cookies.json",
  "archive.sqlite",
  "archive.sqlite-journal",
  "archive.sqlite-wal",
  "archive.sqlite-shm",
]);
const REQUIRED = [
  "state.json",
  "onboarding.json",
  "controls.json",
  "session-state.json",
  "archive.sqlite",
];
const ID = /^(?:default|[0-9a-f]{32})$/;
const exact = (re, s) =>
  typeof s === "string" && re.test(s) && !s.includes("\n");
const vmID = (s) => exact(/^[a-z0-9][a-z0-9-]{0,62}$/, s);
const labelOK = (s) =>
  typeof s === "string" &&
  s.length > 0 &&
  s.length <= 128 &&
  !/[\x00-\x1f\x7f]/.test(s);
const exists = (f) => {
  try {
    fs.lstatSync(f);
    return true;
  } catch (e) {
    if (e.code === "ENOENT") return false;
    throw e;
  }
};
function directory(d, create = false) {
  if (create && !exists(d)) fs.mkdirSync(d, { mode: 0o700 });
  const st = fs.lstatSync(d);
  if (!st.isDirectory() || st.isSymbolicLink()) throw fault("NAMESPACE_UNSAFE");
}
function regular(f) {
  const s = fs.lstatSync(f);
  if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1)
    throw fault("NAMESPACE_UNSAFE");
}
function syncDir(d) {
  const fd = fs.openSync(d, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
function hash(f) {
  regular(f);
  return crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
}
function copyPrivate(from, to) {
  regular(from);
  const temp = to + "." + crypto.randomUUID() + ".tmp";
  let fd;
  try {
    fd = fs.openSync(temp, "wx", 0o600);
    fs.writeFileSync(fd, fs.readFileSync(from));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    if (exists(to)) throw fault("MIGRATION_CONFLICT");
    fs.renameSync(temp, to);
    syncDir(path.dirname(to));
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try {
      fs.unlinkSync(temp);
    } catch {}
  }
}
function validateRegistry(r) {
  const keys = (v, allowed) =>
    v &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    Object.keys(v).length === allowed.length &&
    allowed.every((k) => Object.hasOwn(v, k));
  if (
    !keys(r, ["version", "globalPaused", "accounts"]) ||
    r.version !== 1 ||
    typeof r.globalPaused !== "boolean" ||
    !Array.isArray(r.accounts) ||
    r.accounts.length > LIMIT
  )
    throw fault("REGISTRY_INVALID");
  const ids = new Set(),
    bindings = new Set();
  for (const a of r.accounts) {
    if (
      !keys(a, ["id", "label", "enabled", "removed", "boundVmId"]) ||
      !exact(ID, a.id) ||
      !labelOK(a.label) ||
      typeof a.enabled !== "boolean" ||
      typeof a.removed !== "boolean" ||
      (a.boundVmId !== null && !vmID(a.boundVmId)) ||
      ids.has(a.id) ||
      (a.boundVmId !== null && bindings.has(a.boundVmId))
    )
      throw fault("REGISTRY_INVALID");
    ids.add(a.id);
    if (a.boundVmId !== null) bindings.add(a.boundVmId);
  }
  return r;
}
function readRegistry(file) {
  try {
    regular(file);
    return validateRegistry(readJSON(file));
  } catch {
    throw fault("REGISTRY_INVALID");
  }
}
const marker = {
  version: 7,
  multiAccount: true,
  reason: "MULTI_ACCOUNT_STATE_MOVED",
};
const entry = (id, label, boundVmId = null) => ({
  id,
  label,
  enabled: true,
  removed: false,
  boundVmId,
});
// Offline initialization: no provider, token, transport, login or notification IO.
function initialize(dir, config, { fresh = false } = {}) {
  const store = new Store(dir);
  if (fresh) {
    store.state.paused = true;
    store.save();
  }
  new Controls(dir, config);
  new Session({ dataDir: dir, config, store }).close();
  const archive = new Archive({ dataDir: dir, store });
  archive.close();
  const o = new Onboarding({ dataDir: dir, store, config });
  if (!exists(path.join(dir, "onboarding.json"))) o.commit(o.doc);
}
function namespaceConfig(dir, base, id) {
  if (id === "default" && exists(path.join(dir, "legacy-config.json"))) {
    regular(path.join(dir, "legacy-config.json"));
    return {
      ...parseConfig(readJSON(path.join(dir, "legacy-config.json"))),
      autoLogin: false,
    };
  }
  return {
    ...structuredClone(base),
    mode: "observe",
    vms: [],
    autoLogin: false,
  };
}
// Journal records complete immutable bytes before namespace publication. Registry is committed last.
function migrate(root, config) {
  const journal = path.join(root, ".multi-migration.json"),
    backup = path.join(root, "legacy-backup"),
    stage = path.join(root, ".multi-migration-stage");
  const accounts = path.join(root, "accounts"),
    dest = path.join(accounts, "default"),
    regFile = path.join(root, REGISTRY_FILE);
  let j;
  if (exists(journal)) {
    regular(journal);
    j = readJSON(journal);
    if (
      j?.version !== 1 ||
      !j.files ||
      !Array.isArray(j.files) ||
      j.files.some((x) => !LEGACY_FILES.includes(x)) ||
      new Set(j.files).size !== j.files.length ||
      !j.sourceHashes ||
      !j.config
    )
      throw fault("MIGRATION_INVALID");
  } else {
    if (exists(dest) || exists(backup) || exists(stage))
      throw fault("MIGRATION_CONFLICT");
    if (config.vms.length > 1) throw fault("MIGRATION_SINGLE_VM_REQUIRED");
    const files = LEGACY_FILES.filter((f) => exists(path.join(root, f)));
    if (!files.includes("state.json")) throw fault("MIGRATION_LEDGER_MISSING");
    j = {
      version: 1,
      files,
      sourceHashes: Object.fromEntries(
        files.map((f) => [f, hash(path.join(root, f))]),
      ),
      config: { ...structuredClone(config), autoLogin: false },
      stagedHashes: null,
      boundVmId: null,
    };
    atomicJSON(journal, j);
  }
  directory(backup, true);
  for (const f of j.files) {
    const to = path.join(backup, f);
    if (!exists(to)) {
      const src = path.join(root, f);
      if (hash(src) !== j.sourceHashes[f]) throw fault("MIGRATION_CONFLICT");
      copyPrivate(src, to);
    }
    if (hash(to) !== j.sourceHashes[f]) throw fault("MIGRATION_CONFLICT");
  }
  syncDir(backup);
  if (!j.stagedHashes) {
    if (exists(dest)) throw fault("MIGRATION_CONFLICT");
    if (exists(stage)) {
      directory(stage);
      fs.rmSync(stage, { recursive: true });
    }
    directory(stage, true);
    for (const f of j.files)
      copyPrivate(path.join(backup, f), path.join(stage, f));
    const cfg = parseConfig(j.config);
    if (cfg.vms.length > 1) throw fault("MIGRATION_SINGLE_VM_REQUIRED");
    let doc = exists(path.join(stage, "onboarding.json"))
      ? readJSON(path.join(stage, "onboarding.json"))
      : null;
    const active = doc?.active;
    const vm = active?.vm || cfg.vms[0] || null;
    if (vm && !vmID(vm.id)) throw fault("MIGRATION_INVALID");
    j.boundVmId = vm?.id || null;
    if (!active && vm && exists(path.join(stage, "cookies.json"))) {
      const jar = new Cookies(stage);
      let cookie = null;
      try {
        cookie = jar.header().slice("hatch_sess=".length);
      } catch (e) {
        if (e.code !== "NO_SESSION") throw e;
      }
      if (cookie) {
        doc = doc || { version: 1, revision: 0, draft: null, active: null };
        doc.active = { cookie, vm };
        atomicJSON(path.join(stage, "onboarding.json"), doc);
      }
    }
    atomicJSON(path.join(stage, "legacy-config.json"), cfg);
    initialize(stage, cfg);
    j.stagedHashes = Object.fromEntries(
      fs.readdirSync(stage).map((f) => [f, hash(path.join(stage, f))]),
    );
    syncDir(stage);
    atomicJSON(journal, j);
  }
  const allowed = new Set([...LEGACY_FILES, "legacy-config.json"]);
  if (
    !j.stagedHashes ||
    typeof j.stagedHashes !== "object" ||
    Object.keys(j.stagedHashes).some((f) => !allowed.has(f)) ||
    REQUIRED.some((f) => !Object.hasOwn(j.stagedHashes, f)) ||
    (j.boundVmId !== null && !vmID(j.boundVmId))
  )
    throw fault("MIGRATION_INVALID");
  const verify = (dir) => {
    directory(dir);
    if (fs.readdirSync(dir).length !== Object.keys(j.stagedHashes).length)
      throw fault("MIGRATION_CONFLICT");
    for (const [f, h] of Object.entries(j.stagedHashes))
      if (hash(path.join(dir, f)) !== h) throw fault("MIGRATION_CONFLICT");
  };
  if (exists(dest)) verify(dest);
  else {
    verify(stage);
    fs.renameSync(stage, dest);
    syncDir(accounts);
  }
  atomicJSON(path.join(root, "state.json"), marker);
  const registry = {
    version: 1,
    globalPaused: false,
    accounts: [entry("default", "Default", j.boundVmId)],
  };
  atomicJSON(regFile, registry);
  return registry;
}
function initializeRoot(root, config) {
  const file = path.join(root, REGISTRY_FILE),
    accounts = path.join(root, "accounts");
  directory(accounts, true);
  if (exists(file)) return readRegistry(file);
  if (exists(path.join(root, ".multi-migration.json")))
    return migrate(root, config);
  if (fs.readdirSync(accounts).length) throw fault("REGISTRY_MISSING");
  if (
    exists(path.join(root, "state.json")) &&
    readJSON(path.join(root, "state.json"))?.multiAccount
  )
    throw fault("REGISTRY_MISSING");
  if (LEGACY_FILES.some((f) => exists(path.join(root, f))))
    return migrate(root, config);
  const registry = { version: 1, globalPaused: false, accounts: [] };
  atomicJSON(path.join(root, "state.json"), marker);
  atomicJSON(file, registry);
  return registry;
}
function blockedSnapshot() {
  return {
    version: "0.7.0",
    status: {
      mode: "observe",
      paused: true,
      busy: false,
      upstream: "blocked",
      reason: "STATE_CORRUPT",
      lastPoll: null,
      retryWaiting: 0,
      nextRetryAt: null,
      uncertain: 0,
      approvedScopeMismatch: 0,
      readbackDegraded: false,
      login: { terminal: null, otpUncertain: false },
    },
    policy: {
      effective: "strict",
      description: "Account storage unavailable",
      scope: null,
      intervalMs: null,
    },
    session: { enabled: false },
    capacity: { warning: true, submissions: 0, archived: 0 },
    notifications: {
      enabled: false,
      configured: false,
      delivery: "disabled",
      pending: 0,
      active: [],
      lastError: null,
    },
    pending: [],
    history: [],
  };
}
function blockedOnboarding() {
  return {
    credentialConfigured: false,
    connection: "error",
    candidates: [],
    selectedVM: null,
    activeVM: null,
    lastCheck: null,
    vmChecked: false,
    finished: false,
    revision: 0,
    mode: "observe",
    paused: true,
    busy: false,
  };
}
async function startMultiService(options) {
  const {
    dataDir,
    config,
    admin = null,
    secretsDir = "/app/secrets",
  } = options;
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  directory(dataDir);
  const socket = path.join(dataDir, "control.sock"),
    registryFile = path.join(dataDir, REGISTRY_FILE),
    accountRoot = path.join(dataDir, "accounts");
  const children = new Map(),
    blocked = new Set(),
    peers = new Set(),
    createGate = new Exclusive();
  let registry,
    ready = false,
    stopped = false,
    storageBlocked = false,
    adminServer,
    heartbeatTimer,
    notifPrefs,
    owned;
  function latchAll() {
    for (const child of children.values()) {
      try {
        child.latchPause();
      } catch {
        /* Account-local failure still leaves its in-memory pause set. */
      }
    }
  }
  function rootFault() {
    storageBlocked = true;
    latchAll();
  }
  function writable() {
    if (stopped) throw fault("STOPPING");
    if (storageBlocked) throw fault("STATE_WRITE_FAILED");
  }
  function commit(next) {
    writable();
    validateRegistry(next);
    try {
      atomicJSON(registryFile, next);
    } catch (e) {
      rootFault();
      throw fault("STATE_WRITE_FAILED");
    }
    registry = next;
  }
  function account(id) {
    if (!exact(ID, id)) throw fault("ACCOUNT_NOT_FOUND");
    const a = registry.accounts.find((x) => x.id === id);
    if (!a) throw fault("ACCOUNT_NOT_FOUND");
    return a;
  }
  function guard(id, action) {
    const a = account(id);
    if (["status", "ops", "history", "pending", "pause"].includes(action))
      return a;
    writable();
    if (a.removed) throw fault("ACCOUNT_REMOVED");
    if (action === "resume") {
      if (registry.globalPaused) throw fault("GLOBAL_PAUSED");
      if (!a.enabled) throw fault("ACCOUNT_DISABLED");
    }
    return a;
  }
  function child(id) {
    account(id);
    const c = children.get(id);
    if (!c) throw fault("ACCOUNT_STORAGE_BLOCKED");
    return c;
  }
  function update(id, fields) {
    const next = structuredClone(registry);
    Object.assign(
      next.accounts.find((x) => x.id === id),
      fields,
    );
    commit(next);
  }
  function reserve(id, active) {
    writable();
    const a = account(id),
      vm = active.vm.id;
    if (a.removed || !a.enabled) throw fault("ACCOUNT_DISABLED");
    if (a.boundVmId !== null && a.boundVmId !== vm)
      throw fault("VM_BINDING_IMMUTABLE");
    if (registry.accounts.some((x) => x.id !== id && x.boundVmId === vm))
      throw fault("VM_ALREADY_MANAGED");
    if (a.boundVmId === null) update(id, { boundVmId: vm });
  }
  function snapshot() {
    return {
      version: "0.7.0",
      multiAccount: true,
      globalPaused: registry.globalPaused,
      notificationsPushEnabled: notifPrefs ? notifPrefs.globalEnabled() : true,
      storageBlocked,
      accounts: registry.accounts.map((a) => ({
        id: a.id,
        label: a.label,
        enabled: a.enabled,
        removed: a.removed,
        onboarding:
          children.get(a.id)?.onboarding.status() || blockedOnboarding(),
        ops: children.get(a.id)?.ops() || blockedSnapshot(),
      })),
    };
  }
  const status = () => ({
    version: "0.7.0",
    multiAccount: true,
    globalPaused: registry.globalPaused,
    storageBlocked,
    accountCount: registry.accounts.length,
    paused: registry.globalPaused || storageBlocked,
  });
  async function control(action) {
    if (!ready) throw fault("STARTING");
    if (["status", "ops", "accounts"].includes(action)) return snapshot();
    if (action === "pause") {
      try {
        commit({ ...registry, globalPaused: true });
      } finally {
        latchAll();
      }
      return snapshot();
    }
    if (action === "resume") {
      commit({ ...registry, globalPaused: false });
      return snapshot();
    }
    if (action === "notifications_on" || action === "notifications_off") {
      writable();
      notifPrefs.setGlobal(action === "notifications_on");
      for (const c of children.values()) c.refreshPushState?.();
      return snapshot();
    }
    throw fault("ACCOUNT_REQUIRED");
  }
  const manager = {
    snapshot,
    create(label) {
      return createGate.run(async () => {
        writable();
        if (!labelOK(label)) throw fault("LABEL_INVALID");
        if (registry.accounts.length >= LIMIT) throw fault("ACCOUNT_LIMIT");
        const id = crypto.randomBytes(16).toString("hex"),
          dir = path.join(accountRoot, id);
        fs.mkdirSync(dir, { mode: 0o700 });
        try {
          initialize(
            dir,
            {
              ...structuredClone(config),
              mode: "observe",
              vms: [],
              autoLogin: false,
            },
            { fresh: true },
          );
          syncDir(accountRoot);
          commit({
            ...registry,
            accounts: [...registry.accounts, entry(id, label)],
          });
          await launch(account(id), true);
        } catch (e) {
          if (!registry.accounts.some((a) => a.id === id)) rootFault();
          throw e;
        }
        return { id };
      });
    },
    async save(id, cookie) {
      guard(id, "save");
      return child(id).onboarding.save(cookie);
    },
    async check(id, wakeRevision) {
      guard(id, "check");
      return child(id).onboarding.check(wakeRevision);
    },
    async select(id, vm, revision) {
      guard(id, "select");
      return child(id).onboarding.select(vm, revision);
    },
    async finish(id) {
      guard(id, "finish");
      return child(id).onboarding.finish();
    },
    async rename(id, label) {
      writable();
      account(id);
      if (!labelOK(label)) throw fault("LABEL_INVALID");
      update(id, { label });
    },
    async control(id, action) {
      const a = account(id);
      if (["enable", "disable", "restore"].includes(action)) {
        writable();
        if (a.removed && action !== "restore") throw fault("ACCOUNT_REMOVED");
        // A startup-blocked namespace has no running engine to pause. Do not
        // reconstruct its missing ledger merely to change registry metadata.
        children.get(id)?.latchPause();
        update(
          id,
          action === "restore"
            ? { removed: false, enabled: true }
            : { enabled: action === "enable" },
        );
        children.get(id)?.refreshPushState?.();
        return;
      }
      guard(id, action);
      if (
        ![
          "pause",
          "resume",
          "observe",
          "approve",
          "policy_once",
          "policy_retry",
          "reset-login-breaker",
          "check",
          "archive",
          "test-notification",
          "notifications_on",
          "notifications_off",
          "clear-alert-history",
          "vm_wake_on",
          "vm_wake_off",
          "auto_relogin_on",
          "auto_relogin_off",
          "status",
          "ops",
          "pending",
          "history",
        ].includes(action)
      )
        throw fault("UNKNOWN_COMMAND");
      return child(id).control(action);
    },
    async credentialsLogin(id, input = {}) {
      writable();
      const a = account(id);
      if (a.removed) throw fault("ACCOUNT_REMOVED");
      const c = child(id);
      const enableIfDisabled = input.enableIfDisabled !== false;
      if (!a.enabled) {
        if (!enableIfDisabled) throw fault("ACCOUNT_DISABLED");
        await manager.control(id, "enable");
      }
      const boundVmId = a.boundVmId || c.onboarding.status().activeVM?.id || null;
      return c.loginWithCredentials({
        email: input.email,
        password: input.password,
        save: input.save !== false,
        autoRelogin: input.autoRelogin !== false,
        useSaved: input.useSaved === true,
        boundVmId,
        resume: false,
      });
    },
    async credentialsClear(id) {
      writable();
      const a = account(id);
      if (a.removed) throw fault("ACCOUNT_REMOVED");
      return child(id).clearCredentials();
    },
    async remove(id) {
      writable();
      account(id);
      const c = children.get(id);
      if (c && !c.status().paused) throw fault("PAUSE_REQUIRED");
      c?.latchPause();
      update(id, { removed: true, enabled: false });
      c?.refreshPushState?.();
    },
  };
  function accountCookieView(a) {
    return buildAccountCookieView({
      id: a.id,
      label: a.label,
      enabled: a.enabled,
      removed: a.removed,
      onboarding: children.get(a.id)?.onboarding.status() || blockedOnboarding(),
      ops: children.get(a.id)?.ops() || blockedSnapshot(),
    });
  }
  const museBridge =
    options.museCli ||
    createMuseCliBridge({
      runtimeRoot: path.join(dataDir, "muse-cli-runtime"),
      ...(options.museCliOptions || {}),
    });
  function resolveMuseContextGetter(id) {
    if (!ready) throw fault("STARTING");
    let target;
    if (id !== null && id !== undefined) {
      target = account(id);
    } else {
      target = registry.accounts.find((x) => x.id === "default" && !x.removed);
      if (!target) {
        const active = registry.accounts.filter((x) => !x.removed && x.enabled);
        if (active.length === 1) target = active[0];
        else if (active.length === 0) throw fault("ACCOUNT_NOT_FOUND");
        else throw fault("ACCOUNT_REQUIRED");
      }
    }
    if (target.removed) throw fault("ACCOUNT_REMOVED");
    if (!target.enabled) throw fault("ACCOUNT_DISABLED");
    const c = child(target.id);
    return () => c.museContext();
  }
  const agentApi = {
    listAccounts() {
      if (!ready) throw fault("STARTING");
      return {
        ok: true,
        multiAccount: true,
        globalPaused: registry.globalPaused,
        storageBlocked,
        checkedAt: Date.now(),
        accounts: registry.accounts.map((a) => accountCookieView(a)),
      };
    },
    cookieStatus(id) {
      if (!ready) throw fault("STARTING");
      const a = account(id);
      return {
        ok: true,
        globalPaused: registry.globalPaused,
        storageBlocked,
        checkedAt: Date.now(),
        account: accountCookieView(a),
      };
    },
    async cookieCheck(id) {
      if (!ready) throw fault("STARTING");
      guard(id, "check");
      await child(id).control("check");
      return agentApi.cookieStatus(id);
    },
    async renewCookie(id, { cookie, mode = "preserve", resume = true, enableIfDisabled = false } = {}) {
      if (!ready) throw fault("STARTING");
      if (!["preserve", "approve", "observe"].includes(mode) || typeof resume !== "boolean" || typeof enableIfDisabled !== "boolean") {
        throw fault("BAD_REQUEST");
      }
      normalizeCookie(cookie);
      writable();
      const a = account(id);
      if (a.removed) throw fault("ACCOUNT_REMOVED");
      if (!a.enabled && !enableIfDisabled) throw fault("ACCOUNT_DISABLED");
      const c = child(id);
      const boundVmId = a.boundVmId || c.onboarding.status().activeVM?.id;
      if (!boundVmId) throw fault("EXPLICIT_VM_REQUIRED");
      if (!a.enabled && enableIfDisabled) {
        await manager.control(id, "enable");
      }
      const res = await c.renewCookie({ cookie, mode, resume, boundVmId });
      const latest = account(id);
      return {
        ...res,
        globalPaused: registry.globalPaused,
        storageBlocked,
        checkedAt: Date.now(),
        account: accountCookieView(latest),
      };
    },
    async passwordRelogin(id, input = {}) {
      if (!ready) throw fault("STARTING");
      const mode = input.mode ?? "preserve";
      const resume = input.resume ?? true;
      const enableIfDisabled = input.enableIfDisabled ?? false;
      const save = input.save ?? true;
      const autoRelogin = input.autoRelogin ?? true;
      const useSaved = input.useSaved !== undefined ? input.useSaved : (!input.email && !input.password);
      if (
        !["preserve", "approve", "observe"].includes(mode) ||
        typeof resume !== "boolean" ||
        typeof enableIfDisabled !== "boolean" ||
        typeof save !== "boolean" ||
        typeof autoRelogin !== "boolean" ||
        typeof useSaved !== "boolean"
      ) {
        throw fault("BAD_REQUEST");
      }
      writable();
      const a = account(id);
      if (a.removed) throw fault("ACCOUNT_REMOVED");
      if (!a.enabled && !enableIfDisabled) throw fault("ACCOUNT_DISABLED");
      const c = child(id);
      const boundVmId = a.boundVmId || c.onboarding.status().activeVM?.id;
      if (!boundVmId) throw fault("EXPLICIT_VM_REQUIRED");
      if (!a.enabled && enableIfDisabled) {
        await manager.control(id, "enable");
      }
      const res = await c.loginWithCredentials({
        email: input.email,
        password: input.password,
        save,
        autoRelogin,
        useSaved,
        boundVmId,
        resume,
        mode,
      });
      const latest = account(id);
      return {
        ok: true,
        loggedIn: res.loggedIn,
        autoBound: res.autoBound,
        resumed: res.resumed,
        ...(res.resumeBlockedReason ? { resumeBlockedReason: res.resumeBlockedReason } : {}),
        previousMode: res.previousMode,
        mode: res.mode,
        globalPaused: registry.globalPaused,
        storageBlocked,
        checkedAt: Date.now(),
        account: accountCookieView(latest),
      };
    },
    museThreads(id, input = {}) {
      return museBridge.threads(resolveMuseContextGetter(id), input);
    },
    museSend(id, input = {}) {
      return museBridge.send(resolveMuseContextGetter(id), input);
    },
    museHistory(id, input = {}) {
      return museBridge.history(resolveMuseContextGetter(id), input);
    },
    museCli(id, input = {}) {
      return museBridge.cli(resolveMuseContextGetter(id), input);
    },
  };
  const facade = {
    status,
    save: async () => {
      throw fault("ACCOUNT_REQUIRED");
    },
    check: async () => {
      throw fault("ACCOUNT_REQUIRED");
    },
    select: async () => {
      throw fault("ACCOUNT_REQUIRED");
    },
    finish: async () => {
      throw fault("ACCOUNT_REQUIRED");
    },
  };
  async function launch(a, fresh = false) {
    if (blocked.has(a.id)) return;
    const dir = path.join(accountRoot, a.id);
    try {
      const c = await startService({
        ...options,
        dataDir: dir,
        secretsDir: path.join(secretsDir, "accounts", a.id),
        notificationSecretsDir: options.notificationSecretsDir ?? secretsDir,
        notificationPrefs: notifPrefs,
        museCli: museBridge,
        canWake: (vmId, firstSelection = false) => !stopped && !storageBlocked && !registry.globalPaused &&
          (account(a.id).boundVmId === vmId || (firstSelection && account(a.id).boundVmId === null &&
            !registry.accounts.some(other => other.boundVmId === vmId))),
        notificationOptions: {
          ...options.notificationOptions,
          accountLabel: () => account(a.id).label,
        },
        accountId: a.id,
        accountActive: () => {
          const cur = registry.accounts.find((x) => x.id === a.id);
          return Boolean(cur && cur.enabled && !cur.removed);
        },
        config: namespaceConfig(dir, config, a.id),
        admin: null,
        startPaused: fresh || registry.globalPaused || !a.enabled || a.removed,
        activationGuard: (active) => reserve(a.id, active),
        controlGuard: (action) => guard(a.id, action),
      });
      children.set(a.id, c);
      if (stopped || storageBlocked) {
        try {
          c.latchPause();
        } catch {}
        if (stopped) await c.stop();
      }
    } catch {
      blocked.add(a.id);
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
      let req;
      try {
        req = JSON.parse(input.slice(0, input.indexOf("\n")));
        if (
          !req ||
          typeof req.command !== "string" ||
          Object.keys(req).some((k) => !["command", "accountId"].includes(k)) ||
          (req.accountId !== undefined && !exact(ID, req.accountId))
        )
          throw 0;
      } catch {
        peer.end(JSON.stringify({ ok: false, error: "BAD_REQUEST" }) + "\n");
        return;
      }
      Promise.resolve()
        .then(() => {
          if (!ready) throw fault("STARTING");
          return req.accountId === undefined
            ? control(req.command)
            : manager.control(req.accountId, req.command);
        })
        .then(
          (result) => {
            if (!peer.destroyed)
              peer.end(JSON.stringify({ ok: true, result }) + "\n");
          },
          (e) => {
            if (!peer.destroyed)
              peer.end(
                JSON.stringify({ ok: false, error: publicError(e) }) + "\n",
              );
          },
        );
    });
  });
  function publicError(e) {
    return [
      "STARTING",
      "STOPPING",
      "BUSY",
      "ACCOUNT_REQUIRED",
      "ACCOUNT_NOT_FOUND",
      "ACCOUNT_REMOVED",
      "ACCOUNT_DISABLED",
      "ACCOUNT_STORAGE_BLOCKED",
      "GLOBAL_PAUSED",
      "STATE_WRITE_FAILED",
      "OBSERVE_PAUSE_REQUIRED",
      "PAUSE_REQUIRED",
      "LOGIN_TERMINAL",
      "EXPLICIT_VM_REQUIRED",
      "UNKNOWN_COMMAND",
    ].includes(e?.code)
      ? e.code
      : "COMMAND_FAILED";
  }
  function unlinkOwned() {
    try {
      const s = fs.lstatSync(socket);
      if (s.ino === owned.ino && s.dev === owned.dev) fs.unlinkSync(socket);
    } catch {}
  }
  async function stop() {
    if (stopped) return;
    stopped = true;
    ready = false;
    clearInterval(heartbeatTimer);
    // Close every engine synchronously before awaiting any long-running IO. A normal
    // process stop is not an operator pause and must not rewrite resume intent.
    const stopping = [...children.values()].map((c) => c.stop());
    await createGate.close();
    await adminServer?.stop();
    await Promise.all(stopping);
    for (const peer of peers) peer.destroy();
    await new Promise((r) => server.close(r));
    unlinkOwned();
    try {
      fs.unlinkSync(path.join(dataDir, "heartbeat.json"));
    } catch {}
  }
  // This claim must precede registry reads, migration, namespace initialization and all upstream IO.
  await claim(server, socket);
  owned = fs.lstatSync(socket);
  try {
    registry = initializeRoot(dataDir, config);
    notifPrefs = new NotificationPrefs(dataDir);
    // Once the manifest exists, the migration journal must never resurrect older metadata.
    if (exists(path.join(dataDir, ".multi-migration.json"))) {
      fs.unlinkSync(path.join(dataDir, ".multi-migration.json"));
      syncDir(dataDir);
    }
    // Unknown namespaces or cross-account binding disagreement are root integrity faults.
    for (const id of fs.readdirSync(accountRoot)) {
      if (!registry.accounts.some((a) => a.id === id))
        throw fault("REGISTRY_NAMESPACE_MISMATCH");
      directory(path.join(accountRoot, id));
    }
    for (const a of registry.accounts) {
      const dir = path.join(accountRoot, a.id);
      if (!exists(dir)) {
        blocked.add(a.id);
        continue;
      }
      directory(dir);
      for (const file of fs.readdirSync(dir)) {
        const st = fs.lstatSync(path.join(dir, file));
        if (st.isSymbolicLink()) throw fault("NAMESPACE_UNSAFE");
      }
      if (REQUIRED.some((f) => !exists(path.join(dir, f)))) {
        blocked.add(a.id);
        continue;
      }
      let doc;
      try {
        for (const f of REQUIRED) regular(path.join(dir, f));
        doc = readJSON(path.join(dir, "onboarding.json"));
      } catch {
        blocked.add(a.id);
        continue;
      }
      if (doc?.active?.vm?.id && doc.active.vm.id !== a.boundVmId)
        throw fault("VM_BINDING_MISMATCH");
      if (a.id === "default" && exists(path.join(dir, "legacy-config.json"))) {
        let cfg;
        try {
          cfg = namespaceConfig(dir, config, a.id);
        } catch (e) {
          // Local read/parse failures block only this account. Namespace safety
          // and the binding checks below remain global integrity failures.
          if (!["STATE_CORRUPT", "CONFIG_INVALID"].includes(e?.code)) throw e;
          blocked.add(a.id);
          continue;
        }
        if (
          !doc?.active &&
          (cfg.vms.length > 1 ||
            (cfg.vms[0]?.id && cfg.vms[0].id !== a.boundVmId))
        )
          throw fault("VM_BINDING_MISMATCH");
      }
    }
    await Promise.all(registry.accounts.map((a) => launch(a)));
    if (admin)
      adminServer = await createAdmin({
        ...admin,
        controller: facade,
        operations: { snapshot, control },
        accounts: manager,
        agent: agentApi,
      });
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
        rootFault();
      }
    }, 5000);
    ready = true;
  } catch (e) {
    await stop();
    throw e;
  }
  return {
    status,
    ops: snapshot,
    control,
    accounts: manager,
    controller: facade,
    admin: adminServer,
    stop,
  };
}
module.exports = { startMultiService, REGISTRY_FILE, LEGACY_FILES };
