"use strict";
// Redacted, synthetic values; real legacy/typed schema, never copied live data.
function legacy(type = "network", options = ["allow_once", "allow_always", "deny"]) {
  return {
    approval_id: "policy-a", status: "pending",
    host: type === "connector" ? "remote_storage" : "example.com",
    method: type === "connector" ? "files.upload" : "GET",
    scheme: type === "connector" ? "connector" : "https",
    port: type === "connector" ? 0 : 443,
    path: "/synthetic", policy_subject: "synthetic-subject",
    requester_policy_subject: "synthetic-requester",
    decision_options: options,
    request_expires_at_ms: 4102444800000, requested_at_ms: 1700000000000,
  };
}
function typed(a = legacy()) {
  const { approval_id, status, decision_options, request_expires_at_ms, requested_at_ms,
    host, method, scheme, port, path, policy_subject, requester_policy_subject } = a;
  const type = scheme === "connector" ? "connector" : "network";
  return {
    approval_id, status, request_expires_at_ms, requested_at_ms,
    decision_options: decision_options.map(kind => ({ kind, label: { text: "synthetic" }, label_text: "synthetic" })),
    payload: { type, [type + "_payload"]: { host, method, scheme, port, path, policy_subject, requester_policy_subject } },
    display: { label: "synthetic presentation" },
  };
}
module.exports = { legacy, typed };
