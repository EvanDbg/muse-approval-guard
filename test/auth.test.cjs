"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Store, Cookies } = require("../src/state.cjs");
const { LoginGuard, buildBlob, login } = require("../src/auth.cjs");
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-auth-"));
  return { dir, store: new Store(dir) };
}
test("durable login guard limits two attempts per six hours", () => {
  const f = fixture();
  let now = 100000000;
  let g = new LoginGuard(f.store, () => now);
  g.begin();
  g.begin();
  assert.throws(() => g.begin());
  g = new LoginGuard(new Store(f.dir), () => now);
  assert.throws(() => g.begin());
  now += 6 * 3600000 + 1;
  g.begin();
});
test("OTP intent is durable; crash prevents automatically repeating OTP", () => {
  const f = fixture(),
    g = new LoginGuard(f.store);
  g.begin();
  g.beforeOtp();
  assert.throws(() => new LoginGuard(new Store(f.dir)).begin());
});
test("no-match, CAPTCHA, rate limit are terminal until paused explicit reset", () => {
  for (const reason of ["NO_MATCH", "CAPTCHA", "RATE_LIMIT"]) {
    const f = fixture(),
      g = new LoginGuard(f.store);
    g.stop(reason);
    assert.throws(() => g.begin());
    assert.throws(() => g.reset());
    f.store.state.paused = true;
    g.reset();
    g.begin();
  }
});
test("password envelope can be decrypted with synthetic sodium key", async () => {
  const sodium = require("sodium-native"),
    crypto = require("node:crypto"),
    pk = Buffer.alloc(32),
    sk = Buffer.alloc(32);
  sodium.crypto_box_keypair(pk, sk);
  const text = await buildBlob(
    "synthetic-password",
    pk.toString("hex"),
    7,
    123,
  );
  const raw = Buffer.from(text.split(":")[3], "base64");
  assert.equal(raw[1], 7);
  const size = raw.readUInt16LE(2),
    key = Buffer.alloc(32);
  assert.equal(
    sodium.crypto_box_seal_open(key, raw.subarray(4, 4 + size), pk, sk),
    true,
  );
  const d = crypto.createDecipheriv("aes-256-gcm", key, Buffer.alloc(12));
  d.setAAD(Buffer.from("123"));
  d.setAuthTag(raw.subarray(4 + size, 20 + size));
  assert.equal(
    Buffer.concat([d.update(raw.subarray(20 + size)), d.final()]).toString(),
    "synthetic-password",
  );
});
test("login never retries ambiguous OTP and guard survives process restart", async () => {
  const f = fixture(),
    c = new Cookies(f.dir),
    g = new LoginGuard(f.store);
  let calls = 0;
  const request = async (url) => {
    calls++;
    if (url.endsWith("/restart"))
      return {
        status: 201,
        json: {
          csrf_token: "synthetic",
          password_encryption: { public_key: "00".repeat(32), key_id: 1 },
        },
        cookies: [],
      };
    throw Object.assign(new Error("timeout"), { code: "TIMEOUT" });
  };
  await assert.rejects(
    login({ email: "x@example.invalid", password: "synthetic" }, c, g, request),
  );
  assert.equal(calls, 2);
  await assert.rejects(
    login(
      { email: "x@example.invalid", password: "synthetic" },
      c,
      new LoginGuard(new Store(f.dir)),
      request,
    ),
  );
  assert.equal(calls, 2);
});
test("missing credentials never begins network login", async () => {
  const f = fixture();
  let calls = 0;
  await assert.rejects(
    login({}, new Cookies(f.dir), new LoginGuard(f.store), async () => calls++),
  );
  assert.equal(calls, 0);
});
