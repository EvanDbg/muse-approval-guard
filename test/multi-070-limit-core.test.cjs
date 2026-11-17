"use strict";
const test = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs"),
  path = require("node:path"),
  os = require("node:os");
const { parseConfig } = require("../src/config.cjs");
const { startService } = require("../src/service.cjs");
const { Store, atomicJSON, readJSON } = require("../src/state.cjs");
const { Archive } = require("../src/archive.cjs");
const { request } = require("../src/cli.cjs");
const { spawn } = require("node:child_process");
const modulePath = path.join(__dirname, "../src/multi-service.cjs");
const immediate = () => new Promise((r) => setImmediate(r));
async function until(fn) {
  for (let i = 0; i < 2500; i++) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw Error("fixture timeout");
}
const config = (extra) =>
  parseConfig({
    mode: "approve",
    vms: [{ id: "legacy-vm" }],
    approvalStrategy: "upstream",
    upstreamRetryPending: true,
    decision: "allow_always",
    intervalMs: 1000,
    ...extra,
  });
function dir(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "m7-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}
async function start(t, d, extra = {}) {
  assert.equal(
    fs.existsSync(modulePath),
    true,
    "multi-account supervisor must exist",
  );
  const { startMultiService } = require(modulePath);
  const s = await startMultiService({
    dataDir: d,
    secretsDir: path.join(d, "secrets"),
    config: config(),
    ...extra,
  });
  t.after(() => s.stop());
  return s;
}
const row = (s, id) => s.accounts.snapshot().accounts.find((a) => a.id === id);
const ns = (d, id) => path.join(d, "accounts", id);
async function onboard(s, id, cookie, vm = "vm-a") {
  await s.accounts.save(id, cookie);
  await s.accounts.check(id);
  await s.accounts.select(id, vm, row(s, id).onboarding.revision);
  await s.accounts.check(id);
  await s.accounts.finish(id);
}
function boundary() {
  const sends = [],
    reads = [],
    jars = [];
  let slow = null;
  return {
    sends,
    reads,
    jars,
    setSlow: (p) => (slow = p),
    options: {
      onboardingCheck: async (cookie, vm) => ({
        candidates: [
          { id: cookie.includes("two") ? "vm-b" : "vm-a" },
          { id: "vm-c" },
        ],
        vmChecked: !!vm,
      }),
      providerOptions: {
        connectImpl: async (vm, jar) => {
          const cookie = jar.header();
          jars.push({ vm: vm.id, cookie });
          if (vm.id === "vm-a" && slow) await slow;
          let sent = false;
          return {
            list: async () => ({
              pending: [{ approval_id: "same-id", status: "pending" }],
            }),
            detail: async (id) => {
              reads.push({ vm: vm.id, id });
              return {
                approval: {
                  approval_id: id,
                  status: sent ? "approved" : "pending",
                  decision: sent ? "allow_always" : undefined,
                  scope: "destination_domain",
                },
              };
            },
            decide: async (id) => {
              sends.push({ vm: vm.id, id, cookie });
              sent = true;
            },
            close() {},
          };
        },
      },
    },
  };
}

test("bounded registry rejects account 33 and invalid IDs without touching filesystem", async (t) => {
  const d = dir(t),
    s = await start(t, d);
  for (let i = 0; i < 32; i++) await s.accounts.create("account " + i);
  await assert.rejects(s.accounts.create("overflow"), {
    code: "ACCOUNT_LIMIT",
  });
  assert.equal(s.accounts.snapshot().accounts.length, 32);
  assert.equal(fs.readdirSync(path.join(d, "accounts")).length, 32);
  await assert.rejects(s.accounts.rename("default\n", "bad"), {
    code: "ACCOUNT_NOT_FOUND",
  });
});
