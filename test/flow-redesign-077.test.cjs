"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../public/app.js");

const A = "a".repeat(32);
const B = "b".repeat(32);

function makeDom() {
  const nodes = new Map(), listeners = {};
  class Element {
    constructor() {
      this.value = "";
      this.textContent = "";
      this.children = [];
      this.listeners = {};
      this.files = [];
      this.hidden = false;
      this.disabled = false;
      this.attributes = {};
      this.classes = new Set();
      this.focused = 0;
      this.classList = {
        add: (...names) => names.forEach(n => this.classes.add(n)),
        remove: (...names) => names.forEach(n => this.classes.delete(n)),
        toggle: (name, on) => {
          if (on === undefined) on = !this.classes.has(name);
          if (on) this.classes.add(name); else this.classes.delete(name);
        },
        contains: name => this.classes.has(name),
      };
    }
    addEventListener(k, f) { this.listeners[k] = f; }
    replaceChildren(...c) { this.children = c; this.textContent = ""; this.value = ""; }
    append(...c) { this.children.push(...c); }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    removeAttribute(k) { delete this.attributes[k]; }
    focus() { this.focused++; }
  }
  const documentElement = new Element();
  return {
    nodes,
    listeners,
    documentElement,
    hidden: false,
    activeElement: null,
    createElement: () => new Element(),
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, new Element());
      return nodes.get(id);
    },
    addEventListener(k, f) { listeners[k] = f; },
  };
}

function makeAccount(id, label, overrides = {}) {
  return {
    id,
    label,
    enabled: overrides.enabled ?? true,
    removed: overrides.removed ?? false,
    onboarding: {
      mode: "observe",
      paused: true,
      credentialConfigured: false,
      connection: "untested",
      revision: 1,
      candidates: [],
      selectedVM: null,
      activeVM: null,
      lastCheck: null,
      vmChecked: false,
      finished: false,
      ...(overrides.onboarding || {}),
    },
    ops: {
      version: "0.7.0",
      status: {
        mode: "observe",
        paused: true,
        busy: false,
        upstream: "ok",
        reason: null,
        login: { terminal: null, otpUncertain: false },
        ...(overrides.status || {}),
      },
      policy: { effective: "retry_always", scope: "destination_domain", intervalMs: 10000 },
      session: { enabled: true, intervalMs: 60000, touchFailures: 0 },
      capacity: { stateBytes: 1024, limitBytes: 8388608, submissions: 0, limitSubmissions: 10000, warning: false, archived: 0, archiveBytes: 0 },
      notifications: { enabled: true, configured: true, delivery: "ok", pending: 0, active: [], history: [], pushEnabled: true, globalPushEnabled: true, accountPushEnabled: true },
      pending: [],
      history: [],
    },
  };
}

const okResp = (value, status = 200) => ({ ok: status < 400, status, json: async () => value });

test("a newer healthy bound session supersedes an old failed draft without hiding active failures", async () => {
  const doc = makeDom(), get = id => doc.getElementById(id);
  const a = makeAccount(A, "A", {onboarding:{paused:false,activeVM:{id:"vm-a"},connection:"error",lastCheck:100},status:{paused:false,upstream:"healthy",lastPoll:200}});
  const data = {version:"0.7.0",multiAccount:true,globalPaused:false,storageBlocked:false,accounts:[a]};
  const app = createApp(doc, async url => okResp(url === "/api/status" ? {multiAccount:true,csrfToken:"fixture"} : data));
  const tone = () => get("mobile-account-pills").children[0].children[0].attributes["data-tone"];
  await app.refresh();
  assert.equal(tone(),"ok");
  assert.doesNotMatch(get("account-state").textContent,/需处理/);
  assert.match(get("bound-device-sub").textContent,/上次续期/);
  assert.equal(get("onboarding-progress-badge").textContent,"已连接绑定");
  a.ops.status.paused=true;await app.refresh();assert.equal(tone(),"warn");
  a.ops.status.paused=false;
  for (const status of [{lastPoll:90},{upstream:"degraded"},{login:{terminal:"NO_MATCH"}},{login:{otpUncertain:true}}]) {
    const prev=a.ops.status; a.ops.status={...prev,...status};await app.refresh();assert.equal(tone(),"danger");a.ops.status=prev;
  }
  a.onboarding.activeVM=null;await app.refresh();assert.equal(tone(),"danger");
});
test("VM waiting is green on both lists and the hero, but login blocks still take priority", async () => {
  const doc = makeDom(), get = id => doc.getElementById(id);
  const a = makeAccount(A, "VM", {onboarding:{paused:false, activeVM:{id:"vm-a"}, connection:"error",lastCheck:100},
    status:{paused:false,upstream:"degraded",reason:"UPSTREAM_UNAVAILABLE",lastPoll:200}});
  a.ops.vmWake = {enabled:true, pending:true};
  const data = {version:"0.7.0",multiAccount:true,globalPaused:false,storageBlocked:false,accounts:[a]};
  const app = createApp(doc, async url => okResp(url === "/api/status" ? {multiAccount:true,csrfToken:"fixture"} : data));
  function checkDots(tone) {
    assert.equal(get("mobile-account-pills").children[0].children[0].attributes["data-tone"],tone);
    assert.equal(get("account-list").children[0].children[0].children[0].children[0].attributes["data-tone"],tone);
  }
  for (const enabled of [true,false]) {
    a.ops.vmWake.enabled=enabled;
    await app.refresh();checkDots("ok");
    assert.match(get("account-state").textContent,/VM 待唤醒/);
    assert.doesNotMatch(get("account-state").textContent,/需处理|上游健康/);
    assert.equal(get("hero-badges").children[2].textContent,"VM 待唤醒");
    assert.equal(get("ops-upstream").textContent,"VM 待唤醒");
    assert.match(get("ops-reason").textContent,/暂时无法读取审批列表/);
  }
  const base = a.ops.status;
  for (const block of [{login:{terminal:"NO_MATCH"}}, {login:{otpUncertain:true}}, {readbackDegraded:true},
    ...["HTTP_401","HTTP_403","NO_SESSION","RATE_LIMIT","STATE_WRITE_FAILED"].map(reason=>({upstream:"blocked",reason}))]) {
    a.ops.status={...base,...block};await app.refresh();checkDots("danger");
    assert.doesNotMatch(get("ops-upstream").textContent,/待唤醒/);
  }
  a.ops.status=base;a.ops.vmWake.pending=false;a.ops.vmWake.result="accepted";
  await app.refresh();checkDots("warn");assert.doesNotMatch(get("account-state").textContent,/待唤醒|需处理/);
  a.ops.status={...base,upstream:"healthy",reason:null};await app.refresh();checkDots("ok");
  assert.match(get("account-state").textContent,/上游健康/);
});

test("settings and overview VM wake buttons update the same per-account switch", async()=>{
  const doc=makeDom(), a=makeAccount(A,"A"), b=makeAccount(B,"B");
  a.ops.vmWake={enabled:true};b.ops.vmWake={enabled:true};
  const data={version:"0.7.0",multiAccount:true,globalPaused:false,storageBlocked:false,accounts:[a,b]}, calls=[];
  const app=createApp(doc,async(url,options)=>{
    if (url==="/api/status")return okResp({multiAccount:true,csrfToken:"fixture"});
    if(options){const body=JSON.parse(options.body);calls.push([url,body.action]);a.ops.vmWake.enabled=body.action==="vm_wake_on";return okResp({ok:true,accounts:data});}
    return okResp(data);
  });
  await app.refresh();const switches=["settings-vm-wake-toggle","vm-wake-toggle"].map(id=>doc.getElementById(id));
  for(const btn of switches){assert.equal(btn.attributes["aria-checked"],String(a.ops.vmWake.enabled));await btn.listeners.click();
    for(const other of switches)assert.equal(other.attributes["aria-checked"],String(a.ops.vmWake.enabled));}
  assert.deepEqual(calls,[[`/api/accounts/${A}/control`,"vm_wake_off"],[`/api/accounts/${A}/control`,"vm_wake_on"]]);
});


test("077 one-click Cookie renewal auto-orchestrates enable -> observe -> reset -> session -> check -> select -> check -> finish and offers in-place approve+resume", async () => {
  const doc = makeDom();
  const calls = [];
  const confirms = [];
  const data = {
    version: "0.7.0",
    multiAccount: true,
    globalPaused: false,
    notificationsPushEnabled: true,
    storageBlocked: false,
    accounts: [
      makeAccount(A, "过期且停用主号", {
        enabled: false,
        onboarding: {
          mode: "approve",
          paused: true,
          credentialConfigured: true,
          connection: "invalid",
          revision: 5,
          activeVM: { id: "vm-tokyo-1", name: "Tokyo Prod" },
          finished: false,
        },
        status: {
          mode: "approve",
          paused: true,
          upstream: "blocked",
          reason: "HTTP_401",
          login: { terminal: "LOGIN_BREAKER", otpUncertain: false },
        },
      }),
    ],
  };

  const app = createApp(doc, async (url, options) => {
    const body = options ? JSON.parse(options.body) : null;
    calls.push({ url, body });
    if (url === "/api/status") return okResp({ multiAccount: true, csrfToken: "csrf-077" });
    const acc = data.accounts[0];
    if (url === `/api/accounts/${A}/control`) {
      if (body.action === "enable") { acc.enabled = true; acc.ops.status.paused = true; acc.onboarding.paused = true; }
      if (body.action === "pause") { acc.ops.status.paused = true; acc.onboarding.paused = true; }
      if (body.action === "observe") { acc.ops.status.mode = "observe"; acc.onboarding.mode = "observe"; }
      if (body.action === "approve") { acc.ops.status.mode = "approve"; acc.onboarding.mode = "approve"; }
      if (body.action === "resume") { acc.ops.status.paused = false; acc.onboarding.paused = false; acc.ops.status.upstream = "healthy"; acc.ops.status.reason = null; }
      if (body.action === "reset-login-breaker") { acc.ops.status.login.terminal = null; acc.ops.status.login.otpUncertain = false; acc.ops.status.reason = "NOT_CHECKED"; }
      return okResp({ ok: true, accounts: data });
    }
    if (url === `/api/accounts/${A}/session`) {
      acc.onboarding.revision++;
      acc.onboarding.credentialConfigured = true;
      acc.onboarding.connection = "untested";
      acc.onboarding.candidates = [];
      acc.onboarding.selectedVM = null;
      acc.onboarding.vmChecked = false;
      acc.onboarding.finished = false;
      return okResp({ ok: true, accounts: data });
    }
    if (url === `/api/accounts/${A}/check`) {
      acc.onboarding.revision++;
      acc.onboarding.connection = "connected";
      acc.onboarding.candidates = [{ id: "vm-tokyo-1", name: "Tokyo Prod" }, { id: "vm-other", name: "Other VM" }];
      if (acc.onboarding.selectedVM) acc.onboarding.vmChecked = true;
      return okResp({ ok: true, accounts: data });
    }
    if (url === `/api/accounts/${A}/select-vm`) {
      assert.equal(body.vmId, "vm-tokyo-1");
      acc.onboarding.revision++;
      acc.onboarding.selectedVM = acc.onboarding.candidates.find(v => v.id === body.vmId);
      acc.onboarding.vmChecked = false;
      return okResp({ ok: true, accounts: data });
    }
    if (url === `/api/accounts/${A}/finish`) {
      acc.onboarding.revision++;
      acc.onboarding.finished = true;
      acc.onboarding.activeVM = acc.onboarding.selectedVM;
      acc.ops.status.reason = "SESSION_IMPORTED_NOT_CHECKED";
      return okResp({ ok: true, accounts: data });
    }
    return okResp(data);
  }, {
    confirm(msg) { confirms.push(msg); return true; },
  });

  await app.refresh();

  // Disabled account shows smart banner with in-place enable, AND Cookie input + one-click renew remain usable!
  assert.equal(doc.getElementById("onboarding-guide-callout").hidden, false);
  assert.equal(doc.getElementById("cookie").disabled, false);
  assert.equal(doc.getElementById("one-click-renew").hidden, false);
  assert.equal(doc.getElementById("one-click-renew").disabled, false);
  assert.equal(doc.getElementById("save-and-check").hidden, true);
  assert.equal(doc.getElementById("wizard-collapsible").classList.contains("is-renew-mode"), true);

  // Paste new hatch_sess and click ONE button: "一键更新 Cookie"
  doc.getElementById("cookie").value = "fresh-hatch-sess-value";
  const renewed = await doc.getElementById("one-click-renew").listeners.click();
  assert.equal(renewed, true);
  assert.equal(doc.getElementById("cookie").value, "", "secret input wiped immediately");
  assert.equal(confirms.length, 0, "no unnecessary prompts during safe renewal");

  const mutations = calls.filter(c => c.body !== null).map(c => c.body.action || c.url.split("/").pop());
  assert.deepEqual(mutations, [
    "enable",
    "observe",
    "reset-login-breaker",
    "session",
    "check",
    "select-vm",
    "check",
    "finish",
  ]);

  const checks = calls.filter(c => c.url.endsWith("/check"));
  assert.deepEqual(checks[0].body, {});
  assert.equal(checks[1].body.wakeRevision, calls.find(c=>c.url.endsWith("/select-vm")).body.revision + 1);
  // After renewal, account stays safely paused in observe mode and shows the in-place Launch Card!
  assert.equal(data.accounts[0].ops.status.paused, true);
  assert.equal(data.accounts[0].ops.status.mode, "observe");
  assert.equal(doc.getElementById("onboarding-launch-card").hidden, false);
  assert.match(doc.getElementById("launch-approve-resume").textContent, /恢复自动审批并运行/);

  // Click ONE button on the Launch Card: confirm once -> approve + resume -> returns to overview!
  const launched = await doc.getElementById("launch-approve-resume").listeners.click();
  assert.equal(launched, true);
  assert.equal(confirms.length, 1, "explicit single confirmation before enabling auto-approval");
  assert.equal(data.accounts[0].ops.status.mode, "approve");
  assert.equal(data.accounts[0].ops.status.paused, false);
  assert.equal(doc.getElementById("account-detail").attributes["data-active-tab"], "overview");
  assert.equal(doc.getElementById("onboarding-launch-card").hidden, true);
});

test("077 one-click Cookie renewal fails closed if bound VM is missing from new Cookie candidates", async () => {
  const doc = makeDom();
  const calls = [];
  const data = {
    version: "0.7.0",
    multiAccount: true,
    globalPaused: false,
    notificationsPushEnabled: true,
    storageBlocked: false,
    accounts: [
      makeAccount(A, "运行中账号", {
        onboarding: {
          mode: "approve",
          paused: false,
          credentialConfigured: true,
          connection: "untested",
          revision: 2,
          activeVM: { id: "vm-bound-only", name: "Bound VM" },
          finished: false,
        },
        status: { mode: "approve", paused: false, upstream: "healthy" },
      }),
    ],
  };

  const app = createApp(doc, async (url, options) => {
    const body = options ? JSON.parse(options.body) : null;
    calls.push({ url, body });
    if (url === "/api/status") return okResp({ multiAccount: true, csrfToken: "csrf-077" });
    const acc = data.accounts[0];
    if (url === `/api/accounts/${A}/control`) {
      if (body.action === "pause") { acc.ops.status.paused = true; acc.onboarding.paused = true; }
      if (body.action === "observe") { acc.ops.status.mode = "observe"; acc.onboarding.mode = "observe"; }
      return okResp({ ok: true, accounts: data });
    }
    if (url === `/api/accounts/${A}/session`) {
      acc.onboarding.credentialConfigured = true;
      return okResp({ ok: true, accounts: data });
    }
    if (url === `/api/accounts/${A}/check`) {
      acc.onboarding.connection = "connected";
      // Wrong Muse account: returns a different VM!
      acc.onboarding.candidates = [{ id: "vm-different-account", name: "Wrong VM" }];
      return okResp({ ok: true, accounts: data });
    }
    return okResp(data);
  }, { confirm: () => true });

  await app.refresh();

  // Overview shortcut button opens onboarding tab and focuses #cookie
  doc.getElementById("overview-renew-cookie").listeners.click();
  assert.equal(doc.getElementById("account-detail").attributes["data-active-tab"], "onboarding");
  assert.ok(doc.getElementById("cookie").focused >= 1);

  doc.getElementById("cookie").value = "wrong-account-cookie";
  const ok = await doc.getElementById("one-click-renew").listeners.click();
  assert.equal(ok, false);
  // Must NEVER call select-vm or finish for a different VM
  assert.equal(calls.some(c => c.url.endsWith("/select-vm") || c.url.endsWith("/finish")), false);
  assert.equal(doc.getElementById("auto-flow-progress").hidden, false);
  assert.match(doc.getElementById("auto-flow-hint").textContent, /未返回原绑定的工作 VM/);
});

test("077 creating a new account auto-selects it into 3-step onboarding and completes with in-place observe/approve launch", async () => {
  const doc = makeDom();
  const calls = [];
  const data = {
    version: "0.7.0",
    multiAccount: true,
    globalPaused: false,
    notificationsPushEnabled: true,
    storageBlocked: false,
    accounts: [makeAccount(A, "已有号", { onboarding: { activeVM: { id: "vm-1", name: "Existing" }, finished: true } })],
  };

  const app = createApp(doc, async (url, options) => {
    const body = options ? JSON.parse(options.body) : null;
    calls.push({ url, body });
    if (url === "/api/status") return okResp({ multiAccount: true, csrfToken: "csrf-077" });
    if (url === "/api/accounts" && options) {
      data.accounts.push(makeAccount(B, body.label));
      return okResp({ ok: true, accountId: B, accounts: data });
    }
    const acc = data.accounts.find(x => x.id === B);
    if (url === `/api/accounts/${B}/session`) {
      acc.onboarding.credentialConfigured = true;
      return okResp({ ok: true, accounts: data });
    }
    if (url === `/api/accounts/${B}/check`) {
      acc.onboarding.connection = "connected";
      acc.onboarding.candidates = [{ id: "vm-new-1", name: "New Node" }];
      if (acc.onboarding.selectedVM) acc.onboarding.vmChecked = true;
      return okResp({ ok: true, accounts: data });
    }
    if (url === `/api/accounts/${B}/select-vm`) {
      acc.onboarding.selectedVM = acc.onboarding.candidates[0];
      return okResp({ ok: true, accounts: data });
    }
    if (url === `/api/accounts/${B}/finish`) {
      acc.onboarding.finished = true;
      acc.onboarding.activeVM = acc.onboarding.selectedVM;
      return okResp({ ok: true, accounts: data });
    }
    if (url === `/api/accounts/${B}/control` && body.action === "resume") {
      acc.ops.status.paused = false;
      acc.onboarding.paused = false;
      return okResp({ ok: true, accounts: data });
    }
    return okResp(data);
  }, { confirm: () => true });

  await app.refresh();

  // Create new account -> automatically switches to account B and opens onboarding Step 1!
  doc.getElementById("account-new-label").value = "全新号";
  await doc.getElementById("account-create").listeners.click();
  assert.equal(doc.getElementById("account-select").value, B);
  assert.equal(doc.getElementById("account-detail").attributes["data-active-tab"], "onboarding");
  assert.equal(doc.getElementById("flow-stepper").hidden, false);
  assert.equal(doc.getElementById("save-and-check").hidden, false);
  assert.equal(doc.getElementById("one-click-renew").hidden, true);

  // Step 1: save + check
  doc.getElementById("cookie").value = "new-account-sess";
  await doc.getElementById("save-and-check").listeners.click();
  assert.equal(doc.getElementById("vm-cards").children.length, 1);

  // Step 2: click VM card -> select-vm + check + finish -> shows Step 3 Launch Card
  await doc.getElementById("vm-cards").children[0].children[1].listeners.click();
  assert.equal(doc.getElementById("onboarding-launch-card").hidden, false);

  // Step 3: click "仅以观察模式运行" -> resumes in observe mode and navigates to overview
  await doc.getElementById("launch-observe-resume").listeners.click();
  assert.equal(data.accounts[1].ops.status.mode, "observe");
  assert.equal(data.accounts[1].ops.status.paused, false);
  assert.equal(doc.getElementById("account-detail").attributes["data-active-tab"], "overview");
});

test("077 otpUncertain requires explicit confirmation before resetting login breaker during renewal", async () => {
  const doc = makeDom();
  const calls = [];
  const confirms = [];
  const data = {
    version: "0.7.0",
    multiAccount: true,
    globalPaused: false,
    notificationsPushEnabled: true,
    storageBlocked: false,
    accounts: [
      makeAccount(A, "验证码待核对号", {
        onboarding: {
          mode: "observe",
          paused: true,
          credentialConfigured: true,
          connection: "invalid",
          activeVM: { id: "vm-1", name: "VM 1" },
        },
        status: {
          mode: "observe",
          paused: true,
          upstream: "blocked",
          reason: "LOGIN_OTP_UNCERTAIN",
          login: { terminal: null, otpUncertain: true },
        },
      }),
    ],
  };

  const app = createApp(doc, async (url, options) => {
    calls.push({ url, body: options ? JSON.parse(options.body) : null });
    if (url === "/api/status") return okResp({ multiAccount: true, csrfToken: "csrf-077" });
    return okResp(data);
  }, {
    confirm(msg) { confirms.push(msg); return false; }, // Operator declines OTP reset
  });

  await app.refresh();
  doc.getElementById("cookie").value = "some-sess";
  const ok = await doc.getElementById("one-click-renew").listeners.click();
  assert.equal(ok, false);
  assert.equal(confirms.length, 1);
  assert.match(confirms[0], /验证码/);
  assert.equal(calls.filter(c => c.body !== null).length, 0, "declining OTP confirmation aborts cleanly before any write");
});
