"use strict";
const { classify, parsePending, authoritative, sameAuthorization } = require("./policy.cjs");
const { fault } = require("./state.cjs");
const { LoginGuard } = require("./auth.cjs");
const { storageError } = require("./session.cjs");
const upstreamStrategy = require("./upstream.cjs");
const terminalErrors = new Set(["NO_MATCH", "CAPTCHA", "RATE_LIMIT"]);
const blocked = new Set([
  "NO_SESSION",
  "HTTP_401",
  "HTTP_403",
  "HTTP_429",
  "NO_CREDENTIALS",
  "LOGIN_BREAKER",
  "LOGIN_TERMINAL",
  "LOGIN_OTP_UNCERTAIN",
  "NO_MATCH",
  "CAPTCHA",
  "RATE_LIMIT",
  "COOKIES_INVALID",
  "STATE_CORRUPT",
]);
class Engine {
  constructor(config, store, clientFactory, archive = null) {
    this.archive = archive;
    this.readbackDegraded = false;
    this.config = config;
    this.store = store;
    this.factory = clientFactory;
    this.clients = new Map();
    this.pending = [];
    this.upstream = "blocked";
    this.reason = "NOT_CHECKED";
    this.busy = false;
    this.stopping = false;
    this.lastPoll = null;
    this.vmWakePending = false;
  }
  async client(vm, allowLogin) {
    if (this.stopping) throw fault("STOPPING");
    if (this.blockTerminal()) throw fault("LOGIN_TERMINAL");
    if (!this.clients.has(vm.id)) {
      const client = await this.factory(vm, { allowLogin });
      if (this.stopping || this.blockTerminal()) {
        client.close();
        throw fault(this.stopping ? "STOPPING" : "LOGIN_TERMINAL");
      }
      this.clients.set(vm.id, client);
    }
    return this.clients.get(vm.id);
  }
  blockTerminal() {
    // The shared durable breaker applies to cached sessions, not only connects.
    // Do not overwrite a stronger shutdown/storage-failure latch.
    if (this.stopping || !this.store.state.login.terminal) return false;
    for (const client of this.clients.values()) client.close();
    this.clients.clear();
    this.pending = [];
    this.upstream = "blocked";
    this.reason = this.config.approvalStrategy === "upstream" && this.config.upstreamRetryPending &&
      ["HTTP_401", "HTTP_403"].includes(this.store.state.login.terminal)
      ? this.store.state.login.terminal : "LOGIN_TERMINAL";
    return true;
  }
  reset(vm) {
    this.clients.get(vm.id)?.close();
    this.clients.delete(vm.id);
  }
  archived(key) { return this.archive ? this.archive.has(key) : false; }
  async reconcile(api, key, id, detail) {
    const s = this.store.state.submissions[key];
    if (!s || s.status !== "uncertain" || this.archived(key)) return;
    if (upstreamStrategy.expiry(s) && upstreamStrategy.expiry(s) <= Date.now()) {
      upstreamStrategy.commit(this, key, {...s, status: "expired", retryWaiting: false, nextRetryAt: null}, "reconciled", {status: "expired"});
      return;
    }
    if (s.approvalStrategy === "upstream" || this.config.approvalStrategy === "upstream") {
      let result;
      try { result = detail === undefined ? await api.detail(id) : detail; }
      catch (e) {
        if (storageError(e)) throw e;
        this.readbackDegraded = true;
        upstreamStrategy.outcome(this, key, { readback: "unavailable", fallbackReason: "readback_unavailable" });
        if (upstreamStrategy.fatal.has(e.code)) throw e;
        return;
      }
      return upstreamStrategy.observe(this, key, id, result);
    }
    let status;
    try {
      const submission = this.store.state.submissions[key];
      const result = detail === undefined ? await api.detail(id) : detail;
      status = submission.approvalStrategy === "upstream" || this.config.approvalStrategy === "upstream"
        ? upstreamStrategy.authoritative(result, id, submission)
        : authoritative(result, id);
      if (!status && !upstreamStrategy.pendingDetail(result, id)) this.readbackDegraded = true;
    } catch (e) {
      if (
        ((this.store.state.submissions[key].approvalStrategy === "upstream" || this.config.approvalStrategy === "upstream") && upstreamStrategy.fatal.has(e.code)) ||
        terminalErrors.has(e.code) ||
        storageError(e)
      )
        throw e;
      this.readbackDegraded = true;
      // Unknown upstream state is deliberately left quarantined.
      return;
    }
    if (status) {
      const submission = this.store.state.submissions[key];
      const previousStatus = submission.status;
      const history = this.store.state.history.slice();
      try {
        submission.status = status;
        this.store.event("reconciled", { key, status });
      } catch (e) {
        // A failed commit must not expose success in cached status/history.
        submission.status = previousStatus;
        this.store.state.history = history;
        throw e; // Let poll's persistence-failure handler latch closed.
      }
    }
  }
  async poll({ readOnly = false, allowLogin = true, onUpgradeFailure } = {}) {
    if (this.busy || this.stopping) return;
    if (this.config.vms.length && this.blockTerminal()) {
      this.vmWakePending = false;
      this.lastPoll = Date.now();
      return;
    }
    this.busy = true;
    this.readbackDegraded = false;
    const pending = [];
    let failed = false, wakeCandidate = false;
    try {
      for (const vm of this.config.vms) {
        if (this.stopping) break;
        try {
          let api;
          try {
            api = await this.client(
              vm,
              allowLogin && !readOnly && !this.store.state.paused &&
                !(this.config.approvalStrategy === "upstream" && this.config.upstreamRetryPending),
            );
          } catch (err) {
            if (err?.code === "WS_OPEN" && [502,503,504].includes(err.upgradeStatus)) {
              // This is evidence from this poll, independent of any earlier wake request.
              wakeCandidate = this.config.vms.length === 1;
              if (!readOnly && !this.stopping && !this.store.state.paused) onUpgradeFailure?.(vm.id);
            }
            throw err;
          }
          if (this.config.approvalStrategy === "upstream") {
            await upstreamStrategy.poll(this, vm, api, pending, readOnly);
            continue;
          }
          let items = [], listError;
          try { items = parsePending(await api.list()); }
          catch (e) { if (storageError(e) || upstreamStrategy.fatal.has(e.code)) throw e; listError = e; this.readbackDegraded = true; this.reset(vm); }
          for (const [key, s] of Object.entries(this.store.state.submissions)) {
            if (key.startsWith(vm.id + ":") && s.status === "uncertain")
              await this.reconcile(listError ? await this.client(vm, false) : api, key, key.slice(vm.id.length + 1));
          }
          if (listError) throw listError;
          for (const a of items) {
            const p = classify(a, this.config),
              id = a.approval_id,
              key = vm.id + ":" + id;
            if (this.archived(key)) continue;
            pending.push({
              vm: vm.id,
              id,
              eligible: p.eligible,
              reason: p.reason,
              ...(p.decision ? { decision: p.decision } : {}),
              ...(p.hostname ? { hostname: p.hostname } : {}),
            });
            if (
              this.stopping ||
              readOnly ||
              this.config.mode !== "approve" ||
              this.store.state.paused ||
              !p.eligible ||
              this.store.state.submissions[key] || this.archived(key)
            )
              continue;
            let detail;
            try { detail = await api.detail(id); }
            catch (e) { this.readbackDegraded = true; throw e; }
            const q = classify(detail?.approval, this.config);
            if (!upstreamStrategy.validDetail(detail, id)) this.readbackDegraded = true;
            if (
              !upstreamStrategy.validDetail(detail, id) ||
              !q.eligible ||
              detail.approval.approval_id !== id ||
              q.decision !== p.decision ||
              !sameAuthorization(a, detail.approval)
            )
              continue;
            // Recheck after awaits: pause/SIGTERM may have arrived during detail.
            if (this.stopping || this.store.state.paused || this.archived(key)) continue;
            if (Object.keys(this.store.state.submissions).length >= 10000)
              throw fault("SUBMISSION_CAPACITY");
            const at = Date.now();
            this.store.state.submissions[key] = {
              status: "uncertain",
              at, firstUncertainAt: at,
              decision: q.decision,
            };
            this.store.event("submission_intent", { key, decision: q.decision });
            const params = q.params;
            // fsync can take time. Expired intent remains quarantined, unsent.
            if (this.stopping || this.store.state.paused || this.archived(key) || !classify(detail.approval, this.config).eligible) continue;
            try {
              await api.decide(id, params);
            } catch (e) {
              if (
                terminalErrors.has(e.code) ||
                storageError(e)
              )
                throw e;
              this.reset(vm);
            }
            // A decision reply is NOT confirmation; authoritative GET is mandatory.
            const reader = await this.client(vm, false);
            await this.reconcile(reader, key, id);
          }
        } catch (e) {
          if (this.stopping && this.reason === "STATE_WRITE_FAILED") { failed = true; break; }
          if (terminalErrors.has(e.code) || (this.config.approvalStrategy === "upstream" &&
              this.config.upstreamRetryPending && ["HTTP_401", "HTTP_403", "HTTP_429", "LOGIN_TERMINAL"].includes(e.code))) {
            try {
              new LoginGuard(this.store).stop(e.code);
              this.blockTerminal();
            } catch (storageError) {
              e = storageError;
            }
          }
          if (storageError(e)) {
            this.close();
            this.store.state.paused = true;
            this.upstream = "blocked";
            this.reason = "STATE_WRITE_FAILED";
            failed = true;
            break;
          }
          failed = true;
          this.reset(vm);
          this.upstream = blocked.has(e.code) ? "blocked" : "degraded";
          this.reason = blocked.has(e.code) ? e.code : "UPSTREAM_UNAVAILABLE";
        }
      }
      this.pending = pending.slice(0, 2000);
      if (!failed && !this.stopping && this.readbackDegraded) {
        this.upstream = "degraded"; this.reason = "READBACK_DEGRADED";
      }
      if (!failed && !this.stopping && !this.readbackDegraded) {
        this.upstream = this.config.vms.length ? "healthy" : "blocked";
        this.reason = this.config.vms.length ? null : "EXPLICIT_VM_REQUIRED";
      }
      this.vmWakePending = wakeCandidate && this.reason === "UPSTREAM_UNAVAILABLE" && !this.readbackDegraded;
      this.lastPoll = Date.now();
    } finally {
      this.busy = false;
    }
  }
  close() {
    this.stopping = true;
    for (const c of this.clients.values()) c.close();
    this.clients.clear();
  }
}
module.exports = { Engine };
