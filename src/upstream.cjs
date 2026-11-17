"use strict";
// Original-daemon strategy: IDs and one global scope, not card adapters.
const { object } = require("./config.cjs");
const { idOK } = require("./policy.cjs");
const { fault } = require("./state.cjs");
const { diagnostic } = require("./rpc-outcome.cjs");
const { approvedStatuses, resolvedNegativeStatuses, decisions, fatalCodes } = require("./outcome-contract.cjs");
const fatal = new Set(fatalCodes);
const expiry = a => Number.isSafeInteger(a?.request_expires_at_ms) && a.request_expires_at_ms > 0 ? a.request_expires_at_ms : null;
function parseIDs(r) {
  if (!object(r) || (r.schema_version !== undefined && r.schema_version !== 1) ||
      (!Array.isArray(r.pending) && !Array.isArray(r.pending_approvals)) ||
      (r.pending !== undefined && !Array.isArray(r.pending)) ||
      (r.pending_approvals !== undefined && !Array.isArray(r.pending_approvals))) throw fault("LIST_SCHEMA");
  const all = [...(r.pending || []), ...(r.pending_approvals || [])];
  if (all.length > 2000) throw fault("LIST_LIMIT");
  const ids = new Map();
  for (const a of all) {
    if (!object(a) || !idOK(a.approval_id)) continue;
    const previous = ids.get(a.approval_id), expires = expiry(a);
    ids.set(a.approval_id, {
      approval_id: a.approval_id,
      request_expires_at_ms: previous?.request_expires_at_ms && expires
        ? Math.min(previous.request_expires_at_ms, expires) : previous?.request_expires_at_ms || expires,
    });
  }
  return [...ids.values()];
}
const unexpired = a => expiry(a) === null || expiry(a) > Date.now();
function validDetail(r, id) {
  return object(r) && (r.schema_version === undefined || r.schema_version === 1) &&
    object(r.approval) && r.approval.approval_id === id &&
    (!Object.hasOwn(r.approval, "request_expires_at_ms") || expiry(r.approval) !== null);
}
function pendingDetail(r, id) {
  return validDetail(r, id) &&
    r.approval.status === "pending" && unexpired(r.approval);
}
function uncommitted(r, id) {
  return pendingDetail(r, id) &&
    ["decision", "always_scope", "allow_always_scope"].every(k => r.approval[k] == null) &&
    (r.approval.applied_rule_entries == null ||
      (Array.isArray(r.approval.applied_rule_entries) && r.approval.applied_rule_entries.length === 0));
}
const scopeToken = s => typeof s === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(s) ? s : null;
function authoritative(r, id, submission) {
  const a = r?.approval;
  if (!object(a) || a.approval_id !== id) return null;
  if (resolvedNegativeStatuses.includes(a.status)) return { status: a.status };
  if (!approvedStatuses.includes(a.status)) return null;
  const returnedDecision = decisions.includes(a.decision) ? a.decision : null;
  const decisionConformity = !returnedDecision || !submission.decision ? "unknown" : returnedDecision === submission.decision ? "verified" : "mismatch";
  const returnedScopes = { always_scope: scopeToken(a.always_scope), allow_always_scope: scopeToken(a.allow_always_scope) };
  const values = Object.values(returnedScopes), expected = scopeToken(submission.expectedScope);
  const scopeConformity = decisionConformity !== "verified" ? "unknown" : submission.decision === "allow_once" ? "not_applicable" :
    !expected ? "unknown" : values.some(v => v && v !== expected) ? "mismatch" : values.every(v => v === expected) ? "verified" : "unknown";
  return { status: "approved", decisionConformity, scopeConformity, returnedDecision, returnedScopes };
}
// Replace immutable snapshots; a failed event/save must not publish uncommitted
// diagnostics or intents in memory. The caller's storage-failure latch stops IO.
function commit(engine, key, value, event, extra = {}) {
  const previous = engine.store.state.submissions[key], history = engine.store.state.history.slice();
  engine.store.state.submissions[key] = value;
  try { engine.store.event(event, { key, ...extra }); }
  catch (e) {
    if (previous === undefined) delete engine.store.state.submissions[key];
    else engine.store.state.submissions[key] = previous;
    engine.store.state.history = history;
    throw e;
  }
}
function outcome(engine, key, fields, event = "submission_readback") {
  const previous = engine.store.state.submissions[key];
  if (!previous?.attempts?.length) return;
  const next = structuredClone(previous), attempt = next.attempts.at(-1);
  if (!attempt.outcome) return; // Old intents are not invented rejection proof.
  Object.assign(attempt.outcome, fields);
  commit(engine, key, next, event);
}
function observe(engine, key, id, detail) {
  const previous = engine.store.state.submissions[key], result = authoritative(detail, id, previous);
  const readback = result?.status || (uncommitted(detail, id) ? "pending_uncommitted" : pendingDetail(detail, id) ? "pending_committed" : "unknown");
  if (readback === "unknown") engine.readbackDegraded = true;
  const next = structuredClone(previous), attempt = next.attempts?.at(-1);
  if (result) Object.assign(next, result);
  if (attempt?.outcome) attempt.outcome.readback = readback;
  if (result || attempt?.outcome) commit(engine, key, next, result ? "reconciled" : "submission_readback", result ? { status: result.status } : {});
  return readback;
}
function permitted(engine, readOnly) {
  if (engine.blockTerminal()) throw fault("LOGIN_TERMINAL");
  return !engine.stopping && !readOnly && engine.config.mode === "approve" && !engine.store.state.paused;
}
function intent(engine, key, decision) {
  const scope = decision === "allow_always" ? engine.config.upstreamScope : undefined;
  const at = Date.now();
  const attempt = { at, decision, ...(scope ? { expectedScope: scope } : {}) };
  const previous = engine.store.state.submissions[key];
  // Replace rather than spread: a once transition must clear permanent scope.
  const next = {
    status: "uncertain", at, firstUncertainAt: require("./state.cjs").uncertainSince(previous) ?? at, approvalStrategy: "upstream", decision,
    ...(scope ? { expectedScope: scope } : {}),
    attempts: [...(previous?.attempts || []), attempt],
  };
  commit(engine, key, next, "submission_intent", { decision, approvalStrategy: "upstream" });
  return scope ? { decision, always_scope: scope, allow_always_scope: scope } : { decision };
}
async function send(engine, vm, api, key, id, params) {
  if (!permitted(engine, false) || engine.archived(key)) return null;
  let error = null;
  try { await api.decide(id, params); }
  catch (e) { error = e; engine.reset(vm); }
  const next = structuredClone(engine.store.state.submissions[key]);
  next.attempts.at(-1).outcome = diagnostic(error, api.lastOutcome);
  commit(engine, key, next, "submission_outcome");
  if (error && (fatal.has(error.code) || require("./session.cjs").storageError(error))) throw error;
  return error;
}
async function readback(engine, vm, key, id) {
  try {
    const reader = await engine.client(vm, false);
    const detail = await reader.detail(id);
    await engine.reconcile(reader, key, id, detail);
    return { reader, detail };
  } catch (e) {
    if (require("./session.cjs").storageError(e)) throw e;
    engine.readbackDegraded = true;
    outcome(engine, key, { readback: "unavailable", fallbackReason: "readback_unavailable" });
    throw e;
  }
}
async function poll(engine, vm, api, pending, readOnly) {
  if (engine.config.upstreamRetryPending)
    return require("./pending-retry.cjs").poll(engine, vm, api, pending, readOnly);
  let items = [], listError;
  try { items = parseIDs(await api.list()); }
  catch (e) { if (fatal.has(e.code) || require("./session.cjs").storageError(e)) throw e; listError = e; engine.readbackDegraded = true; engine.reset(vm); }
  if (engine.stopping) return;
  if (engine.blockTerminal()) throw fault("LOGIN_TERMINAL");
  for (const [key, s] of Object.entries(engine.store.state.submissions)) {
    if (engine.stopping) return;
    if (key.startsWith(vm.id + ":") && s.status === "uncertain")
      await engine.reconcile(listError ? await engine.client(vm, false) : api, key, key.slice(vm.id.length + 1));
  }
  if (listError) throw listError;
  for (const a of items) {
    const id = a.approval_id, key = vm.id + ":" + id, eligible = unexpired(a);
    if (engine.archived(key)) continue;
    pending.push({ vm: vm.id, id, eligible, reason: eligible ? "upstream_id" : "expired", decision: engine.config.decision });
    if (!permitted(engine, readOnly) || !eligible || engine.store.state.submissions[key] || engine.archived(key)) continue;
    // A prior ID's rejected send may have closed the original list client.
    api = await engine.client(vm, false);
    if (!permitted(engine, readOnly)) continue;
    let detail;
    try { detail = await api.detail(id); }
    catch (e) { engine.readbackDegraded = true; throw e; }
    if (!validDetail(detail, id)) engine.readbackDegraded = true;
    if (!permitted(engine, readOnly) || engine.archived(key) || !pendingDetail(detail, id) || !unexpired(a)) continue;
    if (Object.keys(engine.store.state.submissions).length >= 10000) throw fault("SUBMISSION_CAPACITY");
    const params = intent(engine, key, engine.config.decision);
    if (!permitted(engine, readOnly) || !pendingDetail(detail, id) || !unexpired(a)) continue;
    const error = await send(engine, vm, api, key, id, params);
    if (engine.stopping) return;
    const fresh = await readback(engine, vm, key, id);
    const s = engine.store.state.submissions[key];
    const definite = error?.definiteRejection === true &&
      (([400, 422].includes(error.httpStatus) && error.code === "HTTP_" + error.httpStatus) ||
       (error.httpStatus >= 200 && error.httpStatus < 300 && error.code === "RPC_REJECTED"));
    const reason = s.status !== "uncertain" ? "already_resolved" : !definite ? "not_definite" :
      params.decision !== "allow_always" ? "once_only" : !engine.config.upstreamFallbackOnce ? "disabled" :
      !uncommitted(fresh.detail, id) ? "readback_not_pending" : !unexpired(a) ? "expired" :
      !permitted(engine, readOnly) ? "gated" : "eligible";
    outcome(engine, key, { fallbackReason: reason }, "fallback_evaluated");
    if (reason !== "eligible" || !permitted(engine, readOnly) || engine.archived(key)) continue;
    const once = intent(engine, key, "allow_once");
    if (!permitted(engine, readOnly) || !uncommitted(fresh.detail, id) || !unexpired(a)) continue;
    await send(engine, vm, fresh.reader, key, id, once);
    if (engine.stopping) return;
    await readback(engine, vm, key, id);
    outcome(engine, key, { fallbackReason: "once_only" }, "fallback_evaluated");
  }
}
module.exports = { poll, authoritative, observe, outcome, fatal, parseIDs,
  commit, permitted, send, pendingDetail, validDetail, unexpired, expiry, scopeToken };
