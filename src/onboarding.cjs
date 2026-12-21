"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { atomicJSON, readJSON, rotatedSession, fault } = require("./state.cjs");
// RFC 6265 cookie-octet, not an arbitrary HTTP header. Never trim secrets.
function rawCookie(value) {
  if (
    typeof value !== "string" ||
    !value.length ||
    value.length > 16384 ||
    !/^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/.test(value)
  )
    throw fault("COOKIES_INVALID");
  return value;
}
function normalizeCookie(input) {
  if (typeof input !== "string" || Buffer.byteLength(input) > 65536)
    throw fault("COOKIES_INVALID");
  if (!input.trimStart().startsWith("[")) return rawCookie(input);
  let list;
  try {
    list = JSON.parse(input);
  } catch {
    throw fault("COOKIES_INVALID");
  }
  if (!Array.isArray(list) || list.length > 200) throw fault("COOKIES_INVALID");
  const matches = list.filter(
    (c) =>
      c?.name === "hatch_sess" && [".muse.ai", "muse.ai"].includes(c.domain),
  );
  if (!matches.length) throw fault("COOKIES_INVALID");
  const values = new Set(matches.map((c) => rawCookie(c.value)));
  if (values.size !== 1) throw fault("COOKIES_INVALID");
  return [...values][0];
}
function candidates(list) {
  if (!Array.isArray(list) || list.length > 100) throw fault("SESSION_SCHEMA");
  const out = list.map((v) => {
    if (
      !v ||
      typeof v.id !== "string" ||
      !/^[a-z0-9][a-z0-9-]{0,62}$/.test(v.id) ||
      (v.name !== undefined &&
        (typeof v.name !== "string" ||
          !v.name.length ||
          v.name.length > 128 ||
          /[\x00-\x1f\x7f]/.test(v.name)))
    )
      throw fault("SESSION_SCHEMA");
    return { id: v.id, ...(v.name === undefined ? {} : { name: v.name }) };
  });
  if (new Set(out.map((v) => v.id)).size !== out.length)
    throw fault("SESSION_SCHEMA");
  return out;
}
class Exclusive {
  constructor() {
    this.busy = false;
    this.closed = false;
    this.pending = Promise.resolve();
  }
  async run(fn) {
    if (this.closed) throw fault("STOPPING");
    if (this.busy) throw fault("BUSY");
    this.busy = true;
    this.pending = Promise.resolve().then(fn);
    try {
      return await this.pending;
    } finally {
      this.busy = false;
    }
  }
  async close() {
    this.closed = true;
    await this.pending.catch(() => {});
  }
}
const blankDraft = (cookie) => ({
  cookie,
  candidates: [],
  selected: null,
  connection: "untested",
  lastCheck: null,
  vmChecked: false,
  finished: false,
});
function validDocument(d) {
  try {
    if (
      !d ||
      d.version !== 1 ||
      !Number.isSafeInteger(d.revision) ||
      d.revision < 0
    )
      return false;
    for (const entry of [d.draft, d.active])
      if (entry && entry.cookie !== null) rawCookie(entry.cookie);
    if (d.active && (!d.active.vm || candidates([d.active.vm]).length !== 1))
      return false;
    if (d.draft) {
      const s = d.draft;
      candidates(s.candidates);
      if (
        !["untested", "connected", "invalid", "error"].includes(s.connection) ||
        typeof s.vmChecked !== "boolean" ||
        typeof s.finished !== "boolean" ||
        (s.lastCheck !== null && !Number.isFinite(s.lastCheck)) ||
        (s.selected !== null &&
          !s.candidates.some((v) => v.id === s.selected.id))
      )
        return false;
      if (s.selected) candidates([s.selected]);
      if (s.vmChecked && (!s.selected || s.connection !== "connected"))
        return false;
    }
    return d.draft === null || !!d.draft;
  } catch {
    return false;
  }
}
class Onboarding {
  constructor({
    dataDir,
    store,
    config,
    gate = new Exclusive(),
    check,
    activate = () => {},
    activationGuard = () => {},
    onStorageFault = () => {},
  }) {
    this.file = path.join(dataDir, "onboarding.json");
    this.store = store;
    this.config = config;
    this.gate = gate;
    this.checkImpl = check;
    this.activate = activate;
    this.activationGuard = activationGuard;
    this.onStorageFault = onStorageFault;
    this.lastCheckError = null;
    this.doc = fs.existsSync(this.file)
      ? readJSON(this.file)
      : { version: 1, revision: 0, draft: null, active: null };
    if (!validDocument(this.doc)) throw fault("STATE_CORRUPT");
    // Revalidate a draft after process restart; active pair remains authoritative.
    if (this.doc.draft) {
      this.doc.draft = blankDraft(this.doc.draft.cookie);
      this.doc.revision++;
      this.commit(this.doc);
    }
  }
  commit(next) {
    if (!validDocument(next)) throw fault("STATE_CORRUPT");
    try {
      atomicJSON(this.file, next);
    } catch (e) {
      this.failed = true;
      this.onStorageFault();
      throw e;
    }
    this.doc = next;
  }
  guard() {
    if (this.failed) throw fault("STATE_WRITE_FAILED");
    if (this.gate.closed) throw fault("STOPPING");
    if (
      !this.store.state.paused ||
      this.config.mode !== "observe" ||
      this.config.autoLogin
    )
      throw fault("OBSERVE_PAUSE_REQUIRED");
  }
  active() {
    return this.doc.active ? structuredClone(this.doc.active) : null;
  }
  status() {
    const d = this.doc.draft;
    return {
      credentialConfigured: !!(d?.cookie || (!d && this.doc.active?.cookie)),
      connection: d?.connection || "untested",
      candidates: structuredClone(d?.candidates || []),
      selectedVM: d?.selected ? structuredClone(d.selected) : null,
      activeVM: this.doc.active?.vm
        ? structuredClone(this.doc.active.vm)
        : null,
      lastCheck: d?.lastCheck || null,
      vmChecked: d?.vmChecked || false,
      finished: d?.finished || false,
      revision: this.doc.revision,
      mode: this.config.mode,
      paused: this.store.state.paused,
      busy: this.gate.busy,
    };
  }
  save(input) {
    return this.gate.run(() => {
      this.guard();
      const cookie = normalizeCookie(input);
      this.commit({
        ...this.doc,
        revision: this.doc.revision + 1,
        draft: blankDraft(cookie),
      });
      return this.status();
    });
  }
  select(vmId, revision) {
    return this.gate.run(() => {
      this.guard();
      if (revision !== this.doc.revision) throw fault("STALE_REVISION");
      const d = this.doc.draft;
      const vm =
        d?.connection === "connected" &&
        d.candidates.find((v) => v.id === vmId);
      if (!vm) throw fault("VM_NOT_DISCOVERED");
      this.commit({
        ...this.doc,
        revision: this.doc.revision + 1,
        draft: { ...d, selected: vm, vmChecked: false, finished: false },
      });
      return this.status();
    });
  }
  check(wakeRevision) {
    const revision = this.doc.revision;
    return this.gate.run(async () => {
      this.guard();
      if (revision !== this.doc.revision) throw fault("STALE_REVISION");
      const d = this.doc.draft;
      if (!d?.cookie) throw fault("NO_SESSION");
      if (wakeRevision !== undefined && (wakeRevision !== revision || !d.selected || d.finished))
        throw fault("STALE_REVISION");
      let next, storageError;
      try {
        const result = await this.checkImpl(d.cookie, d.selected, cookie => {
          // Rotation commits before subsequent token/WS IO, not at check exit.
          this.commit({ ...this.doc, draft: { ...this.doc.draft, cookie } });
        }, wakeRevision);
        const found = candidates(result.candidates);
        const selected =
          (d.selected && found.find((v) => v.id === d.selected.id)) || null;
        next = {
          ...d,
          cookie: result.cookie === undefined ? d.cookie : result.cookie,
          candidates: found,
          selected,
          connection: "connected",
          vmChecked: !!selected && result.vmChecked === true,
          lastCheck: Date.now(),
          finished: false,
        };
        this.lastCheckError = null;
      } catch (e) {
        this.lastCheckError = typeof e?.code === "string" ? e.code : "COOKIE_CHECK_FAILED";
        storageError = ["STATE_WRITE_FAILED", "STATE_INVALID"].includes(e.code);
        const cookie = Object.hasOwn(e, "onboardingCookie")
          ? e.onboardingCookie
          : d.cookie;
        if (cookie !== null) rawCookie(cookie);
        next = {
          ...blankDraft(cookie),
          connection: ["HTTP_401", "HTTP_403", "NO_SESSION"].includes(e.code)
            ? "invalid"
            : "error",
          lastCheck: Date.now(),
        };
      }
      this.guard();
      if (revision !== this.doc.revision) throw fault("STALE_REVISION");
      try {
        // Preserve a rotated cookie even when the breaker ledger cannot commit.
        this.commit({ ...this.doc, revision: revision + 1, draft: next });
      } finally {
        if (storageError && !this.failed) {
          this.failed = true;
          this.onStorageFault();
        }
      }
      if (storageError) throw fault("STATE_WRITE_FAILED");
      return this.status();
    });
  }
  finish() {
    return this.gate.run(() => {
      this.guard();
      const d = this.doc.draft;
      if (
        !d?.cookie ||
        !d.selected ||
        d.connection !== "connected" ||
        !d.vmChecked
      )
        throw fault("CHECK_SELECTED_VM_REQUIRED");
      // Single commit point. No second jar/target file or partially applied pair.
      // Supervisor reservation is synchronous and durable BEFORE credential activation.
      this.activationGuard({ cookie: d.cookie, vm: d.selected });
      this.commit({
        ...this.doc,
        revision: this.doc.revision + 1,
        draft: { ...d, finished: true },
        active: { cookie: d.cookie, vm: d.selected },
      });
      this.activate(this.active());
      return this.status();
    });
  }
  activeCookies() {
    if (!this.doc.active) return null;
    return {
      header: () => {
        if (!this.doc.active.cookie) throw fault("NO_SESSION");
        return "hatch_sess=" + this.doc.active.cookie;
      },
      rotate: (sets) => {
        const value = rotatedSession(sets);
        if (value === undefined) return;
        if (value) rawCookie(value);
        this.commit({
          ...this.doc,
          active: { ...this.doc.active, cookie: value || null },
          draft: this.doc.draft?.finished
            ? value
              ? { ...this.doc.draft, cookie: value }
              : { ...blankDraft(null), connection: "invalid" }
            : this.doc.draft,
        });
      },
    };
  }
  // Called only by the already-exclusive daemon CLI import command.
  importActive(cookie) {
    rawCookie(cookie);
    if (!this.doc.active) {
      if (this.doc.draft)
        this.commit({
          ...this.doc,
          revision: this.doc.revision + 1,
          draft: blankDraft(cookie),
        });
      return false;
    }
    this.commit({
      ...this.doc,
      revision: this.doc.revision + 1,
      active: { ...this.doc.active, cookie },
      draft: blankDraft(cookie),
    });
    return true;
  }
}
module.exports = {
  Onboarding,
  Exclusive,
  normalizeCookie,
  rawCookie,
  candidates,
};
