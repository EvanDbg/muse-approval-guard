"use strict";
// Local synthetic upstream only; real migration, SQLite, durable files and HTTP.
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os"), http = require("node:http");
const { startMultiService } = require("../src/multi-service.cjs");
const { parseConfig } = require("../src/config.cjs");
const { Store, atomicJSON, readJSON } = require("../src/state.cjs");
const { Archive } = require("../src/archive.cjs");
const { hashPassword } = require("../src/admin-auth.cjs");
const origin = "https://repair.synthetic.invalid", password = "synthetic-repair1-password";
let auth;
const row = (s, id) => s.ops().accounts.find(a => a.id === id);
async function until(fn) {
  for (let i = 0; i < 1000; i++) {
    if (fn()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail("synthetic worker did not finish startup poll");
}
function api(s) {
  let credentials = {};
  function request(route, body, headers = {}) {
    const raw = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = http.request({host: "127.0.0.1", port: s.admin.address().port,
        path: route, method: raw === undefined ? "GET" : "POST",
        headers: {Host: new URL(origin).host, Origin: origin, ...credentials,
          ...(raw === undefined ? {} : {"Content-Type": "application/json", "Content-Length": Buffer.byteLength(raw)}), ...headers}}, res => {
        let text = "";
        res.on("data", b => text += b);
        res.on("end", () => {
          try { resolve({status: res.statusCode, headers: res.headers, json: JSON.parse(text), text}); }
          catch (e) { reject(e); }
        });
      });
      req.on("error", reject); req.end(raw);
    });
  }
  return {request, async login() {
    const login = await request("/api/login", {password});
    assert.equal(login.status, 200);
    credentials.Cookie = login.headers["set-cookie"][0].split(";")[0];
    const status = await request("/api/status");
    assert.equal(status.status, 200);
    credentials["X-CSRF-Token"] = status.json.csrfToken;
    assert.equal(typeof credentials["X-CSRF-Token"], "string");
  }};
}
async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "m7-")), services = [];
  t.after(async () => {
    for (const s of services.reverse()) await s.stop();
    fs.rmSync(dir, {recursive: true, force: true});
  });
  const cfg = parseConfig({mode: "observe", vms: [{id: "legacy-vm"}], approvalStrategy: "upstream", intervalMs: 1000});
  const store = new Store(dir);
  store.state.paused = true; store.save();
  const archive = new Archive({dataDir: dir, store}); archive.close();
  const calls = {connects: [], lists: [], decisions: []};
  auth ||= await hashPassword(password);
  const options = {dataDir: dir, secretsDir: path.join(dir, "secrets"), config: cfg,
    admin: {origin, port: 0, auth},
    onboardingCheck: async (_cookie, vm) => ({candidates: [{id: "healthy-vm"}], vmChecked: !!vm}),
    providerOptions: {connectImpl: async vm => {
      calls.connects.push(vm.id);
      return {list: async () => { calls.lists.push(vm.id); return {pending: []}; },
        decide: async () => { calls.decisions.push(vm.id); }, close() {}};
    }}};
  async function start() {
    const s = await startMultiService(options); services.push(s); return s;
  }
  const s = await start();
  const legacy = path.join(dir, "accounts", "default");
  assert.equal(readJSON(path.join(legacy, "legacy-config.json")).vms[0].id, "legacy-vm");
  assert.equal(readJSON(path.join(legacy, "state.json")).archiveId, store.state.archiveId);
  const {id} = await s.accounts.create("Healthy sibling");
  await s.accounts.save(id, "synthetic-healthy-cookie");
  await s.accounts.check(id);
  await s.accounts.select(id, "healthy-vm", row(s, id).onboarding.revision);
  await s.accounts.check(id); await s.accounts.finish(id);
  await s.accounts.control(id, "resume");
  await until(() => calls.lists.length === 1 && !row(s, id).ops.status.busy);
  await s.stop();
  const sibling = path.join(dir, "accounts", id);
  assert.equal(readJSON(path.join(sibling, "state.json")).paused, false);
  calls.connects.length = calls.lists.length = calls.decisions.length = 0;
  return {dir, legacy, sibling, id, calls, start};
}
async function assertIsolated(x, s) {
  await until(() => x.calls.lists.length === 1 && !row(s, x.id).ops.status.busy);
  assert.equal(s.status().storageBlocked, false);
  assert.equal(row(s, "default").ops.status.upstream, "blocked");
  assert.equal(row(s, "default").ops.status.reason, "STATE_CORRUPT");
  assert.equal(row(s, "default").ops.status.paused, true);
  assert.equal(row(s, x.id).ops.status.paused, false);
  assert.deepEqual(x.calls.connects, ["healthy-vm"]);
  assert.deepEqual(x.calls.decisions, []);
  await assert.rejects(s.accounts.control("default", "resume"), {code: "ACCOUNT_STORAGE_BLOCKED"});
  const client = api(s);
  assert.equal((await client.request("/api/accounts")).status, 401);
  await client.login();
  const result = await client.request("/api/accounts");
  assert.equal(result.status, 200);
  assert.equal(result.json.accounts.length, 2);
  assert.equal(result.text.includes("synthetic-healthy-cookie"), false);
  assert.equal(result.text.includes("broken-json"), false);
  assert.equal(s.admin.healthy(), true);
  assert.equal(readJSON(path.join(x.sibling, "state.json")).paused, false);
}
module.exports = { fixture, assertIsolated, api, row };
