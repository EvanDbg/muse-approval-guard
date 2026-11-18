"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createApp, humanTime } = require("../public/app.js");

const A = "a".repeat(32), B = "b".repeat(32), C = "c".repeat(32);

function dom() {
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
    focus() {}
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

function makeAccount(id, name, overrides = {}) {
  return {
    id,
    label: name,
    enabled: true,
    removed: false,
    onboarding: {
      mode: "observe",
      paused: true,
      credentialConfigured: false,
      connection: "untested",
      revision: 1,
      candidates: [],
      selectedVM: null,
      activeVM: null,
      vmChecked: false,
      finished: false,
      ...(overrides.onboarding || {}),
    },
    ops: {
      version: "0.7.0",
      status: { mode: "observe", paused: true, busy: false, upstream: "ok", login: {}, ...(overrides.status || {}) },
      policy: { effective: "retry_always", scope: "global", intervalMs: 10000 },
      session: { enabled: true, intervalMs: 60000, touchFailures: 0 },
      capacity: { stateBytes: 4096, limitBytes: 8388608, submissions: 3, limitSubmissions: 10000, warning: false, archived: 0, archiveBytes: 0 },
      notifications: { enabled: true, configured: true, delivery: "ok", active: [] },
      pending: [],
      history: overrides.history || [
        { id: "req-approved-ok", status: "approved", decision: "allow_always", scopeConformity: "verified", totalAttempts: 1, totalCycles: 1 },
        { id: "req-approved-mismatch", status: "approved", decision: "allow_always", scopeConformity: "mismatch", totalAttempts: 2, totalCycles: 1 },
        { id: "req-uncertain-wait", status: "uncertain", decision: "allow_once", scopeConformity: "unknown", totalAttempts: 1, totalCycles: 1 },
      ],
    },
  };
}

const response = (value, status = 200) => ({ ok: status < 400, status, json: async () => value });

test("074 sidebar & mobile pills switch display view directly without worker mutations", async () => {
  const doc = dom(), calls = [];
  const data = { version: "0.7.0", multiAccount: true, globalPaused: false, storageBlocked: false, accounts: [makeAccount(A, "主号"), makeAccount(B, "副号")] };
  const app = createApp(doc, async (url, options) => {
    calls.push({ url, options });
    if (url === "/api/status") return response({ multiAccount: true, csrfToken: "csrf-074" });
    return response(data);
  }, { confirm: () => true });
  await app.refresh();

  assert.equal(doc.getElementById("account-select").value, A);
  assert.equal(doc.getElementById("mobile-account-pills").children.length, 2);
  doc.getElementById("mobile-account-pills").children[1].listeners.click();
  assert.equal(doc.getElementById("account-select").value, B);
  assert.match(doc.getElementById("account-heading").textContent, /副号/);
  assert.equal(calls.filter(c => c.options).length, 0, "pill click never triggers backend mutation");
});

test("074 2-step Setup Assistant: saveAndCheck + selectVerifyAndFinish completes onboarding in 2 clicks without auto-resuming", async () => {
  const doc = dom(), calls = [];
  const stateData = {
    version: "0.7.0",
    multiAccount: true,
    globalPaused: false,
    storageBlocked: false,
    accounts: [makeAccount(A, "接入测试号")],
  };
  const app = createApp(doc, async (url, options) => {
    const body = options ? JSON.parse(options.body) : null;
    calls.push({ url, body });
    if (url === "/api/status") return response({ multiAccount: true, csrfToken: "csrf-074" });
    const acc = stateData.accounts[0];
    if (url === `/api/accounts/${A}/session`) {
      acc.onboarding.credentialConfigured = true;
      acc.onboarding.connection = "untested";
    } else if (url === `/api/accounts/${A}/check`) {
      acc.onboarding.connection = "connected";
      acc.onboarding.candidates = [{ id: "vm-jp-1", name: "JP Node 1" }, { id: "vm-jp-2", name: "JP Node 2" }];
      if (acc.onboarding.selectedVM) acc.onboarding.vmChecked = true;
    } else if (url === `/api/accounts/${A}/select-vm`) {
      acc.onboarding.selectedVM = acc.onboarding.candidates.find(v => v.id === body.vmId);
    } else if (url === `/api/accounts/${A}/finish`) {
      acc.onboarding.finished = true;
      acc.onboarding.activeVM = acc.onboarding.selectedVM;
    }
    return response(options ? { ok: true, accounts: stateData } : stateData);
  }, { confirm: () => true });
  await app.refresh();

  // Click 1: Paste cookie and save+check
  doc.getElementById("cookie").value = "synthetic-hatch-sess";
  await doc.getElementById("save-and-check").listeners.click();
  assert.equal(doc.getElementById("cookie").value, "", "secret input wiped immediately");
  assert.equal(doc.getElementById("vm-cards").children.length, 2, "candidate VM cards rendered");

  // Click 2: Click VM card "选定并完成接入" -> runs select-vm + check + finish, then folds wizard into Bound Device Card
  const vm2Button = doc.getElementById("vm-cards").children[1].children[1];
  await vm2Button.listeners.click();

  assert.deepEqual(
    calls.filter(c => c.body !== null).map(c => c.url),
    [
      `/api/accounts/${A}/session`,
      `/api/accounts/${A}/check`,
      `/api/accounts/${A}/select-vm`,
      `/api/accounts/${A}/check`,
      `/api/accounts/${A}/finish`,
    ],
  );
  assert.equal(doc.getElementById("bound-device-card").hidden, false, "bound device card shown");
  assert.equal(doc.getElementById("wizard-collapsible").classList.contains("is-collapsed"), true, "wizard collapsed cleanly");
  assert.equal(calls.some(c => c.body?.action === "resume"), false, "never auto-resumes");
});

test("074 1-click pauseAndSwitchMode, pauseAndApplyPolicy, history filters, and humanTime formatting", async () => {
  assert.equal(humanTime(null), "暂无");
  assert.match(humanTime(Date.now() - 3000), /刚刚/);
  assert.match(humanTime(Date.now() + 25000), /秒后/);

  const doc = dom(), calls = [];
  const stateData = {
    version: "0.7.0",
    multiAccount: true,
    globalPaused: false,
    storageBlocked: false,
    accounts: [makeAccount(A, "运行号", { status: { paused: false, mode: "approve" }, onboarding: { finished: true, connection: "connected" } })],
  };
  const app = createApp(doc, async (url, options) => {
    const body = options ? JSON.parse(options.body) : null;
    calls.push({ url, body });
    if (url === "/api/status") return response({ multiAccount: true, csrfToken: "csrf-074" });
    if (url === "/api/accounts" && options) {
      stateData.accounts.push(makeAccount(C, body.label));
      return response({ ok: true, accountId: C, accounts: stateData });
    }
    const acc = stateData.accounts[0];
    if (url === `/api/accounts/${A}/control`) {
      if (body.action === "pause") { acc.ops.status.paused = true; acc.onboarding.paused = true; }
      if (body.action === "observe") { acc.ops.status.mode = "observe"; acc.onboarding.mode = "observe"; }
      if (body.action === "policy_once") { acc.ops.policy.effective = "allow_once"; }
      return response({ ok: true, accounts: stateData });
    }
    return response(stateData);
  }, { confirm: () => true });
  await app.refresh();

  // Single-state contextual buttons: running hides ops-resume and shows smart-mode-switch
  assert.equal(doc.getElementById("ops-resume").classList.contains("is-contextual-hidden"), true);
  assert.equal(doc.getElementById("smart-mode-switch").hidden, false);

  // 1-click pause + switch to observe while running
  await doc.getElementById("smart-mode-switch").listeners.click();
  assert.deepEqual(
    calls.filter(c => c.body !== null).map(c => c.body.action),
    ["pause", "observe"],
  );
  assert.equal(stateData.accounts[0].ops.status.paused, true);
  assert.equal(stateData.accounts[0].ops.status.mode, "observe");

  // History filter & search
  assert.equal(doc.getElementById("ops-history").children.length, 3);
  doc.getElementById("filter-mismatch").listeners.click();
  assert.equal(doc.getElementById("ops-history").children.length, 1);
  doc.getElementById("filter-all").listeners.click();
  doc.getElementById("history-search").value = "uncertain";
  doc.getElementById("history-search").listeners.input();
  assert.equal(doc.getElementById("ops-history").children.length, 1);

  // Theme toggle uses data-theme only
  doc.getElementById("theme-toggle").listeners.click();
  assert.equal(doc.documentElement.attributes["data-theme"], "dark");
});

test("075 restarted running or bound accounts never show false onboarding banner; only unbound or auth-broken accounts prompt", async () => {
  const doc = dom();
  const stateData = {
    version: "0.7.0",
    multiAccount: true,
    globalPaused: false,
    storageBlocked: false,
    accounts: [
      // Account A: restarted running account (activeVM present, draft.finished reset to false, transient UPSTREAM_UNAVAILABLE)
      makeAccount(A, "重启后运行号", {
        status: { paused: false, mode: "approve", upstream: "degraded", reason: "UPSTREAM_UNAVAILABLE" },
        onboarding: {
          mode: "approve",
          paused: false,
          credentialConfigured: true,
          connection: "untested",
          finished: false,
          activeVM: { id: "vm-prod-1", name: "Prod VM" },
        },
      }),
      // Account B: brand-new unbound account
      makeAccount(B, "全新待接入号"),
      // Account C: bound account whose session genuinely failed with HTTP_401
      makeAccount(C, "过期失效号", {
        status: { paused: true, mode: "observe", upstream: "blocked", reason: "HTTP_401" },
        onboarding: {
          mode: "observe",
          paused: true,
          credentialConfigured: true,
          connection: "untested",
          finished: false,
          activeVM: { id: "vm-prod-3", name: "Expired VM" },
        },
      }),
    ],
  };

  const app = createApp(doc, async url => {
    if (url === "/api/status") return response({ multiAccount: true, csrfToken: "csrf-075" });
    return response(stateData);
  }, { confirm: () => true });
  await app.refresh();

  // 1. Account A (restarted running with activeVM & finished=false): NO onboarding prompt!
  assert.equal(doc.getElementById("onboarding-guide-callout").hidden, true);
  assert.equal(doc.getElementById("tab-badge-onboarding").textContent, "已绑定");
  assert.equal(doc.getElementById("bound-device-card").hidden, false);
  assert.equal(doc.getElementById("wizard-collapsible").classList.contains("is-collapsed"), true);

  // 2. Switch to Account B (brand-new unbound): shows "尚未完成会话接入"
  doc.getElementById("account-list").children[1].listeners.click();
  assert.equal(doc.getElementById("onboarding-guide-callout").hidden, false);
  assert.match(doc.getElementById("onboarding-callout-title").textContent, /尚未完成会话接入/);
  assert.equal(doc.getElementById("tab-badge-onboarding").textContent, "待接入");
  assert.equal(doc.getElementById("bound-device-card").hidden, true);

  // 3. Switch to Account C (auth broken HTTP_401): shows "会话已失效，请更新 Cookie"
  doc.getElementById("account-list").children[2].listeners.click();
  assert.equal(doc.getElementById("onboarding-guide-callout").hidden, false);
  assert.match(doc.getElementById("onboarding-callout-title").textContent, /会话已失效/);
  assert.equal(doc.getElementById("tab-badge-onboarding").textContent, "需更新");
  assert.equal(doc.getElementById("bound-device-card").hidden, true);
  assert.equal(doc.getElementById("wizard-collapsible").classList.contains("is-collapsed"), false);
});
