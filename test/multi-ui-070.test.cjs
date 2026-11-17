"use strict";
// Synthetic DOM/API boundary tests; not browser layout or real upstream evidence.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { createApp, operationError } = require("../public/app.js");
const A = "a".repeat(32), B = "b".repeat(32);
function dom() {
  const nodes = new Map(), listeners = {};
  class Element {
    constructor() { this.value = ""; this.textContent = ""; this.children = []; this.listeners = {}; this.files = []; this.hidden = false; this.disabled = false; this.attributes = {}; }
    addEventListener(k, f) { this.listeners[k] = f; }
    replaceChildren(...c) { this.children = c; this.textContent = ""; this.value = ""; }
    append(...c) { this.children.push(...c); }
    setAttribute(k, v) { this.attributes[k] = v; }
  }
  return { nodes, listeners, hidden: false, activeElement: null, createElement: () => new Element(),
    getElementById(id) { if (!nodes.has(id)) nodes.set(id, new Element()); return nodes.get(id); },
    addEventListener(k, f) { listeners[k] = f; } };
}
function account(id, name) {
  return { id, label: name, enabled: true, removed: false,
    onboarding: { mode: "observe", paused: true, credentialConfigured: true, connection: "connected", revision: 1,
      candidates: [{ id: "vm-one", name: "VM 一" }, { id: "vm-two", name: "VM 二" }], selectedVM: null, activeVM: null, vmChecked: false, finished: false },
    ops: { version: "0.6.0", status: { mode: "observe", paused: true, busy: false, upstream: "ok", login: {} },
      policy: { effective: "retry_always", scope: "global", intervalMs: 10000 }, session: {}, capacity: {},
      notifications: { enabled: true, configured: true, delivery: "idle", active: [] }, pending: [], history: [{ id: "retained-history", status: "approved" }] } };
}
const snapshot = () => ({ version: "0.7.0", multiAccount: true, globalPaused: false, storageBlocked: false, accounts: [account(A, "账号甲"), account(B, "账号乙")] });
const response = (value, status = 200) => ({ ok: status < 400, status, json: async () => value });
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const text = n => [n.textContent, ...n.children.map(text)].join(" ");
async function setup(handler) {
  const doc = dom(), calls = [], timers = new Map(), confirms = []; let tid = 0, data = snapshot();
  const f = { doc, calls, timers, confirms, el: id => doc.getElementById(id), data: () => data, setData: value => { data = value; } };
  f.app = createApp(doc, async (url, options) => {
    calls.push({ url, options, body: options ? JSON.parse(options.body) : undefined });
    if (url === "/api/status") return response({ multiAccount: true, csrfToken: "synthetic-csrf", globalPaused: data.globalPaused, accountCount: data.accounts.length });
    if (handler) { const result = handler(url, options, f); if (result) return result; }
    return response(options ? { ok: true, accounts: data } : data);
  }, { setTimeout(fn, ms) { timers.set(++tid, { fn, ms }); return tid; }, clearTimeout(id) { timers.delete(id); }, confirm(s) { confirms.push(s); return true; } });
  await f.app.refresh();
  assert.ok(calls.some(c => c.url === "/api/accounts"), "multi-account discovery must fetch the account snapshot");
  return f;
}
async function click(f, id) { assert.equal(f.el(id).disabled, false, `${id} should be enabled`); return f.el(id).listeners.click(); }
async function select(f, id) { f.el("account-select").value = id; return f.el("account-select").listeners.change(); }

test("detects multi status; shows both enabled workers, selection is display-only", async () => {
  const f = await setup();
  assert.ok(f.calls.some(c => c.url === "/api/accounts"));
  assert.equal(f.el("multi-panel").hidden, false);
  assert.match(text(f.el("account-list")), /账号甲/); assert.match(text(f.el("account-list")), /账号乙/);
  f.el("cookie").value = "synthetic-private";
  await select(f, B);
  assert.equal(f.el("cookie").value, ""); assert.equal(f.el("account-label").value, "账号乙");
  assert.equal(f.calls.filter(c => c.options).length, 0);
  assert.match(f.el("account-heading").textContent, /账号乙/);
});

test("cached poll is nonoverlapping, 10s/visible/authenticated; preserves focused edits and VM choice", async () => {
  const wait = deferred(); let delay = false;
  const f = await setup(url => url === "/api/accounts" && delay ? wait.promise : null);
  f.el("cookie").value = "synthetic-private"; f.el("account-label").value = "尚未保存的标签";
  f.el("vm").value = "vm-two"; f.doc.activeElement = f.el("account-label");
  delay = true; const pending = f.app.pollOps(); const before = f.calls.length; await f.app.pollOps(); assert.equal(f.calls.length, before);
  wait.resolve(response(snapshot())); await pending;
  assert.equal(f.el("cookie").value, "synthetic-private"); assert.equal(f.el("account-label").value, "尚未保存的标签"); assert.equal(f.el("vm").value, "vm-two");
  assert.ok([...f.timers.values()].every(t => t.ms === 10000));
  f.doc.hidden = true; f.doc.listeners.visibilitychange(); await f.app.pollOps(); assert.equal(f.calls.length, before); assert.equal(f.timers.size, 0);
  f.app.loggedOut(); f.doc.hidden = false; await f.app.pollOps(); assert.equal(f.calls.length, before);
});

test("account onboarding routes exact revision; save clears credentials without auto-check or VM choice", async () => {
  const f = await setup(); await select(f, B);
  f.el("cookie").value = "synthetic-private"; await click(f, "save");
  assert.equal(f.el("cookie").value, "");
  let last = f.calls.filter(c => c.options).at(-1); assert.equal(last.url, `/api/accounts/${B}/session`); assert.equal(last.body.cookie, "synthetic-private");
  assert.equal(last.options.headers["X-CSRF-Token"], "synthetic-csrf"); assert.equal(f.calls.filter(c => c.options).length, 1);
  await click(f, "check"); assert.equal(f.calls.at(-1).url, `/api/accounts/${B}/check`);
  f.el("vm").value = "vm-two"; await click(f, "select");
  assert.deepEqual(f.calls.at(-1).body, { vmId: "vm-two", revision: 1 });
  const next = snapshot(); next.accounts[1].onboarding.selectedVM = { id: "vm-two" }; next.accounts[1].onboarding.vmChecked = true; f.setData(next); await f.app.pollOps();
  await click(f, "finish"); assert.equal(f.calls.at(-1).url, `/api/accounts/${B}/finish`);
  assert.equal(f.el("account-select").value, B); assert.equal(f.calls.filter(c => c.body?.action === "resume").length, 0);
  await click(f, "ops-approve"); assert.equal(f.calls.at(-1).body.action, "approve");
  await click(f, "ops-resume"); assert.equal(f.calls.at(-1).body.action, "resume");
});

test("slow old account check cannot overwrite switch/pause; locks live until own IO finishes", async () => {
  for (const status of [200, 401]) {
    const wait = deferred();
    const f = await setup((url, options) => url === `/api/accounts/${A}/check` && options ? wait.promise : null);
    const old = click(f, "check"); await select(f, B);
    assert.equal(f.el("save").disabled, true);
    await click(f, "ops-pause");
    await click(f, "global-pause");
    assert.equal(f.calls.filter(c => c.body?.action === "pause").length, 2);
    assert.equal(f.el("save").disabled, true);
    wait.resolve(response(status === 401 ? { error: "UNAUTHORIZED" } : { ok: true, accounts: snapshot() }, status)); await old;
    assert.equal(f.el("account-select").value, B); assert.equal(f.el("workspace").hidden, false);
    assert.equal(f.el("account-label").value, "账号乙"); assert.equal(f.el("save").disabled, false);
  }
});

test("global pause bypasses notification IO and single-flights; old response cannot unpause", async () => {
  const wait = deferred(), pause = deferred();
  const f = await setup((url, options) => {
    if (url === `/api/accounts/${A}/control` && JSON.parse(options.body).action === "test-notification") return wait.promise;
    if (url === "/api/ops/control") return pause.promise;
    return null;
  });
  const old = click(f, "ops-test-notification"), emergency = click(f, "global-pause");
  assert.equal(f.el("global-pause").disabled, true); await f.el("global-pause").listeners.click();
  assert.equal(f.calls.filter(c => c.url === "/api/ops/control").length, 1);
  const paused = snapshot(); paused.globalPaused = true; pause.resolve(response({ ok: true, ops: paused })); await emergency;
  assert.match(f.el("global-state").textContent, /已暂停/); assert.equal(f.el("ops-resume").disabled, true);
  wait.resolve(response({ ok: true, accounts: snapshot() })); await old;
  assert.match(f.el("global-state").textContent, /已暂停/);
  assert.equal(f.el("save").disabled, false);
});

test("lifecycle create rename disable remove restore are explicit; retained history stays readable", async () => {
  const f = await setup(); f.el("account-new-label").value = "新账号"; await click(f, "account-create");
  assert.equal(f.calls.at(-1).url, "/api/accounts"); assert.deepEqual(f.calls.at(-1).body, { label: "新账号" });
  f.el("account-label").value = "改名"; await click(f, "account-rename"); assert.equal(f.calls.at(-1).url, `/api/accounts/${A}/label`);
  await click(f, "account-disable"); assert.deepEqual(f.calls.at(-1).body, { action: "disable" });
  await click(f, "account-remove"); assert.equal(f.calls.at(-1).url, `/api/accounts/${A}/remove`);
  const removed = snapshot(); removed.accounts[0].removed = true; removed.accounts[0].enabled = false; f.setData(removed); await f.app.pollOps();
  assert.match(text(f.el("account-list")), /已移除/); assert.match(text(f.el("ops-history")), /retained-history/);
  assert.equal(f.el("save").disabled, true); await click(f, "account-restore"); assert.deepEqual(f.calls.at(-1).body, { action: "restore" });
  assert.match(f.confirms.join(" "), /保留.*历史/); assert.equal(f.calls.filter(c => c.body?.action === "resume").length, 0);
});

test("bound VM is immutable, labels are text-only bounded, errors allowlisted, logout clears private panels", async () => {
  const f = await setup(); const s = snapshot(); s.accounts[0].label = "<img src=x>" + "x".repeat(500);
  s.accounts[0].onboarding.activeVM = { id: "vm-one", name: "<svg onload=x>" + "y".repeat(500) }; s.accounts[0].onboarding.finished = true;
  f.setData(s); await f.app.pollOps();
  assert.equal(f.el("select").disabled, true); assert.equal(f.el("vm").disabled, true);
  assert.ok(f.el("account-heading").textContent.length < 220); assert.ok(f.el("active-vm").textContent.length <= 180);
  assert.match(operationError("VM_BINDING_IMMUTABLE"), /绑定.*不可/); assert.match(operationError("VM_ALREADY_MANAGED"), /其他账号/);
  f.el("cookie").value = "synthetic-private"; await click(f, "logout");
  for (const id of ["cookie", "account-label", "account-new-label", "password"]) assert.equal(f.el(id).value, "", id);
  for (const id of ["account-list", "ops-history", "ops-pending", "vm", "account-select"]) assert.equal(f.el(id).children.length, 0, id);
  assert.equal(f.el("account-heading").textContent, ""); assert.equal(f.el("multi-panel").hidden, true); assert.equal(f.timers.size, 0);
  const js = fs.readFileSync(require.resolve("../public/app.js"), "utf8"); assert.doesNotMatch(js, /innerHTML|localStorage|sessionStorage/);
});

test("multi polling continues during slow IO; pre-ack cached read cannot undo acknowledged pause", async () => {
  const wait = deferred(), cached = deferred(); let delayedRead = false;
  const f = await setup((url, options) => {
    if (url === `/api/accounts/${A}/check` && options) return wait.promise;
    if (url === "/api/accounts" && delayedRead) return cached.promise;
    if (url === "/api/ops/control") { const paused = snapshot(); paused.globalPaused = true; return response({ ok: true, ops: paused }); }
    return null;
  });
  const old = click(f, "check");
  assert.equal(f.timers.size, 1, "slow IO must not suspend cached GET polling");
  delayedRead = true; const poll = f.app.pollOps();
  await click(f, "global-pause");
  // A GET issued during the action must not replace its acknowledged snapshot.
  cached.resolve(response(snapshot())); await poll;
  assert.match(f.el("global-state").textContent, /全局已暂停/);
  wait.resolve(response({ ok: true, accounts: snapshot() })); await old;
  assert.match(f.el("global-state").textContent, /全局已暂停/);
});

test("Cookie renewal can explicitly reselect only the bound VM; never auto-selects another target", async () => {
  const f = await setup(), s = snapshot();
  s.accounts[0].onboarding.activeVM = { id: "vm-one", name: "已绑定" };
  s.accounts[0].onboarding.finished = false; f.setData(s); await f.app.pollOps();
  assert.equal(f.el("vm").disabled, false, "same-VM renewal needs explicit selection");
  assert.equal(f.el("vm").value, "");
  assert.deepEqual(f.el("vm").children.map(n => n.value), ["", "vm-one"]);
  f.el("vm").value = "vm-one"; f.el("vm").listeners.change(); await click(f, "select");
  assert.deepEqual(f.calls.at(-1).body, { vmId: "vm-one", revision: 1 });
});

test("multi responsive markup uses a masked Cookie input and wrap-safe account grids", () => {
  const html = fs.readFileSync(require.resolve("../public/index.html"), "utf8");
  const css = fs.readFileSync(require.resolve("../public/style.css"), "utf8");
  assert.match(html, /id="cookie"\s+type="password"/);
  assert.match(html, /解除全局暂停 · 不恢复任何账号/);
  assert.match(css, /\.account-list/); assert.match(css, /minmax\(0, 1fr\)/);
  assert.match(css, /overflow-wrap:\s*anywhere/); assert.doesNotMatch(html, /\son\w+=|style=/);
});

test("account-local blocked 0.7 snapshot stays visible and fail-closed; global pause remains available", async () => {
  const f = await setup(), s = snapshot(); s.accounts[0].ops.version = "0.7.0";
  s.accounts[0].ops.status.reason = "STATE_CORRUPT"; s.accounts[0].ops.status.upstream = "blocked";
  f.setData(s); await f.app.pollOps();
  assert.equal(f.el("ops-panel").hidden, false); assert.match(f.el("ops-reason").textContent, /状态数据异常/);
  assert.equal(f.el("save").disabled, true); assert.equal(f.el("check").disabled, true);
  assert.equal(f.el("ops-check").disabled, true); assert.equal(f.el("global-pause").disabled, false);
});

test("clear global latch only sends root resume, and account enable never resumes", async () => {
  const f = await setup((url, options, ctx) => url === "/api/ops/control" ? response({ ok: true, ops: ctx.data() }) : null);
  const s = snapshot(); s.globalPaused = true; s.accounts[0].enabled = false; f.setData(s); await f.app.pollOps();
  await click(f, "account-enable"); assert.equal(f.calls.at(-1).url, `/api/accounts/${A}/control`); assert.equal(f.calls.at(-1).body.action, "enable");
  await click(f, "global-resume");
  assert.equal(f.calls.at(-1).url, "/api/ops/control"); assert.equal(f.calls.at(-1).body.action, "resume");
  assert.match(f.confirms.at(-1), /不会恢复任何账号/);
  assert.equal(f.calls.filter(c => c.url.includes("/api/accounts/") && c.body?.action === "resume").length, 0);
});

test("old auth generation cannot unlock a new mutation or apply late body/401 after relogin", async () => {
  for (const code of [200, 401]) {
    const oldIO = deferred(), newIO = deferred(); let sequence = 0;
    const f = await setup((url, options) => url.endsWith("/check") && options ? (++sequence === 1 ? oldIO.promise : newIO.promise) : null);
    const old = click(f, "check"); f.app.loggedOut(); await f.app.refresh();
    const current = click(f, "check");
    oldIO.resolve(response({ ok: true, accounts: snapshot() }, code)); await old;
    assert.equal(f.el("save").disabled, true); assert.equal(f.el("workspace").hidden, false);
    newIO.resolve(response({ ok: true, accounts: snapshot() })); await current;
    assert.equal(f.el("save").disabled, false);
  }
});

test("late parsed body and stale poll 401 cannot overwrite newly selected account", async () => {
  for (const kind of ["body", "401"]) {
    const delayed = deferred(); let delay = false;
    const f = await setup(url => url === "/api/accounts" && delay ? kind === "body" ? { ok: true, status: 200, json: () => delayed.promise } : delayed.promise : null);
    delay = true; const read = f.app.pollOps(); await Promise.resolve(); await select(f, B);
    delayed.resolve(kind === "body" ? snapshot() : response({}, 401)); await read;
    assert.equal(f.el("account-select").value, B); assert.equal(f.el("workspace").hidden, false);
  }
});

test("empty account snapshot offers creation without exposing previous private details", async () => {
  const f = await setup(), s = snapshot(); s.accounts = []; f.setData(s); await f.app.pollOps();
  assert.equal(f.el("account-detail").hidden, true); assert.equal(f.el("account-heading").textContent, "");
  assert.equal(f.el("account-create").disabled, false); assert.equal(f.el("global-pause").disabled, false);
  f.el("account-new-label").value = "新账号"; await click(f, "account-create"); assert.equal(f.calls.at(-1).url, "/api/accounts");
});

test("JSON upload normalizes and late upload cannot populate another account", async () => {
  const f = await setup(), wait = deferred();
  f.el("upload").files = [{ size: 100, text: () => wait.promise }];
  const old = f.el("upload").listeners.change(); await select(f, B);
  wait.resolve(JSON.stringify([{ name: "hatch_sess", domain: ".muse.ai", value: "synthetic-private" }])); await old;
  assert.equal(f.el("cookie").value, ""); assert.equal(f.el("upload").value, "");
  f.el("upload").files = [{ size: 100, text: async () => JSON.stringify([{ name: "hatch_sess", domain: "muse.ai", value: "synthetic-private", path: "/" }]) }];
  await f.el("upload").listeners.change(); await click(f, "save");
  assert.deepEqual(JSON.parse(f.calls.at(-1).body.cookie), [{ name: "hatch_sess", domain: "muse.ai", value: "synthetic-private" }]);
  assert.doesNotMatch([...f.doc.nodes.values()].map(text).join(" "), /synthetic-private/);
});
