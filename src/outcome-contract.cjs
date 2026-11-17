"use strict";
// Closed diagnostic/readback vocabulary, never permission to send a decision.
const approvedStatuses = Object.freeze(["approved", "allowed"]);
const resolvedNegativeStatuses = Object.freeze(["denied", "expired", "cancelled"]);
const decisions = Object.freeze(["allow_once", "allow_always", "allow_session", "auto_allow", "allow_today", "deny", "deny_always"]);
const fatalCodes = Object.freeze(["NO_MATCH", "CAPTCHA", "RATE_LIMIT", "HTTP_401", "HTTP_403", "HTTP_429", "LOGIN_TERMINAL", "STATE_WRITE_FAILED", "STATE_INVALID"]);
const rejectionStatuses = Object.freeze(["pending", "error", "failed", "failure", "rejected"]);
function outcomeConflict(x) {
  // Any claimed decision (including negative, unknown or malformed values) is
  // incompatible with proof that nothing committed. Null means no decision.
  if (x.decision != null) return true;
  if (["ok", "success"].some(k => Object.hasOwn(x, k) && x[k] !== false)) return true;
  if (x.status != null) {
    if (approvedStatuses.includes(x.status) || resolvedNegativeStatuses.includes(x.status)) return true;
    // Status aliases also carry HTTP errors. Unknown status values are ambiguous,
    // not evidence of rejection. This does not validate/filter approval cards.
    if (!rejectionStatuses.includes(x.status) &&
        !(Number.isInteger(x.status) && x.status >= 400 && x.status <= 599) &&
        !(typeof x.status === "string" && /^[45][0-9]{2}$/.test(x.status))) return true;
  }
  if (["always_scope", "allow_always_scope"].some(k => x[k] != null)) return true;
  return x.applied_rule_entries != null &&
    (!Array.isArray(x.applied_rule_entries) || x.applied_rule_entries.length !== 0);
}
module.exports = { approvedStatuses, resolvedNegativeStatuses, decisions, fatalCodes, outcomeConflict };
