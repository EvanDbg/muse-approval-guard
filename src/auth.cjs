"use strict";
const sodium = require("sodium-native");
const crypto = require("node:crypto");
const { fault } = require("./state.cjs");
const { httpJSON, headers } = require("./transport.cjs");
class LoginGuard {
  constructor(store, clock = Date.now) {
    this.store = store;
    this.clock = clock;
  }
  begin() {
    const g = this.store.state.login,
      now = this.clock();
    if (g.terminal) throw fault("LOGIN_TERMINAL");
    if (g.otpIntent) throw fault("LOGIN_OTP_UNCERTAIN");
    g.attempts = g.attempts.filter((t) => now - t < 6 * 3600000);
    if (g.attempts.length >= 2) throw fault("LOGIN_BREAKER");
    g.attempts.push(now);
    this.store.save();
  }
  beforeOtp() {
    this.store.state.login.otpIntent = true;
    this.store.save();
  }
  stop(reason) {
    this.store.state.login.terminal = reason;
    this.store.save();
  }
  success() {
    this.store.state.login.otpIntent = false;
    this.store.save();
  }
  reset() {
    if (!this.store.state.paused) throw fault("PAUSE_REQUIRED");
    this.store.state.login = { attempts: [], otpIntent: false, terminal: null, resetAt: this.clock() };
    this.store.event("login_breaker_reset");
  }
}
async function buildBlob(password, pk, keyId, ts) {
  if (
    typeof pk !== "string" ||
    !Number.isInteger(keyId) ||
    keyId < 0 ||
    keyId > 255
  )
    throw fault("LOGIN_SCHEMA");
  const p = Buffer.from(pk, /^[a-fA-F0-9]{64}$/.test(pk) ? "hex" : "base64");
  if (p.length !== 32) throw fault("LOGIN_SCHEMA");
  const aesKey = crypto.randomBytes(32);
  try {
    const seal = Buffer.alloc(32 + sodium.crypto_box_SEALBYTES);
    sodium.crypto_box_seal(seal, aesKey, p);
    const c = crypto.createCipheriv("aes-256-gcm", aesKey, Buffer.alloc(12));
    c.setAAD(Buffer.from(String(ts)));
    const body = Buffer.concat([c.update(password, "utf8"), c.final()]),
      h = Buffer.alloc(4);
    h[0] = 1;
    h[1] = keyId;
    h.writeUInt16LE(seal.length, 2);
    return `#PWD_BROWSER:5:${ts}:${Buffer.concat([h, seal, c.getAuthTag(), body]).toString("base64")}`;
  } finally {
    aesKey.fill(0);
  }
}
function credentialsValid(c) {
  return (
    c &&
    typeof c.email === "string" &&
    /^[^\s@]+@[^\s@]+$/.test(c.email) &&
    c.email.length <= 320 &&
    typeof c.password === "string" &&
    c.password.length > 0 &&
    c.password.length <= 4096
  );
}
const LOGIN_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:153.0) Gecko/20100101 Firefox/153.0";

async function login(
  cred,
  cookies,
  guard,
  request = httpJSON,
  timeout = 15000,
) {
  if (!credentialsValid(cred)) throw fault("NO_CREDENTIALS");
  guard.begin();
  const jar = new Map();
  async function call(step, body, csrf) {
    const r = await request(
      "https://muse.ai/api/auth/native/" + step,
      {
        method: "POST",
        headers: {
          ...headers,
          "User-Agent": LOGIN_UA,
          Referer: "https://muse.ai/login",
          ...(jar.size
            ? { Cookie: [...jar].map(([k, v]) => k + "=" + v).join("; ") }
            : {}),
          ...(csrf ? { "X-Hatch-Csrf-Token": csrf } : {}),
        },
        body: JSON.stringify(body),
      },
      timeout,
    );
    for (const s of r.cookies) {
      const m = /^([A-Za-z0-9_-]+)=([^;]*)/.exec(s);
      if (m && !/[\r\n]/.test(m[2])) {
        if (/expires=Thu,\s*01\s+Jan\s+1970/i.test(s)) jar.delete(m[1]);
        else jar.set(m[1], m[2]);
      }
    }
    const code = r.json?.code || r.json?.error?.code;
    if (["no_match", "NO_MATCH"].includes(code)) throw fault("NO_MATCH");
    if (
      r.json?.captcha_required ||
      ["captcha_required", "CAPTCHA_REQUIRED"].includes(code)
    )
      throw fault("CAPTCHA");
    return r;
  }
  try {
    const r = await call("restart", {}),
      csrf = r.json?.csrf_token,
      pe = r.json?.password_encryption;
    if (r.status !== 201 || typeof csrf !== "string" || !csrf || !pe)
      throw fault("LOGIN_SCHEMA");
    // Commit before sending: timeout/crash must never trigger repeated OTP mail.
    guard.beforeOtp();
    const otp = await call("send-otp", { contact_point: cred.email }, csrf);
    if (![200, 201].includes(otp.status)) throw fault("LOGIN_SCHEMA");
    const blob = await buildBlob(
      cred.password,
      pe.public_key,
      pe.key_id,
      Math.floor(Date.now() / 1000),
    );
    const cp = await call("confirm-password", { password: blob }, csrf);
    if (
      cp.status !== 200 ||
      !cp.cookies.some((c) => /^hatch_sess=[^;]/.test(c))
    )
      throw fault("LOGIN_NO_SESSION");
    cookies.rotate(cp.cookies);
    guard.success();
  } catch (e) {
    if (
      ["NO_MATCH", "CAPTCHA", "RATE_LIMIT", "HTTP_401", "HTTP_403"].includes(
        e.code,
      )
    )
      guard.stop(e.code);
    throw e.code ? e : fault("LOGIN_FAILED");
  }
}

async function loginAndExtractCookie(cred, guard, request = httpJSON, timeout = 15000) {
  let extracted = "";
  const capture = {
    rotate(sets) {
      for (const sc of sets || []) {
        const m = /^hatch_sess=([^;]+)/.exec(sc);
        if (m && m[1]) extracted = m[1];
      }
    },
  };
  await login(cred, capture, guard, request, timeout);
  if (!extracted) throw fault("LOGIN_NO_SESSION");
  return extracted;
}

module.exports = { LoginGuard, buildBlob, login, loginAndExtractCookie, credentialsValid };
