"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
function fault(code) {
  return Object.assign(new Error(code), { code });
}
function atomicJSON(file, value) {
  const temp = file + "." + crypto.randomUUID() + ".tmp";
  let fd;
  try {
    fd = fs.openSync(temp, "wx", 0o600);
    fs.writeFileSync(fd, JSON.stringify(value));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temp, file);
    const d = fs.openSync(path.dirname(file), "r");
    try {
      fs.fsyncSync(d);
    } finally {
      fs.closeSync(d);
    }
  } catch {
    if (fd !== undefined) fs.closeSync(fd);
    try {
      fs.unlinkSync(temp);
    } catch {}
    throw fault("STATE_WRITE_FAILED");
  }
}
function readJSON(file) {
  try {
    const s = fs.lstatSync(file);
    if (!s.isFile() || s.size > 8 * 1024 * 1024) throw 0;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw fault("STATE_CORRUPT");
  }
}
const obj = (x) => !!x && typeof x === "object" && !Array.isArray(x);
// Legacy v0.5 records can recover only the earliest timestamp still on disk.
function uncertainSince(s) {
  if (s?.status !== "uncertain") return null;
  const times = [s.firstUncertainAt, s.at, ...(Array.isArray(s.attempts) ? s.attempts.map(a => a?.at) : [])]
    .filter(n => Number.isSafeInteger(n) && n >= 0);
  return times.length ? Math.min(...times) : null;
}
function validState(s) {
  return (
    obj(s) &&
    s.version === 1 &&
    typeof s.paused === "boolean" &&
    Array.isArray(s.history) &&
    s.history.length <= 500 &&
    s.history.every(
      (x) => obj(x) && Number.isFinite(x.at) && typeof x.event === "string",
    ) &&
    obj(s.submissions) &&
    Object.keys(s.submissions).length <= 10000 &&
    Object.entries(s.submissions).every(
      ([k, v]) =>
        /^[a-z0-9-]+:[A-Za-z0-9_-]{1,128}$/.test(k) &&
        obj(v) &&
        ["uncertain", "approved", "denied", "expired", "cancelled", "timed_out"].includes(
          v.status,
        ) &&
        Number.isFinite(v.at) &&
        (v.firstUncertainAt === undefined || (Number.isSafeInteger(v.firstUncertainAt) && v.firstUncertainAt >= 0)),
    ) &&
    obj(s.login) &&
    Array.isArray(s.login.attempts) &&
    s.login.attempts.length <= 2 &&
    s.login.attempts.every(Number.isFinite) &&
    typeof s.login.otpIntent === "boolean" &&
    (s.login.terminal === null || typeof s.login.terminal === "string")
  );
}
class Store {
  constructor(dir) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = path.join(dir, "state.json");
    this.state = fs.existsSync(this.file)
      ? readJSON(this.file)
      : {
          version: 1,
          paused: false,
          submissions: {},
          history: [],
          login: { attempts: [], otpIntent: false, terminal: null },
        };
    if (!validState(this.state)) throw fault("STATE_CORRUPT");
    for (const s of Object.values(this.state.submissions)) {
      const first = uncertainSince(s);
      if (first !== null) s.firstUncertainAt = first;
    }
    this.save();
  }
  save() {
    // More per-attempt diagnostics must not produce a file readJSON refuses.
    if (!validState(this.state) || Buffer.byteLength(JSON.stringify(this.state)) > 8 * 1024 * 1024)
      throw fault("STATE_INVALID");
    atomicJSON(this.file, this.state);
  }
  event(event, extra = {}) {
    this.state.history.push({ at: Date.now(), event, ...extra });
    this.state.history = this.state.history.slice(-500);
    this.save();
  }
}
function validateCookies(list) {
  if (
    !Array.isArray(list) ||
    list.length > 200 ||
    list.some(
      (c) =>
        !obj(c) ||
        typeof c.name !== "string" ||
        typeof c.value !== "string" ||
        !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(c.name) ||
        /[\x00-\x20\x7f;,]/.test(c.value) ||
        c.value.length > 16384,
    ) ||
    list.filter((c) => c.name === "hatch_sess").length > 1
  )
    throw fault("COOKIES_INVALID");
  return list;
}
// Shared active/onboarding/legacy rotation semantics. Only the session value is
// observed; attributes do not count as a credential rotation.
function rotatedSession(sets) {
  let value;
  for (const set of sets) {
    const match = /^hatch_sess=([^;]*)/.exec(set);
    if (!match) continue;
    value = match[1];
    const age = /;\s*max-age=(-?\d+)(?:;|$)/i.exec(set);
    const expires = /;\s*expires=([^;]+)(?:;|$)/i.exec(set);
    if ((age && Number(age[1]) <= 0) || (!age && expires && Number.isFinite(Date.parse(expires[1])) && Date.parse(expires[1]) <= Date.now())) value = "";
  }
  return value;
}
class Cookies {
  constructor(dir, importFile) {
    this.file = path.join(dir, "cookies.json");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (fs.existsSync(this.file))
      this.list = validateCookies(readJSON(this.file));
    else if (importFile && fs.existsSync(importFile)) {
      this.list = validateCookies(readJSON(importFile));
      atomicJSON(this.file, this.list);
    } else this.list = [];
  }
  header() {
    const c = this.list.find((c) => c.name === "hatch_sess");
    if (!c?.value) throw fault("NO_SESSION");
    return "hatch_sess=" + c.value;
  }
  rotate(sets) {
    const value = rotatedSession(sets);
    if (value === undefined) return;
    const list = this.list.filter((c) => c.name !== "hatch_sess");
    if (value)
      list.push({ name: "hatch_sess", value, domain: ".muse.ai", path: "/" });
    validateCookies(list);
    atomicJSON(this.file, list);
    this.list = list;
  }
}
module.exports = { Store, Cookies, rotatedSession, atomicJSON, readJSON, fault, uncertainSince };
