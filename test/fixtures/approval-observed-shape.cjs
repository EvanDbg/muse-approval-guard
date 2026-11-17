"use strict";
// Invented values only. Field names/representation follow the parent-provided
// observed schema; not a live response, credentials, or proof of interoperability.
const { legacy, typed } = require("./approval-policy.cjs");
const PRIVATE = "SYNTHETIC_PRIVATE_METADATA";
function observedShape(type = "connector", options = ["allow_once", "deny"]) {
  const scope = {
    session_scope_id: "synthetic-session", agent_depth: 1, agent_id: "synthetic-agent",
    message_id: "synthetic-message", notification_targets: ["synthetic-notification"],
    parent_agent_id: "synthetic-parent", parent_message_id: "synthetic-parent-message",
    request_id: "synthetic-request", requester_source: "synthetic-tool",
    resume_kind: "synthetic-resume", resume_strategy: "synthetic-strategy",
    root_agent_id: "synthetic-root", root_message_execution_id: "synthetic-execution",
    runtime_request_trace: { trace: PRIVATE }, stream_owner_message_id: "synthetic-stream",
    submission_message_id: "synthetic-submission", thread_id: "synthetic-thread",
    tool_call_id: "synthetic-call", workload: { context: PRIVATE },
  };
  const a = {
    ...legacy(type, options), ...scope,
    matched_policy: "synthetic-ask-policy", feed_reader_grant_eligible: false,
    space_reader_grant_eligible: false, turn_deny_eligible: true, turn_grant_eligible: false,
    applied_rule_entries: [], action_label: PRIVATE, ancestors: [], approval_phrase: PRIVATE,
    binary_path: "/synthetic/bin/tool", binary_pid: 1234, cmdline_paths: ["/synthetic/input"],
    display_name: PRIVATE, message_revision: 1, payload_preview: { text: PRIVATE },
    reason: PRIVATE, recent_file_context: [{ text: PRIVATE }], recipient_send_prepared: false,
    request_preview_document: { text: PRIVATE }, resume_token: PRIVATE,
    rich_explanation: { text: PRIVATE }, short_explanation: PRIVATE, waiting_count: 1,
  };
  delete a.thread_id; // This observed metadata appears only in typed scope.
  const b = typed(a);
  b.payload[type + "_payload"].payload_preview = { text: PRIVATE };
  b.payload[type + "_payload"].turn_deny_eligible = a.turn_deny_eligible;
  b.payload[type + "_payload"].turn_grant_eligible = a.turn_grant_eligible;
  b.display = { display_name: PRIVATE, rich_explanation: { text: PRIVATE } };
  b.process = { binary_path: "/synthetic/bin/tool", binary_pid: 1234, ancestors: [] };
  b.scope = scope;
  return { legacy: a, typed: b, list: { pending: [a], pending_approvals: [b] }, detail: { approval: structuredClone(a) } };
}
module.exports = { observedShape, PRIVATE };
