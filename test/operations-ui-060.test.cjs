"use strict";
// Offline definitions only. Run together with the parent's integration suite.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createApp, formatTime, operationError } = require("../public/app.js");
function dom() {
  const nodes = new Map(), listeners = {};
  class Element {
    constructor() { this.value = ""; this.textContent = ""; this.hidden = false; this.disabled = false; this.files = []; this.children = []; this.listeners = {}; }
    addEventListener(name, fn) { this.listeners[name] = fn; }
    replaceChildren(...children) { this.children = children; this.textContent = ""; this.value = ""; }
    append(...children) { this.children.push(...children); }
  }
  return { hidden: false, activeElement: null, nodes, listeners,
    getElementById(id) { if (!nodes.has(id)) nodes.set(id, new Element()); return nodes.get(id); },
    createElement() { return new Element(); },
    addEventListener(name, fn) { listeners[name] = fn; },
  };
}
const status = () => ({ csrfToken: "offline-csrf", mode: "observe", paused: true,
  credentialConfigured: true, connection: "connected", revision: 1,
  candidates: [{ id: "a" }, { id: "b" }], selectedVM: null });
const snapshot = () => ({ version: "0.6.0", status: { mode: "observe", paused: true, busy: false,
  upstream: "ok", reason: null, lastPoll: null, retryWaiting: 1, nextRetryAt: null,
  uncertain: 1, approvedScopeMismatch: 1, readbackDegraded: false, login: { terminal: null, otpUncertain: false } },
  policy: { effective: "retry_always", description: "fixture", scope: "global", intervalMs: 10000 },
  session: { enabled: true, intervalMs: 60000, lastTokenMint: null, lastCookieRotation: null,
    lastTouch: null, nextTouchAt: null, lastTouchError: null, touchFailures: 0 },
  capacity: { stateBytes: 2048, limitBytes: 8388608, submissions: 1, limitSubmissions: 10000, warning: false, archived: 0, archiveBytes: 0 },
  notifications: { enabled: true, configured: true, delivery: "idle", pending: 0, lastSentAt: null,
    lastError: null, active: [], lastReceipt: null },
  pending: [{ id: "pending-id", status: "uncertain", decision: "allow_always", reason: "retry_waiting", retryWaiting: true, nextRetryAt: null, lastRetryReason: "still_pending", at: null, totalAttempts: 14 }],
  history: [{ id: "history-id", status: "approved", decision: "allow_always", scopeConformity: "mismatch", at: null, totalAttempts: 14, totalCycles: 5, archived: false }] });
const response = (value, code = 200) => ({ ok: code < 400, status: code, json: async () => value });
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
function setup(fetcher, confirmation = true) {
  const doc = dom(), timers = new Map(), confirms = [];
  let id = 0;
  const app = createApp(doc, fetcher, { setTimeout(fn, ms) { timers.set(++id, { fn, ms }); return id; },
    clearTimeout(key) { timers.delete(key); }, confirm(text) { confirms.push(text); return confirmation; } });
  return { doc, app, timers, confirms, el: id => doc.getElementById(id) };
}
function text(node) { return [node.textContent, ...node.children.map(text)].join(" "); }

test("ops polls are authenticated, visible, read-only, non-overlapping and preserve owner inputs", async () => {
  const calls = [], wait = deferred();
  const f = setup(async (url, options) => { calls.push([url, options]); return wait.promise; });
  await f.app.pollOps(); assert.equal(calls.length, 0);
  f.app.render(status());
  f.el("cookie").value = "synthetic-typed"; f.el("upload").value = "synthetic.json"; f.el("vm").value = "b";
  f.el("ops-policy").value = "policy_once"; f.el("ops-policy").listeners.change();
  f.doc.activeElement = f.el("ops-policy");
  const pending = f.app.pollOps(); await f.app.pollOps();
  assert.equal(calls.length, 1); assert.equal(calls[0][0], "/api/ops"); assert.equal(calls[0][1], undefined);
  wait.resolve(response(snapshot())); await pending;
  assert.equal(f.el("cookie").value, "synthetic-typed"); assert.equal(f.el("upload").value, "synthetic.json");
  assert.equal(f.el("vm").value, "b"); assert.equal(f.el("ops-policy").value, "policy_once");
  assert.ok([...f.timers.values()].every(t => t.ms === 10000));
  f.doc.hidden = true; f.doc.listeners.visibilitychange(); await f.app.pollOps();
  assert.equal(calls.length, 1); assert.equal(f.timers.size, 0);
});

test("401 clears ops DOM, credentials and polling; late ops cannot restore a logged-out workspace", async () => {
  const wait = deferred(); let delay = false;
  const f = setup(async () => delay ? wait.promise : response({ error: "UNAUTHORIZED" }, 401));
  f.app.render(status()); f.app.renderOps(snapshot()); f.el("cookie").value = "synthetic";
  await f.app.pollOps();
  assert.equal(f.app.state(), null); assert.equal(f.el("workspace").hidden, true);
  assert.equal(f.el("ops-history").children.length, 0); assert.equal(f.el("ops-run").textContent, "");
  assert.equal(f.el("cookie").value, ""); assert.equal(f.timers.size, 0);
  delay = true; f.app.render(status()); const stale = f.app.pollOps(); f.app.loggedOut();
  wait.resolve(response(snapshot())); await stale;
  assert.equal(f.app.state(), null); assert.equal(f.el("ops-panel").hidden, true);
});

test("old login/status replies and old action replies cannot restore a newer logged-out generation", async () => {
  for (const kind of ["login", "status", "control"]) {
    const wait = deferred(), f = setup(async () => wait.promise);
    f.app.render(status()); f.app.renderOps(snapshot());
    const pending = kind === "login" ? f.app.action("/api/login", { password: "synthetic" }) :
      kind === "status" ? f.app.refresh() : f.app.control("pause");
    f.app.loggedOut();
    wait.resolve(response(kind === "control" ? { ok: true, ops: snapshot() } : status()));
    await pending;
    assert.equal(f.app.state(), null, kind); assert.equal(f.el("workspace").hidden, true, kind);
  }
});

test("login obtains CSRF from original status route; logout invalidates cached ops", async () => {
  const calls = [], f = setup(async (url, options) => {
    calls.push([url, options]);
    return response(url === "/api/status" ? status() : url === "/api/ops" ? snapshot() : { ok: true });
  });
  await f.app.action("/api/login", { password: "synthetic" });
  assert.ok(calls.some(c => c[0] === "/api/status")); assert.equal(f.app.state().csrfToken, "offline-csrf");
  await f.app.action("/api/logout", {});
  assert.equal(f.app.state(), null); assert.equal(f.el("ops-history").children.length, 0); assert.equal(f.timers.size, 0);
});

test("dangerous and authorization-changing controls require confirmation and never auto-resume", async () => {
  for (const name of ["resume", "approve", "policy_once", "policy_retry", "reset-login-breaker", "archive", "test-notification"]) {
    const calls = [], f = setup(async (url, options) => { calls.push([url, options]); return response({ ok: true, ops: snapshot() }); }, false);
    f.app.render(status()); f.app.renderOps(snapshot()); await f.app.control(name);
    assert.equal(f.confirms.length, 1, name); assert.equal(calls.length, 0, name);
  }
  const calls = [], f = setup(async (url, options) => { calls.push([url, options]); return response({ ok: true, ops: snapshot() }); });
  f.app.render(status()); f.app.renderOps(snapshot()); await f.app.control("policy_once");
  assert.equal(calls.length, 1); assert.equal(calls[0][0], "/api/ops/control");
  assert.deepEqual(JSON.parse(calls[0][1].body), { action: "policy_once" });
  assert.equal(calls[0][1].headers["X-CSRF-Token"], "offline-csrf");
  assert.match(f.confirms[0], /不撤销.*永久/); assert.equal(f.app.state().paused, true);
});

test("pause remains available while worker busy, mode/policy/reset/archive require paused idle", async () => {
  const calls = [], f = setup(async (url, options) => { calls.push(JSON.parse(options.body).action); return response({ ok: true, ops: snapshot() }); });
  f.app.render(status()); const s = snapshot(); s.status.paused = false; s.status.busy = true; f.app.renderOps(s);
  assert.equal(f.el("ops-pause").disabled, false); assert.equal(f.el("ops-observe").disabled, true);
  for (const name of ["approve", "policy_retry", "archive", "reset-login-breaker"]) await f.app.control(name);
  assert.equal(calls.length, 0); await f.app.control("pause"); assert.deepEqual(calls, ["pause"]);
});

test("errors are allowlisted, null times never imply success, mismatch is still approved", () => {
  assert.equal(formatTime(null), "暂无"); assert.match(formatTime(0), /1970/); assert.match(formatTime(0), /上海/);
  assert.equal(operationError("<img src=x>secret-recipient"), "操作未完成。请检查当前状态后重试。");
  assert.equal(operationError("toString"), "操作未完成。请检查当前状态后重试。");
  const f = setup(async () => response(snapshot())); f.app.render(status()); const s = snapshot();
  s.pending[0].id = "<img src=x onerror=evil>";
  s.session.lastTouchError = "RAW_COOKIE_SECRET"; s.notifications.lastError = "RAW_TOKEN_SECRET";
  s.notifications.lastReceipt = { messageId: "SECRET_MESSAGE", chatId: "SECRET_CHAT" };
  f.app.renderOps(s);
  assert.match(text(f.el("ops-history")), /已批准/); assert.match(text(f.el("ops-history")), /范围不一致/);
  assert.match(text(f.el("ops-pending")), /14/); assert.match(text(f.el("ops-pending")), /<img/);
  assert.match(f.el("ops-cookie-rotation").textContent, /暂无/);
  const content = [...f.doc.nodes.values()].map(text).join(" ");
  assert.doesNotMatch(content, /RAW_COOKIE_SECRET|RAW_TOKEN_SECRET|SECRET_CHAT|SECRET_MESSAGE/);
});

test("stale ops before a newer pause must not override new mode or cookie inputs", async () => {
  const wait = deferred(), f = setup(async (url) => url === "/api/ops" ? wait.promise : response({ ok: true, ops: snapshot() }));
  f.app.render(status()); f.app.renderOps(snapshot()); f.el("cookie").value = "keep";
  const pending = f.app.pollOps(); await f.app.control("pause");
  const stale = snapshot(); stale.status.mode = "approve"; stale.status.paused = false;
  wait.resolve(response(stale)); await pending;
  assert.equal(f.app.state().mode, "observe"); assert.equal(f.app.state().paused, true); assert.equal(f.el("cookie").value, "keep");
});

test("failed controls sanitize server errors and never retry or send a follow-up write", async () => {
  const calls = [], f = setup(async (url, options) => {
    calls.push([url, options]); return response({ error: "RAW_TOKEN_AND_RECIPIENT" }, 500);
  });
  f.app.render(status()); f.app.renderOps(snapshot()); await f.app.control("test-notification");
  assert.equal(calls.length, 1); assert.deepEqual(JSON.parse(calls[0][1].body), { action: "test-notification" });
  assert.match(f.confirms[0], /真实 Telegram/);
  assert.equal(f.el("message").textContent, "操作未完成。请检查当前状态后重试。");
  assert.doesNotMatch(f.el("message").textContent, /RAW_TOKEN/);
});

test("focused VM candidates and dirty policy choices survive status and ops reads", () => {
  const f = setup(async () => response(snapshot())); f.app.render(status());
  f.el("vm").value = "b"; f.doc.activeElement = f.el("vm");
  const changed = { ...status(), candidates: [{ id: "b" }, { id: "c" }] };
  f.app.render(changed);
  assert.equal(f.el("vm").value, "b"); assert.equal(f.el("vm").children[1].value, "a");
  f.doc.activeElement = null; f.el("vm").listeners.blur();
  assert.equal(f.el("vm").value, "b"); assert.equal(f.el("vm").children[1].value, "b");
  f.el("ops-policy").value = "policy_once"; f.el("ops-policy").listeners.change(); f.app.renderOps(snapshot());
  assert.equal(f.el("ops-policy").value, "policy_once");
  assert.match(f.el("ops-policy-effective").textContent, /always → once → offered/);
});

test("cookie workflow retains save/check/select/check/finish routes and paused observation", async () => {
  const calls = [], current = status(); current.candidates = []; current.connection = "untested";
  const f = setup(async (url, options) => {
    calls.push([url, options]);
    if (url === "/api/check") { current.connection = "connected"; current.candidates = [{ id: "a" }]; if (current.selectedVM) current.vmChecked = true; }
    if (url === "/api/select-vm") current.selectedVM = { id: "a" };
    if (url === "/api/finish") current.finished = true;
    return response({ ...current });
  });
  f.app.render(current);
  for (const [route, input] of [["/api/session", { cookie: "synthetic" }], ["/api/check", {}], ["/api/select-vm", { vmId: "a", revision: 1 }], ["/api/check", {}], ["/api/finish", {}]]) await f.app.action(route, input);
  assert.deepEqual(calls.map(c => c[0]), ["/api/session", "/api/check", "/api/select-vm", "/api/check", "/api/finish"]);
  assert.equal(f.app.state().finished, true); assert.equal(f.app.state().mode, "observe"); assert.equal(f.app.state().paused, true);
});

for (const kind of ["test-notification", "check", "onboarding-check", "mutation", "status"]) test(`round2 pause preempts delayed ${kind}, keeps mutations serial and ignores late snapshots`, async () => {
  const wait=deferred(), pause=deferred(), calls=[];
  const stale=snapshot(); stale.status.paused=false; stale.status.mode="approve";
  const f=setup(async(url, options)=>{
    const name=options ? JSON.parse(options.body).action || url : url; calls.push(name);
    return name==="pause" ? pause.promise : wait.promise;
  });
  f.app.render(status()); f.app.renderOps(stale);
  const pending=kind==="status" ? f.app.refresh() : kind==="onboarding-check" ? f.app.action("/api/check",{}) : kind==="mutation" ? f.app.action("/api/select-vm",{vmId:"a",revision:1}) : f.app.control(kind);
  assert.equal(f.el("ops-pause").disabled,false,"emergency pause remains clickable while client busy");
  const pausing=f.el("ops-pause").listeners.click(); await f.app.control("pause");
  assert.equal(calls.filter(x=>x==="pause").length,1,"pause request is actually sent, single flight");
  assert.equal(f.el("ops-pause").disabled,true);
  pause.resolve(response({ok:true,ops:snapshot()})); await pausing;
  assert.equal(f.app.state().paused,true,"pause snapshot is immediately visible before old request completes");
  if(kind!=="status") {
    assert.equal(f.el("ops-resume").disabled,true,"in-flight mutation still blocks other mutations");
    await f.app.control("resume"); assert.ok(!calls.includes("resume"));
  }
  const oldStatus={...status(),paused:false,mode:"approve"};
  wait.resolve(response(["status","onboarding-check","mutation"].includes(kind)?oldStatus:{ok:true,ops:stale})); await pending;
  assert.equal(f.app.state().paused,true); assert.equal(f.app.state().mode,"observe");
  assert.equal(f.el("ops-resume").disabled,false);
});

test("round2 stale action finally cannot unlock still-pending pause",async()=>{
  const old=deferred(),pause=deferred(),calls=[];
  const f=setup(async(url,options)=>{const name=JSON.parse(options.body).action;calls.push(name);return name==="pause"?pause.promise:old.promise;});
  f.app.render(status());f.app.renderOps(snapshot());
  const first=f.app.control("test-notification"), second=f.app.control("pause");
  assert.deepEqual(calls,["test-notification","pause"]);
  old.resolve(response({ok:true,ops:snapshot()}));await first;
  assert.equal(f.el("ops-resume").disabled,true);assert.equal(f.el("ops-pause").disabled,true);
  await f.app.control("resume");assert.equal(calls.length,2);
  pause.resolve(response({ok:true,ops:snapshot()}));await second;
  assert.equal(f.el("ops-resume").disabled,false);
});

for(const unauthorized of ["pause","old"]) test(`round2 ${unauthorized} 401 during preemption clears auth and late responses cannot restore it`,async()=>{
  const old=deferred(),pause=deferred(),calls=[];
  const f=setup(async(url,options)=>{const name=JSON.parse(options.body).action;calls.push(name);if(!f.app.state())return response({},401);return name==="pause"?pause.promise:old.promise;});
  await f.app.control("pause"); assert.equal(calls.length,0,"unauthenticated pause forbidden");
  await f.app.action("/api/ops/control",{action:"pause"});assert.equal(calls.length,0,"direct action cannot bypass auth");
  f.app.render(status());f.app.renderOps(snapshot());f.el("cookie").value="synthetic";
  const first=f.app.control("test-notification"), second=f.app.control("pause");
  assert.deepEqual(calls,["test-notification","pause"]);
  if(unauthorized==="pause") {pause.resolve(response({},401));await second;old.resolve(response({ok:true,ops:snapshot()}));await first;}
  else {old.resolve(response({},401));await first;pause.resolve(response({ok:true,ops:snapshot()}));await second;}
  assert.equal(f.app.state(),null);assert.equal(f.el("cookie").value,"");assert.equal(f.el("ops-pause").disabled,true);assert.equal(f.timers.size,0);
});

for(const lateCode of [200,401]) test(`round2 logout generation isolates old ${lateCode} response and finally from a new action`,async()=>{
  const old=deferred(),current=deferred();let calls=0;
  const f=setup(async()=>++calls===1?old.promise:current.promise);
  f.app.render(status());f.app.renderOps(snapshot());
  const first=f.app.control("test-notification");f.app.loggedOut();
  f.app.render(status());f.app.renderOps(snapshot());
  const second=f.app.control("check");
  old.resolve(response({ok:true,ops:snapshot()},lateCode));await first;
  assert.ok(f.app.state());assert.equal(f.el("ops-resume").disabled,true);
  await f.app.control("resume");assert.equal(calls,2);
  current.resolve(response({ok:true,ops:snapshot()}));await second;
  assert.equal(f.el("ops-resume").disabled,false);
});

for (const kind of ["test-notification", "check"]) test(`round2 UI ${kind} preemption reaches real service and persists pause before slow IO ends`,async t=>{
  const {directory,config,timers,atomicJSON,until}=require("./fixtures/core-060.cjs");
  const {startService}=require("../src/service.cjs");
  const dir=directory(t), wait=deferred(), entered=deferred(); let slow=false, completed=false, requestSignal;
  atomicJSON(path.join(dir,"notifications.json"),{version:1,enabled:true,botToken:"123456789:synthetic_round2_token",chatId:"123456789"});
  const instance=await startService({dataDir:dir,secretsDir:dir,config:config(),timers:timers(),
    clientFactory:async()=>({list:async()=>{if(slow&&kind==="check"){entered.resolve();await wait.promise;completed=true;}return {pending:[]};},close(){}}),
    notificationOptions:{fetchImpl:async(url,init)=>{requestSignal=init.signal;entered.resolve();await wait.promise;completed=true;return new Response(JSON.stringify({ok:true,result:{message_id:1,chat:{id:123456789}}}));}}});
  t.after(async()=>{wait.resolve();await instance.stop();});
  await until(()=>!instance.status().busy);
  const calls=[], f=setup(async(url,options)=>{const name=JSON.parse(options.body).action;calls.push(name);await instance.control(name);return response({ok:true,ops:instance.ops()});});
  f.app.render(status());f.app.renderOps(instance.ops());slow=true;
  const pending=f.app.control(kind);await entered.promise;
  assert.equal(f.el("ops-pause").disabled,false);
  await f.el("ops-pause").listeners.click();
  assert.deepEqual(calls,[kind,"pause"]);assert.equal(completed,false);
  assert.equal(f.app.state().paused,true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,"state.json"),"utf8")).paused,true);
  if(requestSignal)assert.equal(requestSignal.aborted,false,"pause does not cancel already submitted notification");
  wait.resolve();await pending;assert.equal(completed,true);assert.equal(f.app.state().paused,true);
});

test("self-only markup, bounded lists and explicit policy semantics", () => {
  const root = path.join(__dirname, "../public"), html = fs.readFileSync(path.join(root, "index.html"), "utf8"), source = fs.readFileSync(path.join(root, "app.js"), "utf8");
  assert.doesNotMatch(html, /<script(?![^>]*src=)[^>]*>|\son\w+=|style=|https?:\/\//);
  assert.doesNotMatch(source, /innerHTML|insertAdjacentHTML|localStorage|sessionStorage|document\.cookie/);
  for (const phrase of ["always → once → offered", "8 条", "10 秒", "不撤销", "最近缓存", "Asia/Shanghai"]) assert.ok(html.includes(phrase), phrase);
  const f = setup(async () => response(snapshot())); f.app.render(status()); const s = snapshot();
  s.history = Array.from({ length: 105 }, (_, i) => ({ ...s.history[0], id: `offline-${i}` })); f.app.renderOps(s);
  assert.equal(f.el("ops-history").children.length, 100); assert.match(f.el("ops-history-count").textContent, /100/);
});
