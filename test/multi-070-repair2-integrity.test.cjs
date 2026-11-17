"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const {atomicJSON, readJSON} = require("../src/state.cjs");
const {fixture} = require("./multi-070-repair1-fixture.cjs");
for (const [name, code, mutate] of [
  ["valid wrong-VM legacy config", "VM_BINDING_MISMATCH", (x, file) => {
    const cfg = readJSON(file); cfg.vms = [{id: "healthy-vm"}]; atomicJSON(file, cfg);
  }],
  ["valid multiple-VM legacy config", "VM_BINDING_MISMATCH", (x, file) => {
    const cfg = readJSON(file); cfg.vms.push({id: "healthy-vm"}); atomicJSON(file, cfg);
  }],
  ["symlink legacy config", "NAMESPACE_UNSAFE", (x, file) => {
    const saved = path.join(x.dir, "saved-config.json"); fs.renameSync(file, saved); fs.symlinkSync(saved, file);
  }],
  ["hardlink legacy config", "NAMESPACE_UNSAFE", (x, file) => {
    fs.linkSync(file, path.join(x.dir, "linked-config.json"));
  }],
]) {
  test(`repair2: null onboarding cannot hide ${name}; globally refuse before healthy connection`, async t => {
    const x = await fixture(t), file = path.join(x.legacy, "onboarding.json");
    fs.writeFileSync(file, "null");
    mutate(x, path.join(x.legacy, "legacy-config.json"));
    const state = fs.readFileSync(path.join(x.legacy, "state.json"));
    const archive = fs.readFileSync(path.join(x.legacy, "archive.sqlite"));
    await assert.rejects(x.start(), {code});
    assert.deepEqual(x.calls.connects, []);
    assert.deepEqual(x.calls.decisions, []);
    assert.equal(fs.readFileSync(file, "utf8"), "null");
    assert.deepEqual(fs.readFileSync(path.join(x.legacy, "state.json")), state);
    assert.deepEqual(fs.readFileSync(path.join(x.legacy, "archive.sqlite")), archive);
    for (const filename of [path.join(x.dir, "control.sock"), path.join(x.dir, "heartbeat.json"),
      path.join(x.legacy, "control.sock"), path.join(x.sibling, "control.sock")])
      assert.equal(fs.existsSync(filename), false);
  });
}
