"use strict";
const fs = require("node:fs"), path = require("node:path");
const {atomicJSON, readJSON, fault, uncertainSince} = require("./state.cjs");
const time = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
const choose = (v, allowed) => allowed.includes(v) ? v : null;
const states = ["pending", "uncertain", "approved", "denied", "expired", "cancelled", "timed_out"];
const decisions = ["allow_once", "allow_always", "allow_session", "deny", "deny_always"];
const reasons = ["upstream_id", "expired", "blocked_auth", "gated", "retry_waiting", "resolved", "detail_unavailable", "detail_unknown", "still_pending", "offer_unavailable", "no_unique_scope_offer", "scope_offer_conflict", "intent_pending_readback", "invalid_id", "not_pending", "reader_grant", "connector_disabled", "not_whitelisted", "decision_unavailable", "unsupported_always_scope", "network_advertised_decision", "connector_advertised_decision", "unknown_payload", "conflicting_type", "unknown_permission_fields", "invalid_authorization_context", "conflicting_scope", "conflicting_target", "invalid_eligibility", "conflicting_eligibility", "unsupported_scope", "invalid_decision_options", "missing_decision_options", "invalid_expiration", "invalid_requested_at", "unknown_type", "unknown_destination", ...states];
const codes = ["NOT_CHECKED", "SESSION_IMPORTED_NOT_CHECKED", "POLL_FAILED", "READBACK_DEGRADED", "UPSTREAM_UNAVAILABLE", "EXPLICIT_VM_REQUIRED", "NO_SESSION", "HTTP_401", "HTTP_403", "HTTP_429", "NO_CREDENTIALS", "LOGIN_BREAKER", "LOGIN_TERMINAL", "LOGIN_OTP_UNCERTAIN", "NO_MATCH", "CAPTCHA", "RATE_LIMIT", "COOKIES_INVALID", "STATE_CORRUPT", "STATE_WRITE_FAILED", "SUBMISSION_CAPACITY"];
class Controls {
  constructor(dataDir, config) {
    this.file = path.join(dataDir, "controls.json"); this.config = config;
    this.value = fs.existsSync(this.file) ? readJSON(this.file) : {version: 1, mode: config.mode, policy: null};
    const v = this.value;
    if (!v || v.version !== 1 || !["observe", "approve"].includes(v.mode) || ![null, "retry_always", "allow_once"].includes(v.policy) || Object.keys(v).some(k => !["version", "mode", "policy"].includes(k))) throw fault("STATE_CORRUPT");
    atomicJSON(this.file, this.value);
    this.apply();
  }
  apply() {
    const c = this.config, v = this.value; c.mode = v.mode;
    if (v.policy) {
      c.approvalStrategy = "upstream"; c.hostnames = null;
      c.upstreamRetryPending = v.policy === "retry_always";
      c.decision = v.policy === "retry_always" ? "allow_always" : "allow_once";
      c.upstreamFallbackOnce = v.policy === "retry_always";
      if (v.policy === "retry_always") c.upstreamScope = "destination_domain";
    }
  }
  set(fields) { const next = {...this.value, ...fields}; atomicJSON(this.file, next); this.value = next; this.apply(); }
}
function policy(config) {
  const effective = config.approvalStrategy === "strict" ? "strict" : config.upstreamRetryPending ? "retry_always" : config.decision === "allow_once" ? "allow_once" : "upstream";
  return {effective, description: effective === "retry_always" ? "Global always → fresh pending once → unique typed literal scope; 10/30/60s backoff. Legacy decision/fallback fields are overridden." : effective === "allow_once" ? "Once only; no pending retry or permanent-scope fallback." : effective === "strict" ? "Strict advertised permission validation." : "Global configured decision with definite-rejection fallback.",
    scope: config.upstreamScope, intervalMs: config.intervalMs};
}
function historyRow(key, s, archived = false) {
  const id = key.includes(":") ? key.slice(key.indexOf(":") + 1) : key;
  return {id: /^[A-Za-z0-9_-]{1,128}$/.test(id) ? id : "invalid", status: choose(s.status, states), decision: choose(s.decision, decisions),
    scopeConformity: choose(s.scopeConformity, ["verified", "mismatch", "unknown", "not_applicable"]), at: time(s.at),
    totalAttempts: count(s.totalAttempts ?? s.attempts?.length ?? (s.decision ? 1 : 0)), totalCycles: count(s.totalCycles), archived};
}
function snapshot({config, store, engine, gate, session, archiveMetrics, archiveRows, notifications, alertHistory = [], pushMeta = null, accountCredentials = null}) {
  const entries = Object.entries(store.state.submissions), uncertain = entries.filter(([,s]) => s.status === "uncertain");
  const waiting = uncertain.filter(([,s]) => s.retryWaiting);
  const times = waiting.map(([,s]) => time(s.nextRetryAt)).filter(x => x !== null);
  const stateBytes = Buffer.byteLength(JSON.stringify(store.state));
  const hot = entries.filter(([,s]) => s.status !== "uncertain").map(([k,s]) => historyRow(k,s));
  const rows = archiveRows.map(s => historyRow(s.id, s, true));
  const history = [...hot, ...rows].sort((a,b) => (b.at || 0) - (a.at || 0)).slice(0,100);
  const pendingMap = new Map(engine.pending.map(p => [p.vm + ":" + p.id, p]));
  for (const [key,s] of uncertain) if (!pendingMap.has(key)) pendingMap.set(key, {id:key.slice(key.indexOf(":")+1)});
  const pending = [...pendingMap].slice(0,100).map(([key,p]) => {
    const s = store.state.submissions[key] || {}, row = historyRow(key,s);
    return {id:row.id, status:choose(s.status, states) || "pending", decision:choose(s.decision || p.decision,decisions), reason:choose(p.reason,reasons), retryWaiting:s.retryWaiting === true,
      nextRetryAt:time(s.nextRetryAt), lastRetryReason:choose(s.lastRetryReason,reasons), at:time(s.at), firstUncertainAt:uncertainSince(s), totalAttempts:row.totalAttempts};
  });
  return {version:"0.6.0", status:{mode:config.mode, paused:store.state.paused, busy:gate.busy || engine.busy,
    upstream:choose(engine.upstream,["healthy","blocked","degraded"]), reason:choose(engine.reason,codes), lastPoll:time(engine.lastPoll), retryWaiting:waiting.length,
    nextRetryAt:times.length ? Math.min(...times) : null, uncertain:uncertain.length,
    approvedScopeMismatch:entries.filter(([,s]) => s.status === "approved" && s.scopeConformity === "mismatch").length + count(archiveMetrics.approvedScopeMismatch),
    readbackDegraded:engine.readbackDegraded === true, login:{terminal:choose(store.state.login.terminal,codes), otpUncertain:store.state.login.otpIntent}},
    policy:policy(config), session:session.status(),
    credentials: accountCredentials ? accountCredentials.publicStatus() : { configured: false, emailMasked: null, autoRelogin: false, updatedAt: null, lastLoginAt: null, lastLoginError: null },
    capacity:{stateBytes,limitBytes:8388608,submissions:entries.length,limitSubmissions:10000,
      warning:entries.length >= 7000 || stateBytes >= 5*1024*1024 || archiveMetrics.healthy === false, archived:count(archiveMetrics.count),archiveBytes:count(archiveMetrics.bytes)},
    notifications:{
      ...notifications.status(),
      pushEnabled: pushMeta ? pushMeta.effective : notifications.pushEnabled !== false,
      accountPushEnabled: pushMeta ? pushMeta.account : notifications.pushEnabled !== false,
      globalPushEnabled: pushMeta ? pushMeta.global : notifications.pushEnabled !== false,
      pushPolicy: pushMeta?.policy || notifications.pushPolicy || "legacy",
      history: alertHistory,
    }, pending, history};
}
module.exports = {Controls, snapshot};
