# v0.5.0 — Owner-opt-in pending-driven retries

## Explicit authorization and limits

`upstreamRetryPending` is a strictly boolean configuration option, **false by default**. It has an effect only with `approvalStrategy: "upstream"`; strict mode and retry-disabled upstream retain their previous decision behavior. The example configuration remains strict/observe, nondeciding and auto-login disabled. No UI switch or credential feature was added.

The owner explicitly authorized retrying after HTTP 500, timeout, transport/application failure or contradictory response **if a fresh authoritative detail for that exact ID still says pending**. This opt-in supersedes the older permanent uncertainty quarantine / definite-rejection prerequisite only in this mode. Retrying an uncertain request can duplicate a decision or produce a broader reusable grant if server observations are stale or non-atomic. There is no exactly-once guarantee. Approved IDs remain deduplicated; the durable ledger is never cleared to manufacture a new ID.

Suggested activation delta, for the authorized operator after review/build (not applied by this local implementation):

```json
{
  "approvalStrategy": "upstream",
  "upstreamRetryPending": true,
  "upstreamScope": "destination_domain",
  "decision": "allow_always",
  "upstreamFallbackOnce": true,
  "autoLogin": false,
  "hostnames": null,
  "intervalMs": 10000
}
```

Preserve the existing explicit selected VM, private Cookie onboarding and persistent data. `mode: "approve"` and unpaused state are separately required. In this opt-in strategy, the sequence below overrides the legacy `decision` and `upstreamFallbackOnce` stage choices. `upstreamScope` remains the literal configured global first-stage scope (default `destination_domain`). No scope token is normalized.

## One generic sequence

1. Union/deduplicate the existing pending-list IDs. Include unresolved durable IDs even when absent from the current list; disappearance is not approval. Keep earliest known expiration, including across restart and temporary detail failures.
2. Read authoritative same-ID detail before **every** decision. Already approved/allowed means success and stop. Denied, cancelled, timed_out or expired means stop. Known elapsed expiration means no send. Unknown/malformed/unavailable detail means durable waiting, not approval and not permission to advance.
3. New cycle: persist intent, then send global `allow_always`, with **both** `always_scope` and `allow_always_scope` equal to the configured token. Persist sanitized outcome and query fresh detail. HTTP/RPC success is not approval.
4. Still pending: persist and send exactly `{ "decision": "allow_once" }`. This is permitted after uncertainty or contradictions as well as explicit rejection. Reconnect closed transports with `allowLogin: false`, never automatic login. Query detail again.
5. Still pending: optionally use one server-offered permanent scope. Fetch a new list and the exact target ID. Only a current typed view (`payload` object) with structured `decision_options` advertising `kind: "allow_always"` and `label: { "kind": "allow_always_scoped", "scope": "literal_token" }` supplies a candidate. Scope must match `[a-z][a-z0-9_]{0,63}`, be uniquely consistent across typed offers and agree with fresh typed detail when present. Missing, ambiguous, malformed, raw-only or already-tried-global scope is skipped. Read detail again before writing. Send the literal token in both scope aliases. There is no per-connector/card branch, scope enumeration or brute force.
6. Still pending or no valid third candidate: schedule the next cycle, not a permanent hang. Delay grows **10 seconds → 30 seconds → 60 seconds**, capped at 60, with no maximum retry count. The due time is a minimum; normal polling and bounded network latency may make actual retries later. Temporary detail/offer failure retains the current next stage and uses the same bounded backoff. Unknown readback never authorizes a stage until a later fresh pending observation.

A cycle has at most three writes. Each intent is fsynced before wire; outcome is committed after wire. A crash after intent resumes only after fresh pending detail: previous global always proceeds to once; previous once proceeds to a fresh offered-scope lookup; completed cycles wait for their durable cooldown. Old uncertain records automatically enter the same flow without deleting history. Existing approved operator recoveries and metadata remain readable and are not resent.

## Safety, state and diagnostics

- Engine busy gate, single service owner, pause, readOnly, observe, shutdown, expiration and terminal breaker still apply. Gates/expiration are rechecked after awaits and durable intent writes.
- HTTP 401/403 durably block auth instead of periodically sending approval attempts. HTTP 429/rate limit, CAPTCHA and NO_MATCH retain terminal behavior. No magic login/OTP recovery is attempted. Existing explicit paused `reset-login-breaker` records its time so a recovered fatal outcome cannot bypass the breaker, while an intentional later reset can release auth failures. Repair the underlying session/condition before resetting; reset is not authentication proof.
- Storage write/validation failure closes all clients and latches the worker closed. The state size/count ceiling remains enforced. Recovery requires a controlled owner intervention, not deletion of the ledger.
- Per-ID attempt ring retains the latest **8** attempts, plus compact `totalAttempts` and `totalCycles`. History retains its existing 500-event bound; the existing 8 MiB file and 10,000-submission ceilings remain. Counts include durable intents (including crash-after-intent), not proof of wire delivery.
- `retryWaiting`, `nextRetryAt`, and allowlisted `lastRetryReason` persist and appear in cached pending data. Service status exposes waiting count and earliest due time. Auth-blocked/gated/resolved rows are not advertised as eligible.
- Each attempt retains only sanitized stage, HTTP status, error code, envelope classification and readback. No raw response bodies, recipient values, subject, payload, signed URLs, Cookies or tokens are persisted by this path. The nonsecret scope vocabulary token itself is retained literally.
- Approval status and requested/returned decision/scope conformity remain distinct. An approved scope mismatch is recorded and stops retries; it never causes another approval attempt. Approval does not independently prove reusable rule installation or downstream task delivery.

## Verification and delivery boundary

The TDD logs and exact source hashes are indexed in `evidence/pending-retry-manifest.json`. Tests exercise real Engine/Store/restart behavior and real RpcClient response parsing with offline injected transport boundaries, including HTTP 500, timeout and contradictory response → pending → once approved. Backoff uses an injected test clock rather than long sleeps. Prior test and evidence files are unchanged.

The initial concurrent full run exceeded the existing per-file 20-second deadline in fsync-heavy suites. `npm test` now runs test files serially with **the same 20-second per-file limit**, removing cross-file disk contention rather than weakening assertions or increasing timeouts. Failed and successful runs are retained separately.

This implementation is local only: no credentials, Muse requests, remote operations, production activation or image build were performed. The parent reported a separately authorized operator HTTP500→fresh pending→once recovery; that is not proof of the resident v0.5.0 path. A newly authorized live request is still required after review/build/activation.

**Cannot guarantee every request will approve.** Server authorization, outage, business validation, expired requests, contradictory/stale state and unavailable compatible scopes can still prevent approval. The generic strategy maximizes permitted recovery attempts without fabricating permission, bypassing auth/rate limits, or claiming success from a response flag.
