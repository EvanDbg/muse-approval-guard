# v0.4.1 — Original-daemon ID strategy, generic outcome repair

> v0.5.0 adds the explicit default-off `upstreamRetryPending` option. This document describes the retained **retry-disabled** behavior. With the option enabled, [PENDING-RETRY.md](PENDING-RETRY.md) supersedes the permanent-quarantine and definite-rejection-only rules below; strict mode is unchanged.

v0.4.1 separates approval acceptance from scope conformity, expands explicit rejection-envelope compatibility, and durably records sanitized attempt diagnostics. See [GENERIC-REPAIR.md](GENERIC-REPAIR.md) for exact semantics and evidence.

## Explicit choice, not another per-card adapter

The owner chose the pinned original daemon's handling instead of continuing type/scope adapters. `approvalStrategy: "upstream"` implements that choice inside this service's existing Engine, transport, provider, durable Store, Cookie onboarding, administrative gate and read-only checks. It does **not** launch the stock daemon or introduce another credential/session owner.

Source: pinned `bytehola-muse-guardian-b624187/MuseAutoApprove/muse-daemon.cjs`, lines 95–159: default always, global `destination_domain`, fallback enabled; union of `pending` and `pending_approvals` IDs; no card-type, option, label or destination filtering. Original `approval_id` is routed through this service's existing `/approvals/<literal-id>/decide` path, not duplicated in its JSON body.

### Configuration

The parser still defaults to `approvalStrategy: "strict"`, `decision: "allow_once"`, observe mode and `autoLogin: false`. Existing strict behavior is unchanged. Installation `config.example.json` deliberately remains strict/observe with an empty hostname list. This opt-in is configuration-only; **there is no strategy switch in the UI**.

The requested activation values, to be applied by the parent after review/build, are:

```json
{
  "mode": "approve",
  "approvalStrategy": "upstream",
  "decision": "allow_always",
  "upstreamScope": "destination_domain",
  "upstreamFallbackOnce": true,
  "intervalMs": 10000,
  "autoLogin": false,
  "hostnames": null,
  "connectorsEnabled": false,
  "vms": [{ "id": "replace-with-explicit-selected-vm" }],
  "timeoutMs": 15000
}
```

The VM is an illustrative placeholder, not a discovered target. Existing onboarding active VM selection still applies; keep the explicitly selected VM in configuration as required by the startup guard. Restart is required after configuration changes. Pause/resume never changes strategy or mode. This task did not write production configuration or activate anything.

| Setting | Contract |
|---|---|
| `approvalStrategy` | `strict` (default) or `upstream` |
| `upstreamScope` | Default `destination_domain`; literal token `[a-z][a-z0-9_]{0,63}`; used globally, not inferred from the card |
| `upstreamFallbackOnce` | Boolean, default true; used only after an upstream always attempt is definitely rejected |
| `decision` in upstream | Only `allow_once` or `allow_always`; `prefer_always` is rejected as ambiguous |
| `hostnames` in upstream | Must be null; a non-null filter is rejected rather than silently ignored |
| `connectorsEnabled` in upstream | Ignored deliberately; false does **not** disable connector IDs in this strategy |

**Scope risk:** Every eligible ID receives the same configured decision/scope regardless of card type, destination, metadata, advertised options, option labels, reader eligibility or list/detail target differences. In particular, a network card displaying a narrower destination/site label still receives `destination_domain`, which may grant broader network access. A Gmail/recipient-shaped card also receives `destination_domain` first by default; it may work only through `allow_once` fallback. **This does not promise recipient-specific permanent authorization.** Setting the global scope to `recipient` preserves that exact token but does not validate server support and applies to every card, not just Gmail. Switching to once/strict does not revoke existing permanent grants.

## Processing and deliberate differences from the original

1. Validate the list envelope (`pending`, `pending_approvals`, or both; optional `schema_version: 1`; combined maximum 2000 entries). Merge/deduplicate literal IDs matching `[A-Za-z0-9_-]{1,128}`. Skip invalid individual IDs without trimming/coercing/repairing them; reject malformed/oversized envelopes. Ignore all card schemas and presentation fields. Keep only IDs and known positive safe-integer `request_expires_at_ms` timestamps; duplicate known expiry uses the earliest. A missing/unrecognized timestamp is not a type-based block.
2. Respect approve/observe, readOnly, paused, shutdown, shared terminal breaker and existing ledger gates. The onboarding read-only list check uses the same ID-only list parser when upstream is selected, preventing a hidden strict dual-view parser from blocking it. It never sends a decision.
3. Before the first send, GET detail and require the same literal ID, explicit pending status and no known expiry. This is intentionally **not** `sameAuthorization`, a schema/option filter or target comparison. Recheck gates and known expiry after awaits and durable writes.
4. Persist uncertain submission intent before sending. For always, the exact JSON body is:

   ```json
   { "decision": "allow_always", "always_scope": "destination_domain", "allow_always_scope": "destination_domain" }
   ```

   Both aliases use the configured global token. Once is exactly `{ "decision": "allow_once" }`, without scopes.
5. A successful RPC is **not** a verified approval. GET authoritative detail. Same-ID approved/allowed status records `approved` independently of decision/scope conformity. Preserve requested `expectedScope` and literal returned aliases separately; `destination` and `destination_domain` are not equivalent. Missing decision/scope yields unknown conformity; different decision/scope yields mismatch as documented in GENERIC-REPAIR.md. Never send again to repair a mismatch. Denied/expired/cancelled can be recorded as such. Approval acceptance, scope conformity, independent reusable-rule verification and originating-task completion are distinct claims.
6. Completed bounded HTTP **400/422** explicit rejection bodies may be structured JSON, JSON strings, human-message envelopes or plain text. HTTP **2xx** requires a structured explicit `error` or `ok:false` contract. Success/approval contradictions, auth/terminal signals and malformed or incomplete bodies never permit fallback. The real RpcClient preserves sanitized HTTP status, envelope and certainty, never the body. The Engine reconnects without automatic login and GETs fresh detail before considering once. See GENERIC-REPAIR.md for supported grammar and deliberate conservative limits.
7. Fallback additionally requires fresh same-ID pending/unexpired detail, no committed decision or either permanent-scope alias, and no nonempty/malformed applied-rule list. Approved, changed-ID, expired, malformed or unavailable readback never triggers once. Persist a **second uncertain intent** before the one fallback send. Replace the expected decision with once and clear the top-level expected permanent scope. The two nonsecret attempts remain in the ledger. Recheck gates/expiry after this write; GET detail again after the fallback.
8. Timeouts, reset/disconnect, malformed JSON/incomplete bodies, arbitrary RPC errors, HTTP 5xx, authentication 401/403, throttling/429, CAPTCHA and no-match never authorize fallback. Known terminal errors retain the durable breaker. An ambiguous nonterminal send may be confirmed by a matching authoritative readback, but cannot generate a second send merely because readback is still pending.
9. Never resend an existing uncertain ID after another poll, restart or strategy change. This also applies to a crash immediately after either durable intent but before its send. Recovery only reconciles; it does not resume an interrupted fallback sequence. Any persistence failure stops the Engine and latches its in-memory pause; a failed disk cannot be claimed to have saved the new pause. Preserve ledger state and use controlled recovery rather than deleting uncertain entries.

The original's catch-all fallback and `done++` on a successful RPC are deliberately **not** copied. Durable intent, authoritative verification, bounded schema/ID checks, light preflight, and no fallback on ambiguous/auth/terminal errors are the announced operational safeguards, not hidden per-type policy restrictions.

## Ledger and privacy

New upstream records contain `approvalStrategy: "upstream"`, status, timestamp, decision, optional nonsecret `expectedScope`, and at most two timestamped decision/scope attempts with durable allowlisted outcome diagnostics. Approved records add `decisionConformity`, `scopeConformity`, `returnedDecision` and `returnedScopes`. Cached status adds `approvedScopeMismatch`; `uncertain` remains the unresolved count. History records intent/outcome/readback/fallback-evaluation events. Pending cache contains only VM/ID, fixed eligibility/reason and configured decision. Raw payloads, recipients, account/connector metadata, labels, previews, subjects and upstream error bodies are not copied to pending/history/ledger.

The Store's existing atomic fsync/rename and capacity limits remain in use. Existing upstream records retain separate decision/scope conformity reporting even if future configuration switches back to strict. Untouched historical strict behavior remains in `src/policy.cjs` and the original baseline tests.

## Local evidence and handoff

- Baseline hashes before edits: `evidence/baseline-sha256.json`.
- Baseline execution: `evidence/baseline-test.txt` (212 passing tests).
- RED/GREEN runs: `evidence/upstream-red-*.txt`, `evidence/upstream-green-*.txt`.
- Final full-suite, syntax checks and hashes: `evidence/upstream-strategy-manifest.json` and referenced artifacts.
- Synthetic Engine + real Store fixtures cover mismatched six/raw vs three/typed IDs, unknown cards, Gmail/recipient and narrower network labels, once-only connectors, exact wire parameters, configured scope, structured rejection fallback, ambiguous/auth/terminal failures, readback mismatches, both intent crashes, actual nonroot filesystem failures, and pause/shutdown/readOnly/observe gates. Real RpcClient frame tests exercise the rejection marker and reconnection through the actual Engine.

No Muse requests, real credentials, remote changes, image builds or deployment were performed. Local regression results are not live approval acceptance. Parent review, target image build and separately authorized activation/live verification remain outside this artifact.
