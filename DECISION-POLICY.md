# v0.3.0 decision policy (backend configuration only)

**v0.4.0 note:** This document describes the retained default `approvalStrategy: "strict"`, not the user's current chosen activation. The explicit original-daemon strategy, broader global scope and bounded error fallback are documented in [UPSTREAM-STRATEGY.md](UPSTREAM-STRATEGY.md). The historical `prefer_always` activation example below is superseded for upstream mode (which rejects that value); it remains valid only for strict mode.

## Policy and activation boundary

`config/config.json` controls future decisions; there is **no new UI switch or HTTP policy-write endpoint**. Default parsing remains observe, 10000 ms, strict `allow_once`, connectors disabled, and `hostnames: null`. The installation example deliberately remains observe with an empty hostname list and connectors disabled. `intervalMs` remains a non-overlapping delay after each completed poll, not a guaranteed wall-clock cadence or push listener.

After independent review/build and authorized live acceptance, the requested policy values are:

```json
{
  "mode": "approve",
  "intervalMs": 10000,
  "autoLogin": false,
  "vms": [{ "id": "replace-with-explicit-selected-vm" }],
  "hostnames": null,
  "decision": "prefer_always",
  "connectorsEnabled": true,
  "timeoutMs": 15000
}
```

The VM above is a placeholder, not discovered or selected by this implementation. Even with an existing onboarding active VM, the operator must mirror its explicitly selected ID in config before approve startup; the original no-VM parser guard is unchanged. Active onboarding still determines the actual working VM. A config change needs restart; persistent pause remains independent. Resume never changes mode. Preserve the ledger, cookie rotation and shared breaker state when upgrading. Changing back to once-only **does not revoke previous permanent rules**.

| `decision` | Advertised allow options | Result |
|---|---|---|
| `allow_once` | once present | once (strict) |
| `allow_once` | only always / neither | manual |
| `allow_always` | always present and supported scope | always (strict) |
| `allow_always` | only once / neither | manual |
| `prefer_always` | always present and supported scope | always |
| `prefer_always` | always absent, once present | once |
| `prefer_always` | neither | manual |

Only `allow_once` and `allow_always` can be sent; session/task/reader options do not authorize another decision. Missing/malformed advertised options never grant. Selection is made **before sending**, not a fallback after errors. One failed/ambiguous always send never triggers once or another attempt.

## Supported permission boundary

- Network: `http` / `https`, exact lowercase DNS-style host, explicit integer port 1–65535, method string. Existing hostnames filtering applies exactly; `null` means no hostname whitelist.
- Connector: opt-in only, `scheme: connector`, `port: 0`, explicit connector host (underscores allowed) and method (e.g. `files.upload`). This is authorization to connector operations, not merely network destinations. `files.upload` is covered by synthetic regression, with advertised once/deny choices.
- Unknown payload types, feed/space reader eligibility, unknown typed permission fields, unknown permission/scoping knobs and unsupported scopes remain manual. Removing the hostname whitelist does not change those exclusions. Turn eligibility flags are compared, but never used to send turn/session grants.
- Network permanent grants use `{decision:"allow_always", always_scope:"destination_domain", allow_always_scope:"destination_domain"}`. Source: pinned `../bytehola-muse-guardian-b624187/MuseAutoApprove/work/auto-approve.cjs`, lines 14–22 and 56–62. Pinned `MuseAutoApprove/README.md` documents reader scope `entity`, which is deliberately unsupported.
- **Connector permanent scope is not established by the pinned source.** Therefore a connector where `prefer_always` selects advertised always is manual with `unsupported_always_scope`, even if once is also offered. No guessed network scope and no silent downgrade. A connector advertising once but not always can receive once. Strict once remains usable when explicitly configured. Supporting connector always requires new protocol evidence and tests, not an error fallback.

## Real-schema normalization

Fixtures use only synthetic identifiers/targets/text with the field shapes supplied by the parent from its read-only observations. No real raw request, preview, runtime trace, private VM, cookie or task content was retrieved or copied.

Accepted list envelope: `pending`, `pending_approvals`, or both; optional `schema_version: 1`. Recent/history trees are discarded. Invalid IDs/envelopes or genuine duplicate conflicts reject the list; unknown request kinds can still appear as manual items during a successful read-only controller check.

Legacy root:

- `approval_id`, `status`, `host`, `method`, `scheme`, `port`;
- optional `path`, `policy_subject`, `requester_policy_subject`;
- `decision_options` as strings;
- positive safe-integer `request_expires_at_ms`, optional positive `requested_at_ms`;
- known eligibility/scope fields when present.
- Observed `matched_policy` and `session_scope_id`: nonempty bounded control-free strings, preserved as authorization context. Observed `applied_rule_entries: []` is accepted; nonempty or malformed applied rules remain manual because their permission semantics are not established.

Typed view:

- Same ID/status/timing and `decision_options` as `{kind, label?, label_text?}`;
- `payload: {type:"network", network_payload:{...}}` or `payload: {type:"connector", connector_payload:{...}}`;
- payload carries destination/subject fields and optional `feed_reader_grant_eligible`, `space_reader_grant_eligible`, `turn_grant_eligible`, `turn_deny_eligible`.
- Optional structural `scope` must be an object containing a valid `session_scope_id` and only the source-observed metadata keys listed in `structuralScopeKeys`. Session identity is retained; agent/message/request/runtime/workload fields are discarded. Unknown keys (including nested permission containers), malformed scope, or conflicting root/session aliases remain manual.

Normalization retains only authorization/timing fields. Labels, display, workload, process trees, previews and recent items are not returned from normalization or cached status. Malformed selected fields cannot retain nested raw trees either. Option ordering and label differences do not conflict. Duplicate type/status/options/target/subjects/expiration must agree. An optional path absent from one view may be enriched by the other; conflicting supplied paths reject. Eligibility/scope fields supplied by only one view are preserved; conflicting explicit values reject. A typed-only true reader flag cannot disappear behind a legacy view.

Before each send, detail must return the same ID and pending status, unexpired timing, **full normalized authorization target** (type/host/method/scheme/port/path/subjects), scopes, eligibility flags and options. Changed options are not an invitation to broaden/downgrade; the request remains manual for that poll. Missing detail fields that were present in the normalized list do not silently pass (absent eligibility flags equal false, not true). Thus a typed-only path not returned by legacy detail can pass read-only onboarding but remains unsent: list compatibility is not approval eligibility. Metadata-only differences are ignored. Exact casing, IDs, method and port are not repaired or coerced.

Repair cycle 1 also compares `session_scope_id` and `matched_policy`: one list view may supply context absent from the other, but two supplied values must agree. Detail must retain all normalized context, so changed or missing session/policy context prevents sending. These strings are internal comparison values only and never appear in Engine pending/status or the durable ledger. No reader grant, additional decision, connector permanent scope or other authorization capability was added.

The historical minimal synthetic `type:network` + `destination.hostname` fixture is intentionally **not** eligible anymore. Old durability/breaker tests now use source-shaped synthetic requests with explicit options, preserving their actual assertions rather than granting when capabilities are absent.

## Durable execution and reporting

Detail revalidation → existing pause/shutdown checks → durable uncertain intent with chosen `decision` → expiration recheck after fsync → single send → authoritative detail readback. An intent that expires during fsync remains quarantined and is never sent. Only approved/allowed detail confirms approval. Uncertain IDs are never resent, including after restart. Existing storage-failure latches, shared terminal breakers, authentication, source headers, controller gate and admin routes are unchanged.

Sanitized pending entries expose ID/VM/eligibility/reason/host and the effective chosen decision where eligible. Ledger/history record only the chosen decision alongside existing ID/status/timing data, not raw request targets/paths/subjects/previews. These are planned/submission decisions; eligibility in a cached list does not itself prove a send or successful task completion.

## Delivery status

Local-only feature implementation and test evidence. No remote access, credential inspection, Docker build/deployment, production config write, activation or event-driven architecture in this task. Parent reported its separately authorized one-shot once approval and user-confirmed upload completion; that does not establish this version's live behavior. Parent owns the bounded specification/quality reviews, target image build and later authorized live test/activation. New evidence index: `evidence/decision-policy-manifest.json`; previous manifests remain immutable history.

Repair cycle 1 remains version **0.3.0 candidate**, not live. Its full-shape fixtures are synthetic values based on parent-provided observed field names/representations, not a copied live sample. The separate repair index is `evidence/decision-policy-repair1-manifest.json`; the original index is retained unchanged. This repair fixes the concrete metadata classification blocker, not full user acceptance or connector-always support.
