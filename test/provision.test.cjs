"use strict";
const { test } = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path"),
  cp = require("node:child_process");
test("provision helper writes random password only to exclusive 0600 output, salted hash authenticates and never prints password", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "provision-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const outside = path.join(dir, "owner-password.txt"),
    hash = path.join(dir, "admin-auth.json");
  const script = path.join(__dirname, "../scripts/provision-admin.cjs");
  const r = cp.spawnSync(
    process.execPath,
    [script, "--auth-file", hash, "--password-file", outside],
    { encoding: "utf8" },
  );
  assert.equal(r.status, 0, r.stderr);
  const password = fs.readFileSync(outside, "utf8").trim();
  assert.ok(password.length >= 32);
  assert.equal((r.stdout + r.stderr).includes(password), false);
  assert.equal(fs.statSync(outside).mode & 0o777, 0o600);
  assert.equal(fs.statSync(hash).mode & 0o777, 0o600);
  const material = JSON.parse(fs.readFileSync(hash));
  assert.equal(JSON.stringify(material).includes(password), false);
  const { AdminAuth } = require("../src/admin-auth.cjs");
  assert.ok((await new AdminAuth(material).login(password, "test")).id);
  const again = cp.spawnSync(
    process.execPath,
    [script, "--auth-file", hash, "--password-file", outside],
    { encoding: "utf8" },
  );
  assert.notEqual(again.status, 0);
  assert.equal(fs.readFileSync(outside, "utf8").trim(), password);
});
test("provision helper refuses plaintext password inside project", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "provision-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(__dirname, "forbidden-password.txt");
  const r = cp.spawnSync(
    process.execPath,
    [
      path.join(__dirname, "../scripts/provision-admin.cjs"),
      "--auth-file",
      path.join(dir, "auth.json"),
      "--password-file",
      file,
    ],
    { encoding: "utf8" },
  );
  assert.notEqual(r.status, 0);
  assert.equal(fs.existsSync(file), false);
});
