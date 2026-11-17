"use strict";
// Owner-opt-in pending-driven retries. No card/connector-specific adapters.
const u = require("./upstream.cjs");
const { object } = require("./config.cjs");
const { fault, uncertainSince } = require("./state.cjs");
const MAX_ATTEMPTS = 8;
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
const increment = n => Math.min(Number.MAX_SAFE_INTEGER, count(n) + 1);
function base(engine, key) {
  return engine.store.state.submissions[key] || {
    status: "uncertain", at: Date.now(), approvalStrategy: "upstream", attempts: [],
  };
}
function save(engine, key, value, event, extra) {
  if (!engine.store.state.submissions[key] && Object.keys(engine.store.state.submissions).length >= 10000)
    throw fault("SUBMISSION_CAPACITY");
  if (value.status === "uncertain") value = { ...value,
    firstUncertainAt: uncertainSince(engine.store.state.submissions[key]) ?? uncertainSince(value) };
  u.commit(engine, key, value, event, extra);
}
function stage(s, globalScope) {
  if (["always", "once", "offered", "cycle"].includes(s.retryStage)) return s.retryStage;
  // Old durable uncertainty is recoverable, including crash-after-intent.
  const last = s.attempts?.at(-1) || s;
  if (last.decision === "allow_once") return "offered";
  if (last.decision === "allow_always") return !last.expectedScope || last.expectedScope === globalScope ? "once" : "cycle";
  return "always";
}
function wait(engine, key, reason, nextStage) {
  const s = base(engine, key), failures = increment(s.retryFailures);
  save(engine, key, { ...s, retryStage: nextStage || stage(s, engine.config.upstreamScope),
    retryWaiting: true, retryFailures: failures, lastRetryReason: reason,
    nextRetryAt: Date.now() + (failures === 1 ? 10000 : failures === 2 ? 30000 : 60000),
  }, "retry_waiting");
}
function terminal(engine, key, result) {
  const next = structuredClone(base(engine, key));
  const outcome = next.attempts?.at(-1)?.outcome;
  if (outcome) outcome.readback = result.status;
  save(engine, key, { ...next, ...result, retryWaiting: false, nextRetryAt: null,
    lastRetryReason: "resolved" }, "reconciled", { status: result.status });
}
function offeredScope(list, id) {
  // Only structured labels on the actual CURRENT typed view supply a scope.
  // Raw strings, display text and payload content never invent permission.
  const typed = [...(list.pending || []), ...(list.pending_approvals || [])]
    .filter(a => a?.approval_id === id && object(a.payload));
  if (!typed.length) return null;
  const scopes = new Set();
  for (const a of typed) {
    if (a.status !== "pending" || !u.unexpired(a) || !Array.isArray(a.decision_options) ||
        !a.decision_options.length || a.decision_options.length > 32) return null;
    let offered = false;
    for (const option of a.decision_options) {
      if (!object(option) || typeof option.kind !== "string") return null;
      const label = option.label;
      if (label?.kind === "allow_always_scoped") {
        const scope = u.scopeToken(label.scope);
        if (option.kind !== "allow_always" || !scope) return null;
        scopes.add(scope); offered = true;
      }
    }
    if (!offered) return null;
  }
  return scopes.size === 1 ? [...scopes][0] : null;
}
function intent(engine, key, currentStage, scope, expires) {
  const s = base(engine, key), at = Date.now();
  const decision = currentStage === "once" ? "allow_once" : "allow_always";
  const attempt = { at, decision, retryStage: currentStage, ...(scope ? { expectedScope: scope } : {}) };
  const next = { ...s, status: "uncertain", at, approvalStrategy: "upstream", decision,
    retryStage: currentStage === "always" ? "once" : currentStage === "once" ? "offered" : "cycle",
    retryWaiting: false, nextRetryAt: null, lastRetryReason: "intent_pending_readback",
    totalAttempts: increment(s.totalAttempts ?? s.attempts?.length ?? (s.decision ? 1 : 0)),
    totalCycles: currentStage === "always" ? increment(s.totalCycles) : Math.max(1, count(s.totalCycles)),
    attempts: [...(s.attempts || []), attempt].slice(-MAX_ATTEMPTS),
    ...(expires ? { request_expires_at_ms: expires } : {}),
  };
  delete next.expectedScope; delete next.returnedDecision; delete next.returnedScopes;
  delete next.scopeConformity; delete next.decisionConformity;
  if (scope) next.expectedScope = scope;
  save(engine, key, next, "submission_intent", { decision, approvalStrategy: "upstream" });
  return scope ? { decision, always_scope: scope, allow_always_scope: scope } : { decision };
}
const earliest = (...values) => { const known = values.filter(v => Number.isSafeInteger(v) && v > 0); return known.length ? Math.min(...known) : null; };
async function processID(engine, vm, id, listCard, readOnly) {
  const key = vm.id + ":" + id;
  if (engine.archived(key)) return;
  const previous = base(engine, key), knownExpiry = earliest(u.expiry(previous), u.expiry(listCard));
  if (previous.status !== "uncertain") return;
  // Retain expiry even when the first detail is unavailable and the ID later
  // disappears from lists. A restart must not forget an observed deadline.
  if (knownExpiry && knownExpiry !== u.expiry(previous))
    save(engine, key, { ...previous, request_expires_at_ms: knownExpiry }, "retry_observed");
  let sent = 0;
  while (!engine.stopping) {
    let s = base(engine, key);
    if (s.status !== "uncertain" || engine.archived(key)) return;
    if (u.expiry(s) && u.expiry(s) <= Date.now()) { terminal(engine, key, {status: "expired"}); return; }
    if (engine.blockTerminal()) throw fault("LOGIN_TERMINAL");
    // Observation can reconcile while paused/read-only, but never authorizes IO.
    let api, detail;
    try {
      api = await engine.client(vm, false);
      if (engine.stopping) return;
      detail = await api.detail(id);
    } catch (e) {
      if (u.fatal.has(e.code) || require("./session.cjs").storageError(e)) throw e;
      engine.readbackDegraded = true;
      engine.reset(vm);
      if (!engine.stopping && (!s.retryWaiting || Date.now() >= s.nextRetryAt)) wait(engine, key, "detail_unavailable");
      return;
    }
    if (engine.stopping) return;
    const result = u.authoritative(detail, id, s) ||
      (detail?.approval?.approval_id === id && detail.approval.status === "timed_out" ? { status: "timed_out" } : null);
    if (result) { terminal(engine, key, result); return; }
    const expires = earliest(u.expiry(s), u.expiry(listCard), detail?.approval?.approval_id === id ? u.expiry(detail.approval) : null);
    if (expires && expires <= Date.now()) { terminal(engine, key, { status: "expired" }); return; }
    if (!u.pendingDetail(detail, id)) {
      engine.readbackDegraded = true;
      if (!s.retryWaiting || Date.now() >= s.nextRetryAt) wait(engine, key, "detail_unknown");
      return;
    }
    // A crash between durable outcome and the shared breaker must not turn an
    // auth/throttle/storage failure into permission to retry. Only an explicit
    // paused breaker reset after that intent releases auth/terminal outcomes.
    const last = s.attempts?.at(-1), fatalCode = last?.outcome?.code;
    if (u.fatal.has(fatalCode) && (fatalCode.startsWith("STATE_") ||
        !(engine.store.state.login.resetAt >= (last.at || s.at)))) throw fault(fatalCode);
    if (engine.store.state.submissions[key]) u.observe(engine, key, id, detail);
    if (!u.permitted(engine, readOnly) || (s.retryWaiting && Date.now() < s.nextRetryAt)) return;
    const currentStage = stage(s, engine.config.upstreamScope);
    if (currentStage === "cycle" || sent >= 3) { wait(engine, key, "still_pending", "always"); return; }
    let scope = currentStage === "always" ? engine.config.upstreamScope : undefined;
    if (currentStage === "offered") {
      // Re-list the exact target and then re-read detail immediately before wire.
      let freshList;
      try {
        if (!u.permitted(engine, readOnly)) return;
        freshList = await api.list();
        if (!u.permitted(engine, readOnly)) return;
        const cards = u.parseIDs(freshList);
        listCard = cards.find(a => a.approval_id === id);
        scope = listCard && offeredScope(freshList, id);
      } catch (e) {
        if (u.fatal.has(e.code) || require("./session.cjs").storageError(e)) throw e;
        engine.readbackDegraded = true;
        engine.reset(vm); wait(engine, key, "offer_unavailable"); return;
      }
      if (!scope || scope === engine.config.upstreamScope) { wait(engine, key, "no_unique_scope_offer", "always"); return; }
      if (!u.permitted(engine, readOnly)) return;
      try { detail = await api.detail(id); }
      catch (e) {
        if (u.fatal.has(e.code) || require("./session.cjs").storageError(e)) throw e;
        engine.readbackDegraded = true;
        engine.reset(vm); wait(engine, key, "detail_unavailable"); return;
      }
      if (!u.permitted(engine, readOnly)) return;
      const resolved = u.authoritative(detail, id, s) ||
        (detail?.approval?.approval_id === id && detail.approval.status === "timed_out" ? { status: "timed_out" } : null);
      if (resolved) { terminal(engine, key, resolved); return; }
      if (!u.unexpired(listCard) || (detail?.approval?.approval_id === id && !u.unexpired(detail.approval))) {
        terminal(engine, key, { status: "expired" }); return;
      }
      if (!u.pendingDetail(detail, id)) { engine.readbackDegraded = true; wait(engine, key, "detail_unknown"); return; }
      if (object(detail.approval.payload) && offeredScope({ pending_approvals: [detail.approval] }, id) !== scope) {
        wait(engine, key, "scope_offer_conflict", "always"); return;
      }
    }
    if (!u.permitted(engine, readOnly) || engine.archived(key)) return;
    const finalExpiry = earliest(expires, u.expiry(listCard), u.expiry(detail.approval));
    if (finalExpiry && finalExpiry <= Date.now()) { terminal(engine, key, { status: "expired" }); return; }
    const params = intent(engine, key, currentStage, scope, finalExpiry);
    // Pause, mode change, shutdown and expiry can happen during intent fsync.
    if (!u.permitted(engine, readOnly) || (finalExpiry && finalExpiry <= Date.now())) return;
    await u.send(engine, vm, api, key, id, params);
    sent++;
    // The next loop's authoritative readback is also the next-stage preflight.
    if (!u.permitted(engine, readOnly)) return;
  }
}
async function poll(engine, vm, api, pending, readOnly) {
  let items = [], listError;
  try { items = u.parseIDs(await api.list()); }
  catch (e) {
    if (u.fatal.has(e.code) || require("./session.cjs").storageError(e)) throw e;
    listError = e; engine.readbackDegraded = true; engine.reset(vm);
  }
  if (engine.stopping) return;
  const ids = new Map(items.map(a => [a.approval_id, a]));
  for (const [key, s] of Object.entries(engine.store.state.submissions)) {
    if (key.startsWith(vm.id + ":") && s.status === "uncertain") {
      const id = key.slice(vm.id.length + 1);
      if (!ids.has(id)) ids.set(id, { approval_id: id });
    }
  }
  for (const [id, a] of ids) {
    if (engine.stopping) return;
    const key = vm.id + ":" + id;
    if (engine.archived(key)) continue;
    try { await processID(engine, vm, id, a, readOnly || !!listError); }
    finally {
      const s = engine.store.state.submissions[key], resolved = s && s.status !== "uncertain";
      const terminalCode = engine.store.state.login.terminal || s?.attempts?.at(-1)?.outcome?.code;
      const authBlocked = ["HTTP_401", "HTTP_403"].includes(terminalCode);
      const gated = engine.stopping || readOnly || !!listError || engine.store.state.paused || engine.config.mode !== "approve" || u.fatal.has(terminalCode);
      pending.push({ vm: vm.id, id, eligible: !gated && !resolved && !s?.retryWaiting && u.unexpired(a),
        reason: resolved ? s.status : authBlocked ? "blocked_auth" : gated ? "gated" : s?.retryWaiting ? "retry_waiting" : "upstream_id",
        decision: s?.decision || "allow_always", retryWaiting: s?.retryWaiting === true,
        nextRetryAt: s?.nextRetryAt || null, lastRetryReason: s?.lastRetryReason || null });
    }
  }
  if (listError) throw listError;
}
module.exports = { poll };
