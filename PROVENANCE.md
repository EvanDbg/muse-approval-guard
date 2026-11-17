# Upstream provenance / 来源

- Upstream repository: https://github.com/bytehola/muse-guardian
- Pinned commit: `b6241874bc85f85790b62cfca672852ec1389343`
- Read-only input: `../bytehola-muse-guardian-b624187/MuseAutoApprove/`
- `src/noise.cjs`: derived from upstream `work/muse-noise.cjs`; preserves Noise XX, AES-GCM nonce ordering, protobuf routing and frame layout. Added bounded protobuf parsing and chunk assembly checks. This is protocol reuse, not a copied daemon.
- `src/transport.cjs`: independently structured transport using upstream token endpoint, WS query, handshake payload, sentinel RPC paths, headers and decision body conventions from `work/muse-rpc.cjs` / `work/auto-approve.cjs`.
- `src/auth.cjs`: password-envelope format and native-login endpoint order adapted from `work/login-lib.cjs`; guard behavior informed by `work/login-guard.cjs`. Removed proxy, repeated HTTP retries, raw responses, session fragments, token persistence and notification shell hooks.
- Config, persistence, classifier, service ownership, CLI, Docker packaging and tests are new for this standalone implementation.

No upstream LICENSE file was present in the supplied snapshot. **No upstream license is invented or granted here.** Redistribution/use rights for derived protocol code require upstream clarification. Package dependency licenses remain those supplied with their packages; this project is marked private and does not declare an umbrella license.

The approval classification schema in this implementation is a conservative local contract, **not a claim that a live Muse response has been verified**. See README and TESTING.
