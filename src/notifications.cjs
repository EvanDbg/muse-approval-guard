"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { atomicJSON, fault } = require("./state.cjs");

const HOUR = 3600000, GRACE = 300000, LIMIT = 24, BODY_LIMIT = 65536;
const ORDINARY_GRACE = 600000, ORDINARY_COOLDOWN = 7200000;
const MAX_ATTEMPTS = 5, TIMEOUT = 10000;
const LEVELS = Object.freeze({
  STORAGE_FAILED: 3, AUTH_BLOCKED: 3, RATE_LIMITED: 2, UNCERTAIN_OLD: 2,
  CAPACITY_WARNING: 2, UPSTREAM_FAILED: 1, READBACK_FAILED: 1,
  TOUCH_FAILED: 1, TOUCH_STALE: 1,
});
const CODES = Object.keys(LEVELS);
const ERRORS = new Set(["CONFIG_INVALID", "STATE_CORRUPT", "STATE_WRITE_FAILED", "CLOCK_INVALID",
  "DELIVERY_FAILED", "DELIVERY_TIMEOUT", "BODY_TOO_LARGE", "RECEIPT_INVALID", "RATE_LIMITED", "CLOSED", "OUTBOX_FULL"]);
const AUTH = new Set(["NO_SESSION", "HTTP_401", "HTTP_403", "NO_CREDENTIALS", "LOGIN_BREAKER",
  "LOGIN_TERMINAL", "LOGIN_OTP_UNCERTAIN", "NO_MATCH", "CAPTCHA", "COOKIES_INVALID"]);
const RATE = new Set(["HTTP_429", "RATE_LIMIT", "RATE_LIMITED"]);
const REASONS = new Set([...AUTH, ...RATE, "STATE_WRITE_FAILED", "STATE_CORRUPT", "NOT_CHECKED",
  "EXPLICIT_VM_REQUIRED", "UPSTREAM_UNAVAILABLE", "READBACK_DEGRADED"]);
const record = x => !!x && typeof x === "object" && !Array.isArray(x);
const timestamp = x => typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= 8640000000000000;
const nullableTime = x => x === null || timestamp(x);
const integer = x => Number.isSafeInteger(x) && x >= 0;
const count = x => integer(x) ? Math.min(x, 1000000000) : 0;
const chatID = x => typeof x === "string" && /^-?[1-9][0-9]{0,15}$/.test(x) && Number.isSafeInteger(Number(x));
const keys = (x, allowed) => record(x) && Object.keys(x).length === allowed.length && allowed.every(k => Object.hasOwn(x, k));
const codeMap = (x, validate) => record(x) && Object.keys(x).length <= CODES.length &&
  Object.entries(x).every(([k, v]) => CODES.includes(k) && validate(v));
const delay = attempts => Math.min(900000, 30000 * 2 ** Math.max(0, attempts - 1));
const empty = () => ({ version: 1, sequence: 0, active: {}, candidates: {}, cooldowns: {}, outbox: [],
  lastSentAt: null, lastError: null, lastReceipt: null });

// Open with O_NOFOLLOW and validate the opened inode, not just a prior path stat.
function privateJSON(file, maxBytes, config = false) {
  let fd;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw fault("INVALID_FILE");
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const s = fs.fstatSync(fd);
    if (!s.isFile() || s.size > maxBytes || (config && (s.mode & 0o077))) throw fault("INVALID_FILE");
    const bytes = Buffer.alloc(maxBytes + 1);
    let total = 0, read;
    while (total <= maxBytes && (read = fs.readSync(fd, bytes, total, bytes.length - total, null)) > 0) total += read;
    if (total > maxBytes) throw fault("INVALID_FILE");
    return JSON.parse(bytes.subarray(0, total).toString("utf8"));
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}
function validConfig(c) {
  return record(c) && Object.keys(c).every(k => ["version", "enabled", "botToken", "chatId", "messageThreadId"].includes(k)) &&
    c.version === 1 && c.enabled === true && typeof c.botToken === "string" &&
    /^[1-9][0-9]{4,15}:[A-Za-z0-9_-]{20,128}$/.test(c.botToken) && chatID(c.chatId) &&
    (!Object.hasOwn(c, "messageThreadId") || (Number.isSafeInteger(c.messageThreadId) && c.messageThreadId > 0));
}
function validState(s) {
  if (!keys(s, ["version", "sequence", "active", "candidates", "cooldowns", "outbox", "lastSentAt", "lastError", "lastReceipt"]) ||
    s.version !== 1 || !integer(s.sequence) || !nullableTime(s.lastSentAt) ||
    !(s.lastError === null || ERRORS.has(s.lastError)) ||
    !codeMap(s.active, v => keys(v, ["since", "lastSentAt", "lastQueuedAt"]) && timestamp(v.since) && nullableTime(v.lastSentAt) && nullableTime(v.lastQueuedAt)) ||
    !codeMap(s.candidates, timestamp) || !codeMap(s.cooldowns, timestamp) ||
    !Array.isArray(s.outbox) || s.outbox.length > LIMIT) return false;
  if (s.lastReceipt !== null && !(keys(s.lastReceipt, ["messageId", "chatId"]) &&
    Number.isSafeInteger(s.lastReceipt.messageId) && s.lastReceipt.messageId > 0 && chatID(s.lastReceipt.chatId))) return false;
  if ((s.lastSentAt === null) !== (s.lastReceipt === null)) return false;
  const ids = new Set();
  return s.outbox.every(e => {
    if (!keys(e, ["id", "code", "kind", "since", "at", "count", "duration", "attempts", "nextAt", "intentAt"]) ||
      !integer(e.id) || e.id < 1 || e.id > s.sequence || ids.has(e.id) ||
      !(CODES.includes(e.code) || e.code === "TEST") || !["ALERT", "REMINDER", "RECOVERY", "TEST"].includes(e.kind) ||
      ((e.kind === "TEST") !== (e.code === "TEST")) || !timestamp(e.since) || !timestamp(e.at) ||
      !integer(e.count) || e.count > 1000000000 || !timestamp(e.duration) ||
      !integer(e.attempts) || e.attempts > MAX_ATTEMPTS || !timestamp(e.nextAt) || !nullableTime(e.intentAt)) return false;
    ids.add(e.id); return true;
  });
}

// This projection is the only snapshot boundary. No raw upstream text is retained.
function project(s) {
  s = record(s) ? s : {};
  const time = v => timestamp(v) ? v : null;
  return {
    now: time(s.now), paused: s.paused === true,
    upstream: ["healthy", "blocked", "degraded"].includes(s.upstream) ? s.upstream : null,
    reason: REASONS.has(s.reason) ? s.reason : null,
    loginTerminal: typeof s.loginTerminal === "string" && s.loginTerminal.length > 0 ?
      (RATE.has(s.loginTerminal) ? "RATE_LIMITED" : "LOGIN_TERMINAL") : null,
    lastPoll: time(s.lastPoll), uncertain: count(s.uncertain), oldestUncertainAt: time(s.oldestUncertainAt),
    retryWaiting: count(s.retryWaiting), readbackDegraded: s.readbackDegraded === true || count(s.readbackDegraded) > 0,
    stateBytes: count(s.stateBytes), submissionCount: count(s.submissionCount), archivedCount: count(s.archivedCount),
    capacityWarning: s.capacityWarning === true, sessionTouchEnabled: s.sessionTouchEnabled === true,
    lastTouchError: typeof s.lastTouchError === "string" && s.lastTouchError.length > 0 ? "TOUCH_FAILED" : null,
    lastTouch: time(s.lastTouch), nextTouchAt: time(s.nextTouchAt), storageFailed: s.storageFailed === true,
  };
}

class Notifications {
  #file; #config = null; #clock; #fetch; #state = empty(); #configError = null;
  #storageError = null; #clockError = null; #corrupt = false; #closed = false;
  #flight = null; #controller = null; #sending = null;
  #accountId = null; #accountLabel; #pushEnabled = true; #pushPolicy = "legacy";
  constructor({ dataDir, secretsDir, clock = Date.now, fetchImpl = globalThis.fetch, accountId, accountLabel, pushPolicy = "legacy" } = {}) {
    if (accountId !== undefined) {
      if (typeof accountId !== 'string' || !/^(?:default|[a-f0-9]{32})$/.test(accountId) || accountId.includes('\n')) throw fault('CONFIG_INVALID');
      this.#accountId = accountId;
      this.#accountLabel = accountLabel;
    }
    if (pushPolicy !== "legacy" && pushPolicy !== "cookie_once") throw fault("CONFIG_INVALID");
    this.#pushPolicy = pushPolicy;
    this.#clock = clock; this.#fetch = fetchImpl;
    if (secretsDir === undefined || secretsDir === null) return;
    try {
      const c = privateJSON(path.join(secretsDir, "notifications.json"), 8192, true);
      if (!validConfig(c)) throw fault("CONFIG_INVALID");
      this.#config = c;
    } catch (e) {
      if (e?.code !== "ENOENT") this.#configError = "CONFIG_INVALID";
      return;
    }
    try {
      if (typeof dataDir !== "string" || !dataDir) throw fault("STATE_WRITE_FAILED");
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      this.#file = path.join(dataDir, "notifications-state.json");
      let s;
      try { s = privateJSON(this.#file, BODY_LIMIT); }
      catch (e) {
        if (e?.code === "ENOENT") s = empty();
        else { this.#corrupt = true; this.#storageError = "STATE_CORRUPT"; return; }
      }
      if (!validState(s)) { this.#corrupt = true; this.#storageError = "STATE_CORRUPT"; return; }
      this.#state = s;
      this.#commit(structuredClone(s));
    } catch { this.#storageError = "STATE_WRITE_FAILED"; }
  }
  #now() {
    try {
      const n = this.#clock();
      if (!timestamp(n)) throw 0;
      this.#clockError = null; return n;
    } catch { this.#clockError = "CLOCK_INVALID"; return null; }
  }
  #commit(s) {
    if (this.#corrupt || !this.#file) return false;
    try {
      if (!validState(s) || Buffer.byteLength(JSON.stringify(s)) > BODY_LIMIT) throw 0;
      atomicJSON(this.#file, s);
      this.#state = s; this.#storageError = null; return true;
    } catch { this.#storageError = "STATE_WRITE_FAILED"; return false; }
  }
  #enqueue(s, code, kind, since, now, amount = 0) {
    if (s.outbox.some(e => e.code === code && e.kind === kind && e.since === since)) return true;
    const level = code === "TEST" ? 0 : LEVELS[code];
    if (s.outbox.length >= LIMIT) {
      // Never evict a pending send or an event with equal/higher severity.
      const victim = s.outbox.filter(e => e.id !== this.#sending && (e.code === "TEST" ? 0 : LEVELS[e.code]) < level)
        .sort((a, b) => (a.code === "TEST" ? 0 : LEVELS[a.code]) - (b.code === "TEST" ? 0 : LEVELS[b.code]) || a.at - b.at)[0];
      if (!victim) return false;
      s.outbox = s.outbox.filter(e => e.id !== victim.id);
    }
    if (s.sequence === Number.MAX_SAFE_INTEGER) return false;
    s.outbox.push({ id: ++s.sequence, code, kind, since, at: now, count: count(amount),
      duration: Math.max(0, now - since), attempts: 0, nextAt: now, intentAt: null });
    return true;
  }
  #allowsPush(code, kind, incident) {
    if (!this.#pushEnabled) return false;
    if (this.#pushPolicy === "cookie_once") {
      return code === "AUTH_BLOCKED" && kind === "ALERT" && incident?.lastSentAt === null;
    }
    return true;
  }
  #outboxEventAllowed(e) {
    if (e.id === this.#sending || e.kind === "TEST") return true;
    if (!this.#pushEnabled) return false;
    if (this.#pushPolicy === "cookie_once") {
      return e.code === "AUTH_BLOCKED" && e.kind === "ALERT";
    }
    return true;
  }
  setPushEnabled(enabled) {
    this.#pushEnabled = Boolean(enabled);
    if (!this.#corrupt && this.#file) {
      const s = structuredClone(this.#state);
      const filtered = s.outbox.filter(e => this.#outboxEventAllowed(e));
      if (filtered.length !== s.outbox.length) {
        s.outbox = filtered;
        this.#commit(s);
      }
    }
  }
  get pushEnabled() {
    return this.#pushEnabled;
  }
  get pushPolicy() {
    return this.#pushPolicy;
  }
  observe(snapshot) {
    if (!this.#config || this.#closed || this.#corrupt) return this.status();
    const now = this.#now(); if (now === null) return this.status();
    const p = project(snapshot), s = structuredClone(this.#state);
    s.outbox = s.outbox.filter(e => this.#outboxEventAllowed(e));
    const old = t => t !== null && t <= now && now - t > GRACE;
    const auth = AUTH.has(p.reason) || p.loginTerminal === "LOGIN_TERMINAL";
    const rate = RATE.has(p.reason) || p.loginTerminal === "RATE_LIMITED";
    const storage = p.storageFailed || ["STATE_WRITE_FAILED", "STATE_CORRUPT"].includes(p.reason);
    const sustained = (code, bad) => {
      if (!bad) { delete s.candidates[code]; return false; }
      if (!Object.hasOwn(s.candidates, code)) s.candidates[code] = now;
      return now >= s.candidates[code] && now - s.candidates[code] >= ORDINARY_GRACE;
    };
    const upstreamBad = !p.paused && !auth && !rate && !storage &&
      ((["degraded", "blocked"].includes(p.upstream) && !["NOT_CHECKED", "EXPLICIT_VM_REQUIRED"].includes(p.reason)) ||
        (p.upstream === "healthy" && old(p.lastPoll)));
    const flags = {
      STORAGE_FAILED: storage, AUTH_BLOCKED: auth, RATE_LIMITED: rate,
      UNCERTAIN_OLD: p.uncertain > 0 && old(p.oldestUncertainAt), CAPACITY_WARNING: p.capacityWarning,
      UPSTREAM_FAILED: sustained("UPSTREAM_FAILED", upstreamBad),
      READBACK_FAILED: sustained("READBACK_FAILED", !p.paused && p.readbackDegraded),
      TOUCH_FAILED: sustained("TOUCH_FAILED", !p.paused && p.sessionTouchEnabled && p.lastTouchError !== null),
      TOUCH_STALE: sustained("TOUCH_STALE", !p.paused && p.sessionTouchEnabled && old(p.nextTouchAt) &&
        (p.lastTouch === null || p.lastTouch < p.nextTouchAt)),
    };
    for (const code of CODES) {
      let incident = s.active[code];
      if (flags[code]) {
        if (!incident) {
          // Do not announce an obsolete recovery after the condition has returned.
          s.outbox = s.outbox.filter(e => e.code !== code || e.kind !== "RECOVERY" || e.id === this.#sending);
          incident = s.active[code] = { since: now, lastSentAt: null, lastQueuedAt: null };
        }
        const kind = incident.lastSentAt === null ? "ALERT" : "REMINDER";
        const last = s.cooldowns[code];
        const cooldownOk = last === undefined || now - last >= (LEVELS[code] === 1 ? ORDINARY_COOLDOWN : HOUR);
        if (this.#allowsPush(code, kind, incident) && cooldownOk &&
          !s.outbox.some(e => e.code === code && e.kind !== "RECOVERY")) {
          const amount = code === "UNCERTAIN_OLD" ? p.uncertain : code === "CAPACITY_WARNING" ? p.submissionCount : 0;
          if (this.#enqueue(s, code, kind, incident.since, now, amount)) {
            incident.lastQueuedAt = now; s.cooldowns[code] = now;
          }
        }
      } else if (incident) {
        const attempted = s.outbox.some(e => e.code === code && e.since === incident.since && e.attempts > 0 && e.kind !== "RECOVERY");
        s.outbox = s.outbox.filter(e => e.code !== code || e.kind === "RECOVERY" || e.id === this.#sending);
        // Ordinary clears (including pause) are silent, not evidence of a healthy connection.
        if (this.#allowsPush(code, "RECOVERY", incident) && LEVELS[code] !== 1 && (incident.lastSentAt !== null || attempted) && !s.outbox.some(e => e.code === code && e.kind === "RECOVERY"))
          this.#enqueue(s, code, "RECOVERY", incident.since, now);
        delete s.active[code];
        if (this.#pushPolicy === "cookie_once" && code === "AUTH_BLOCKED") {
          delete s.cooldowns[code];
        }
      }
    }
    if (this.#storageError || JSON.stringify(s) !== JSON.stringify(this.#state)) this.#commit(s);
    return this.status();
  }
  status() {
    const configured = this.#config !== null;
    const lastError = this.#configError || this.#storageError || this.#clockError || this.#state.lastError;
    const pending = this.#state.outbox.length;
    return { enabled: configured, configured,
      delivery: !configured && !lastError ? "disabled" : lastError ? "failed" : pending ? "pending" :
        this.#state.lastSentAt !== null ? "ok" : "idle",
      pending, lastSentAt: this.#state.lastSentAt, lastError,
      active: CODES.filter(code => Object.hasOwn(this.#state.active, code)).map(code => ({
        code, since: this.#state.active[code].since, lastSentAt: this.#state.active[code].lastSentAt,
      })), lastReceipt: this.#state.lastReceipt ? { ...this.#state.lastReceipt } : null };
  }
  flush() {
    if (this.#flight) return this.#flight;
    if (!this.#config || this.#closed || this.#corrupt) return Promise.resolve(this.status());
    this.#flight = this.#flushOne().finally(() => { this.#flight = null; });
    return this.#flight;
  }
  async test() {
    if (!this.#config || this.#closed || this.#corrupt) return this.status();
    const now = this.#now(); if (now === null) return this.status();
    const s = structuredClone(this.#state);
    // Repeated button presses share an existing test, rather than bypassing retry limits.
    if (!s.outbox.some(e => e.kind === "TEST") && !this.#enqueue(s, "TEST", "TEST", now, now)) {
      s.lastError = "OUTBOX_FULL"; this.#commit(s); return this.status();
    }
    if (!this.#commit(s)) return this.status();
    if (this.#flight) await this.#flight;
    return this.flush();
  }
  async #flushOne() {
    const now = this.#now(); if (now === null) return this.status();
    const s = structuredClone(this.#state);
    // Retire v1 ordinary recoveries and disallowed events, including retry intents, before selecting a send.
    // The existing commit below must persist this removal before any request leaves.
    s.outbox = s.outbox.filter(e => (e.kind !== "RECOVERY" || LEVELS[e.code] !== 1) && this.#outboxEventAllowed(e));
    // A crash after the final intent must not grant unbounded additional attempts.
    if (s.outbox.some(e => e.attempts >= MAX_ATTEMPTS)) s.lastError = "DELIVERY_FAILED";
    s.outbox = s.outbox.filter(e => e.attempts < MAX_ATTEMPTS);
    const e = s.outbox.filter(e => e.nextAt <= now).sort((a, b) =>
      (b.code === "TEST" ? 4 : LEVELS[b.code]) - (a.code === "TEST" ? 4 : LEVELS[a.code]) || a.id - b.id)[0];
    if (!e) {
      if (s.outbox.length !== this.#state.outbox.length || this.#storageError) this.#commit(s);
      return this.status();
    }
    e.attempts++; e.intentAt = now; e.nextAt = now + delay(e.attempts);
    // Intent must be durable BEFORE a request can leave this process.
    if (!this.#commit(s)) return this.status();
    this.#sending = e.id;
    let result, error = null;
    try { result = await this.#send(e); }
    catch (err) { error = { code: ERRORS.has(err?.code) ? err.code : "DELIVERY_FAILED",
      retryAfter: integer(err?.retryAfter) ? Math.min(HOUR, Math.max(1000, err.retryAfter)) : null }; }
    const after = this.#now();
    const at = after === null ? now : Math.max(now, after);
    // observe() may have changed the queue during I/O: never overwrite its changes.
    const next = structuredClone(this.#state), event = next.outbox.find(x => x.id === e.id);
    if (!error) {
      next.outbox = next.outbox.filter(x => x.id !== e.id);
      next.lastSentAt = at; next.lastReceipt = result; next.lastError = null;
      if (e.code !== "TEST" && e.kind !== "RECOVERY")
        next.cooldowns[e.code] = Math.max(next.cooldowns[e.code] ?? 0, at);
      const active = next.active[e.code];
      if (active && active.since === e.since && e.kind !== "RECOVERY") active.lastSentAt = at;
    } else {
      next.lastError = error.code;
      if (event) {
        event.intentAt = null;
        event.nextAt = at + Math.max(delay(event.attempts), error.retryAfter || 0);
        if (event.attempts >= MAX_ATTEMPTS) next.outbox = next.outbox.filter(x => x.id !== event.id);
      }
    }
    this.#commit(next); this.#sending = null;
    return this.status();
  }
  #accountLines(kind) {
    if (this.#accountId === null) return "";
    const id = `account_id=${this.#accountId}\n`;
    if (kind !== "ALERT" && kind !== "REMINDER") return id;
    // Resolve at delivery so renames take effect without copying labels to the outbox.
    try {
      const label = this.#accountLabel?.();
      if (typeof label !== "string" || label.length > 128) return id;
      const text = label.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ").replace(/\p{Bidi_Control}/gu, "").trim();
      if (!text || /@|:\/\/|(?:password|cookie|token|hatch_sess|密码|密钥)\s*[:：=]/iu.test(text)) return id;
      return `账号备注：${text}\n${id}`;
    } catch {
      return id;
    }
  }
  async #send(e) {
    const controller = new AbortController(); this.#controller = controller;
    let reader, timer;
    const cancelReader = () => { try { Promise.resolve(reader?.cancel()).catch(() => {}); } catch {} };
    const abort = () => { cancelReader(); };
    controller.signal.addEventListener("abort", abort, { once: true });
    const interrupted = new Promise((_, reject) => {
      controller.signal.addEventListener("abort", () => reject(fault(this.#closed ? "CLOSED" : "DELIVERY_TIMEOUT")), { once: true });
    });
    timer = setTimeout(() => controller.abort(), TIMEOUT);
    const url = `https://api.telegram.org/bot${this.#config.botToken}/sendMessage`;
    const body = { chat_id: this.#config.chatId,
      text: `Muse Approval Guard\n${this.#accountLines(e.kind)}${e.kind} ${e.code}\ncount=${e.count}\nduration_ms=${Math.floor(e.duration)}\nat_ms=${Math.floor(e.at)}\n` +
        (e.kind === "RECOVERY" ? "Condition cleared; review local service status." :
          e.kind === "TEST" ? "Operator-requested notification test." : "Manual action: review local service status; resolve before resuming."),
      disable_web_page_preview: true };
    if (this.#config.messageThreadId !== undefined) body.message_thread_id = this.#config.messageThreadId;
    const work = async () => {
      const response = await this.#fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body), signal: controller.signal, redirect: "error", credentials: "omit", cache: "no-store" });
      if (controller.signal.aborted) { try { Promise.resolve(response?.body?.cancel()).catch(() => {}); } catch {} throw fault("CLOSED"); }
      if (!response || response.redirected || (response.url && response.url !== url) ||
        !Number.isInteger(response.status) || response.status < 200 || response.status >= 300 && response.status !== 429) {
        try { Promise.resolve(response?.body?.cancel()).catch(() => {}); } catch {}
        throw fault("DELIVERY_FAILED");
      }
      if (!response.body || typeof response.body.getReader !== "function") throw fault("RECEIPT_INVALID");
      reader = response.body.getReader();
      const chunks = []; let length = 0;
      try {
        for (;;) {
          const part = await reader.read(); if (part.done) break;
          if (!(part.value instanceof Uint8Array)) throw fault("RECEIPT_INVALID");
          length += part.value.byteLength;
          if (length > BODY_LIMIT) throw fault("BODY_TOO_LARGE");
          chunks.push(Buffer.from(part.value));
        }
      } catch (err) { cancelReader(); throw err; }
      let json;
      try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
      catch { throw fault("RECEIPT_INVALID"); }
      if (response.status === 429) {
        const seconds = json?.parameters?.retry_after;
        const retryAfter = typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ?
          Math.min(HOUR, Math.max(1000, Math.ceil(seconds) * 1000)) : 30000;
        throw Object.assign(fault("RATE_LIMITED"), { retryAfter });
      }
      const result = json?.result, returnedChat = result?.chat?.id;
      if (json?.ok !== true || !Number.isSafeInteger(result?.message_id) || result.message_id <= 0 ||
        !Number.isSafeInteger(returnedChat) || String(returnedChat) !== this.#config.chatId) throw fault("RECEIPT_INVALID");
      return { messageId: result.message_id, chatId: String(returnedChat) };
    };
    try { return await Promise.race([work(), interrupted]); }
    finally {
      clearTimeout(timer); controller.signal.removeEventListener("abort", abort);
      if (controller.signal.aborted) cancelReader();
      if (this.#controller === controller) this.#controller = null;
    }
  }
  close() {
    this.#closed = true; this.#controller?.abort();
    return this.#flight ? this.#flight.then(() => undefined) : Promise.resolve();
  }
}
module.exports = { Notifications };
