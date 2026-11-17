"use strict";
const { host, object } = require("./config.cjs");
const { fault } = require("./state.cjs");
const idOK = (x) => typeof x === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(x);
const own = (a, k) => Object.hasOwn(a, k);
const normalized = new WeakSet();
const targetKeys = ["host", "method", "scheme", "port", "path", "policy_subject", "requester_policy_subject"];
const flagKeys = ["feed_reader_grant_eligible", "space_reader_grant_eligible", "turn_grant_eligible", "turn_deny_eligible"];
const scopeKeys = ["always_scope", "allow_always_scope"];
const contextKeys = ["session_scope_id", "matched_policy"];
// Source-observed typed scope is structural metadata, not a grant scope. Keep
// session identity, discard presentation/runtime fields, reject new fields.
const structuralScopeKeys = ["session_scope_id", "agent_depth", "agent_id", "message_id", "notification_targets",
  "parent_agent_id", "parent_message_id", "request_id", "requester_source", "resume_kind", "resume_strategy",
  "root_agent_id", "root_message_execution_id", "runtime_request_trace", "stream_owner_message_id",
  "submission_message_id", "thread_id", "tool_call_id", "workload"];
const text = (x, max = 4096) => typeof x === "string" && x.length <= max && !/[\x00-\x1f\x7f]/.test(x);
const timestamp = x => Number.isSafeInteger(x) && x > 0;
function seal(a) {
  Object.freeze(a.target); Object.freeze(a.flags); Object.freeze(a.scopes); Object.freeze(a.context);
  if (a.decision_options) Object.freeze(a.decision_options);
  Object.freeze(a); normalized.add(a); return a;
}
// Keep only permission-bearing fields, never presentation, previews or runtime
// trees. Typed payloads are closed schemas; legacy root metadata is not copied.
function normalize(a) {
  if (normalized.has(a)) return a;
  if (!object(a) || !idOK(a.approval_id)) return null;
  let invalid = null;
  const reject = reason => { invalid ||= reason; };
  let type, source;
  if (own(a, "payload")) {
    type = a.payload?.type;
    source = a.payload?.[type + "_payload"];
    if (!object(a.payload) || !object(source) || Object.keys(a.payload).some(k => !["type", type + "_payload"].includes(k))) reject("unknown_payload");
    if (own(a, "type") && a.type !== type) reject("conflicting_type");
  } else {
    type = a.type ?? (a.scheme === "connector" ? "connector" : ["http", "https"].includes(a.scheme) ? "network" : null);
    source = a;
  }
  source = object(source) ? source : {};
  if (own(a, "payload") && Object.keys(source).some(k => ![...targetKeys, ...flagKeys, ...scopeKeys, "payload_preview"].includes(k))) reject("unknown_permission_fields");
  const knownPermission = [...targetKeys, ...flagKeys, ...scopeKeys, ...contextKeys, "scope", "decision_options", "policy_subject", "requester_policy_subject"];
  if (Object.keys(a).some(k => !knownPermission.includes(k) && (/grant|permission|scope|^decision|^allow|^deny|capabilit|policy|authoriz|^roles?$/i.test(k) || k === "destination"))) reject("unknown_permission_fields");
  const target = {}, flags = {}, scopes = {}, context = {};
  if (own(a, "scope")) {
    if (!own(a, "payload") || !object(a.scope) || !own(a.scope, "session_scope_id") ||
        Object.keys(a.scope).some(k => !structuralScopeKeys.includes(k))) reject("unknown_permission_fields");
  }
  for (const k of contextKeys) {
    const nested = k === "session_scope_id" && object(a.scope) && own(a.scope, k);
    if (nested || own(a, k)) {
      const value = nested ? a.scope[k] : a[k];
      if (!text(value) || !value.length) reject("invalid_authorization_context");
      // Never retain an untrusted object even on a rejected item.
      context[k] = text(value) && value.length ? value : null;
      if (nested && own(a, k) && a[k] !== value) reject("conflicting_scope");
    }
  }
  // Only the observed empty list is understood. Applied rule contents might
  // authorize additional access, so never treat nonempty entries as display.
  if (own(a, "applied_rule_entries") && (!Array.isArray(a.applied_rule_entries) || a.applied_rule_entries.length !== 0)) reject("unknown_permission_fields");
  for (const k of targetKeys) {
    target[k] = source[k] ?? null;
    if (source !== a && own(a, k) && a[k] !== source[k]) reject("conflicting_target");
  }
  for (const k of flagKeys) {
    if (own(source, k) || own(a, k)) {
      flags[k] = source[k] ?? a[k];
      if (typeof flags[k] !== "boolean") reject("invalid_eligibility");
      if (source !== a && own(a, k) && own(source, k) && a[k] !== source[k]) reject("conflicting_eligibility");
    }
  }
  for (const k of scopeKeys) {
    if (own(source, k) || own(a, k)) {
      scopes[k] = source[k] ?? a[k];
      if (scopes[k] !== "destination_domain") reject("unsupported_scope");
      if (source !== a && own(a, k) && own(source, k) && a[k] !== source[k]) reject("conflicting_scope");
    }
  }
  let options = null;
  if (Array.isArray(a.decision_options) && a.decision_options.length <= 32) {
    const kinds = a.decision_options.map(o => {
      if (typeof o === "string") return o;
      if (object(o) && Object.keys(o).every(k => ["kind", "label", "label_text"].includes(k))) return o.kind;
      return null;
    });
    if (kinds.every(k => typeof k === "string" && /^[a-z_]{1,64}$/.test(k))) options = [...new Set(kinds)].sort();
    else reject("invalid_decision_options");
  } else reject("missing_decision_options");
  if (!timestamp(a.request_expires_at_ms)) reject("invalid_expiration");
  if (own(a, "requested_at_ms") && !timestamp(a.requested_at_ms)) reject("invalid_requested_at");
  // Invalid targets stay manual; do not coerce case, ports, IDs or methods.
  if (!["network", "connector"].includes(type)) reject("unknown_type");
  if (!text(target.method, 128) || !target.method.length || !text(target.scheme, 32) || !Number.isInteger(target.port)) reject("unknown_destination");
  if (type === "network" && (!host(target.host) || !["http", "https"].includes(target.scheme) || target.port < 1 || target.port > 65535)) reject("unknown_destination");
  if (type === "connector" && (!text(target.host, 253) || !/^[A-Za-z0-9_-]{1,253}$/.test(target.host) || !/^[A-Za-z0-9_.-]+$/.test(target.method || "") || target.scheme !== "connector" || target.port !== 0)) reject("unknown_destination");
  for (const k of ["path", "policy_subject", "requester_policy_subject"]) {
    if (target[k] !== null && !text(target[k])) reject("unknown_destination");
  }
  // Even malformed permission fields must not retain nested untrusted trees.
  for (const k of targetKeys) if (k === "port" ? !Number.isInteger(target[k]) : !text(target[k])) target[k] = null;
  for (const k of Object.keys(flags)) if (typeof flags[k] !== "boolean") flags[k] = null;
  for (const k of Object.keys(scopes)) if (scopes[k] !== "destination_domain") scopes[k] = null;
  return seal({ approval_id: a.approval_id, type: text(type, 64) ? type : null, status: text(a.status, 32) ? a.status : null,
    target, flags, scopes, context, decision_options: options,
    request_expires_at_ms: timestamp(a.request_expires_at_ms) ? a.request_expires_at_ms : null,
    requested_at_ms: timestamp(a.requested_at_ms) ? a.requested_at_ms : null, invalid });
}
function chooseDecision(options, policy) {
  if (!options) return null;
  if (policy === "prefer_always") return options.includes("allow_always") ? "allow_always" : options.includes("allow_once") ? "allow_once" : null;
  return ["allow_once", "allow_always"].includes(policy) && options.includes(policy) ? policy : null;
}
function classify(raw, c, now = Date.now()) {
  const a = normalize(raw), no = reason => ({ eligible: false, reason });
  if (!a) return no("invalid_id");
  if (a.invalid) return no(a.invalid);
  if (a.status !== "pending") return no("not_pending");
  if (a.request_expires_at_ms <= now) return no("expired");
  if (a.flags.feed_reader_grant_eligible || a.flags.space_reader_grant_eligible) return no("reader_grant");
  if (a.type === "connector" && !c.connectorsEnabled) return no("connector_disabled");
  if (c.hostnames !== null && !c.hostnames.includes(a.target.host)) return no("not_whitelisted");
  const decision = chooseDecision(a.decision_options, c.decision);
  if (!decision) return no("decision_unavailable");
  // Pinned source documents network destination_domain only. An advertised
  // connector permanent grant is NOT enough evidence to invent its wire scope.
  if (decision === "allow_always" && a.type !== "network") return no("unsupported_always_scope");
  const params = decision === "allow_always" ? { decision, always_scope: "destination_domain", allow_always_scope: "destination_domain" } : { decision };
  return { eligible: true, reason: a.type + "_advertised_decision", hostname: a.target.host, decision, params };
}
function comparable(a, includeOptional = true) {
  const v = { approval_id: a.approval_id, type: a.type, status: a.status,
    target: includeOptional ? a.target : { ...a.target, path: null },
    decision_options: a.decision_options, request_expires_at_ms: a.request_expires_at_ms,
    requested_at_ms: a.requested_at_ms };
  if (includeOptional) {
    v.flags = Object.fromEntries(flagKeys.map(k => [k, a.flags[k] ?? false]));
    v.scopes = Object.fromEntries(scopeKeys.map(k => [k, a.scopes[k] ?? null]));
    v.context = Object.fromEntries(contextKeys.map(k => [k, a.context[k] ?? null]));
    v.invalid = a.invalid;
  }
  return JSON.stringify(v);
}
function sameAuthorization(a, b) {
  a = normalize(a); b = normalize(b);
  return !!a && !!b && !a.invalid && !b.invalid && comparable(a) === comparable(b);
}
function mergeViews(a, b) {
  if (comparable(a, false) !== comparable(b, false)) throw fault("LIST_CONFLICT");
  if (a.target.path !== null && b.target.path !== null && a.target.path !== b.target.path) throw fault("LIST_CONFLICT");
  for (const key of ["flags", "scopes", "context"]) {
    for (const k of Object.keys(a[key])) if (own(b[key], k) && a[key][k] !== b[key][k]) throw fault("LIST_CONFLICT");
  }
  // Typed-only permission flags must survive legacy deduplication. Absence is
  // not permission; a true reader flag on either view keeps the item manual.
  return seal({ ...a, target: { ...a.target, path: a.target.path ?? b.target.path },
    flags: { ...a.flags, ...b.flags }, scopes: { ...a.scopes, ...b.scopes },
    context: { ...a.context, ...b.context }, invalid: a.invalid || b.invalid });
}
function parsePending(r) {
  if (!object(r) || (r.schema_version !== undefined && r.schema_version !== 1) ||
      (!Array.isArray(r.pending) && !Array.isArray(r.pending_approvals)) ||
      (r.pending !== undefined && !Array.isArray(r.pending)) ||
      (r.pending_approvals !== undefined && !Array.isArray(r.pending_approvals))) throw fault("LIST_SCHEMA");
  const all = [...(r.pending || []), ...(r.pending_approvals || [])];
  if (all.length > 2000) throw fault("LIST_LIMIT");
  const ids = new Map();
  for (const raw of all) {
    const a = normalize(raw);
    if (!a) throw fault("LIST_SCHEMA");
    const old = ids.get(a.approval_id);
    ids.set(a.approval_id, old ? mergeViews(old, a) : a);
  }
  return [...ids.values()];
}
function authoritative(r, id) {
  const a = r?.approval;
  if (!object(a) || a.approval_id !== id) return null;
  return ["approved", "allowed"].includes(a.status) ? "approved"
    : ["denied", "expired", "cancelled"].includes(a.status) ? a.status : null;
}
module.exports = { classify, parsePending, authoritative, idOK, sameAuthorization };
