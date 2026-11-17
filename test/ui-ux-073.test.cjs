"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../public/app.js");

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

test("073 account cards switch display view directly without worker mutations", async () => {
  const doc = dom(), calls = [];
  const data = { version: "0.7.0", multiAccount: true, globalPaused: false, storageBlocked: false, accounts: [makeAccount(A, "主号"), makeAccount(B, "副号")] };
  const app = createApp(doc, async (url, options) => {
    calls.push({ url, options });
    if (url === "/api/status") return response({ multiAccount: true, csrfToken: "csrf-073" });
    return response(data);
  }, { confirm: () => true });
  await app.refresh();

  assert.equal(doc.getElementById("account-select").value, A);
  const secondCard = doc.getElementById("account-list").children[1];
  secondCard.listeners.click();
  assert.equal(doc.getElementById("account-select").value, B);
  assert.match(doc.getElementById("account-heading").textContent, /副号/);
  assert.equal(calls.filter(c => c.options).length, 0, "card click never triggers backend mutation");
});

test("073 one-click saveAndCheck and VM card selectAndVerifyVM streamline onboarding while staying fail-closed", async () => {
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
    if (url === "/api/status") return response({ multiAccount: true, csrfToken: "csrf-073" });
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
    }
    return response(options ? { ok: true, accounts: stateData } : stateData);
  }, { confirm: () => true });
  await app.refresh();

  doc.getElementById("cookie").value = "synthetic-hatch-sess";
  await doc.getElementById("save-and-check").listeners.click();

  assert.equal(doc.getElementById("cookie").value, "", "secret input wiped immediately");
  assert.deepEqual(
    calls.filter(c => c.body !== null).map(c => c.url),
    [`/api/accounts/${A}/session`, `/api/accounts/${A}/check`],
  );
  assert.equal(doc.getElementById("vm-cards").children.length, 2, "candidate VM cards rendered");

  // Click the second VM card's "选定并验证此 VM" button
  const vm2Button = doc.getElementById("vm-cards").children[1].children[1];
  await vm2Button.listeners.click();

  assert.deepEqual(
    calls.filter(c => c.body !== null).slice(2).map(c => c.url),
    [`/api/accounts/${A}/select-vm`, `/api/accounts/${A}/check`],
  );
  assert.equal(doc.getElementById("finish").disabled, false, "finish unlocked after 1-click VM verify");
  assert.equal(calls.some(c => c.url.endsWith("/finish") || c.body?.action === "resume"), false, "never auto-finishes or auto-resumes");
});

test("073 create account quick-jump action, history filter/search, policy quick-pause and memory-only theme toggle", async () => {
  const doc = dom(), calls = [];
  const stateData = {
    version: "0.7.0",
    multiAccount: true,
    globalPaused: false,
    storageBlocked: false,
    accounts: [makeAccount(A, "运行号", { status: { paused: false, mode: "approve" }, onboarding: { finished: true } })],
  };
  const app = createApp(doc, async (url, options) => {
    const body = options ? JSON.parse(options.body) : null;
    calls.push({ url, body });
    if (url === "/api/status") return response({ multiAccount: true, csrfToken: "csrf-073" });
    if (url === "/api/accounts" && options) {
      stateData.accounts.push(makeAccount(C, body.label));
      return response({ ok: true, accountId: C, accounts: stateData });
    }
    if (url === `/api/accounts/${A}/control` && body?.action === "pause") {
      stateData.accounts[0].ops.status.paused = true;
      stateData.accounts[0].onboarding.paused = true;
      return response({ ok: true, accounts: stateData });
    }
    return response(stateData);
  }, { confirm: () => true });
  await app.refresh();

  // History filtering & search
  assert.equal(doc.getElementById("ops-history").children.length, 3);
  doc.getElementById("filter-mismatch").listeners.click();
  assert.equal(doc.getElementById("ops-history").children.length, 1);
  doc.getElementById("filter-all").listeners.click();
  doc.getElementById("history-search").value = "uncertain";
  doc.getElementById("history-search").listeners.input();
  assert.equal(doc.getElementById("ops-history").children.length, 1);

  // Policy quick-pause helper when running
  assert.equal(doc.getElementById("policy-lock-callout").hidden, false);
  await doc.getElementById("policy-quick-pause").listeners.click();
  assert.equal(doc.getElementById("policy-lock-callout").hidden, true);

  // Create account keeps current view until quick-jump button clicked
  doc.getElementById("account-new-label").value = "新接入号";
  await doc.getElementById("account-create").listeners.click();
  assert.equal(doc.getElementById("account-select").value, A);
  const quickJump = doc.getElementById("message-actions").children[0];
  assert.ok(quickJump, "quick jump action rendered");
  quickJump.listeners.click();
  assert.equal(doc.getElementById("account-select").value, C);
  assert.equal(doc.getElementById("account-detail").attributes["data-active-tab"], "onboarding");

  // Theme cycling uses data-theme only
  doc.getElementById("theme-toggle").listeners.click();
  assert.equal(doc.documentElement.attributes["data-theme"], "dark");
  doc.getElementById("theme-toggle").listeners.click();
  assert.equal(doc.documentElement.attributes["data-theme"], "light");
  doc.getElementById("theme-toggle").listeners.click();
  assert.equal(doc.documentElement.attributes["data-theme"], undefined);
});
