"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const { atomicJSON, readJSON } = require("../src/state.cjs");
const { fixture, assertIsolated, api, row } = require("./multi-070-repair1-fixture.cjs");
const globalCases = [
  ["valid wrong-VM legacy config", "VM_BINDING_MISMATCH", x => {
    const file = path.join(x.legacy, "legacy-config.json"), cfg = readJSON(file);
    cfg.vms = [{id: "healthy-vm"}]; atomicJSON(file, cfg);
  }],
  ["valid multiple-VM legacy config", "VM_BINDING_MISMATCH", x => {
    const file = path.join(x.legacy, "legacy-config.json"), cfg = readJSON(file);
    cfg.vms.push({id: "healthy-vm"}); atomicJSON(file, cfg);
  }],
  ["valid wrong-VM active document", "VM_BINDING_MISMATCH", x => {
    const file = path.join(x.legacy, "onboarding.json"), doc = readJSON(file);
    doc.active = {cookie: "synthetic-conflict-cookie", vm: {id: "healthy-vm"}}; atomicJSON(file, doc);
    // A corrupt local config must not hide an independently readable binding conflict.
    fs.writeFileSync(path.join(x.legacy, "legacy-config.json"), "broken-json");
  }],
  ["corrupt root registry", "REGISTRY_INVALID", x => fs.writeFileSync(path.join(x.dir, "registry.json"), "broken-json")],
  ["duplicate root VM reservation", "REGISTRY_INVALID", x => {
    const file = path.join(x.dir, "registry.json"), reg = readJSON(file);
    reg.accounts[0].boundVmId = "healthy-vm"; atomicJSON(file, reg);
  }],
  ["unknown namespace", "REGISTRY_NAMESPACE_MISMATCH", x => fs.mkdirSync(path.join(x.dir, "accounts", "unknown"))],
  ["symlink legacy config", "NAMESPACE_UNSAFE", x => {
    const file = path.join(x.legacy, "legacy-config.json"), saved = path.join(x.dir, "saved-config.json");
    fs.renameSync(file, saved); fs.symlinkSync(saved, file);
  }],
  ["hardlink legacy config", "NAMESPACE_UNSAFE", x => {
    fs.linkSync(path.join(x.legacy, "legacy-config.json"), path.join(x.dir, "linked-config.json"));
  }],
];
for (const [name, code, mutate] of globalCases) {
  test(`repair1: ${name} remains globally fail-closed before sibling connect`, async t => {
    const x = await fixture(t); mutate(x);
    await assert.rejects(x.start(), {code});
    assert.deepEqual(x.calls.connects, []);
    assert.deepEqual(x.calls.decisions, []);
    assert.equal(fs.existsSync(path.join(x.dir, "control.sock")), false);
    assert.equal(fs.existsSync(path.join(x.dir, "heartbeat.json")), false);
    assert.equal(fs.existsSync(path.join(x.sibling, "control.sock")), false);
  });
}
