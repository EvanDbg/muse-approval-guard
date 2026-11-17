"use strict";
const { test } = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path");
const root = path.join(__dirname, "../public");
test("self-only UI assets have no inline script, upstream HTML sinks or persistent secrets", () => {
  const html = fs.readFileSync(path.join(root, "index.html"), "utf8"),
    js = fs.readFileSync(path.join(root, "app.js"), "utf8");
  assert.match(html, /lang="zh-CN"/);
  assert.match(html, /name="viewport"/);
  for (const step of ["保存 Cookie", "检查连接", "选择 VM", "完成接入"])
    assert.ok(html.includes(step));
  assert.equal(/<script(?![^>]*src=)[^>]*>/.test(html), false);
  assert.equal(/\son\w+=|style=/.test(html), false);
  assert.equal(
    /innerHTML|localStorage|sessionStorage|document\.cookie|https:\/\//.test(
      js,
    ),
    false,
  );
  assert.match(html, /autocomplete="current-password"/);
  assert.match(html, /autocomplete="off"/);
});
function fakeDOM() {
  const nodes = new Map();
  class Element {
    constructor() {
      this.value = "";
      this.textContent = "";
      this.hidden = false;
      this.disabled = false;
      this.files = [];
      this.children = [];
      this.listeners = {};
    }
    addEventListener(k, f) {
      this.listeners[k] = f;
    }
    replaceChildren(...kids) {
      this.children = kids;
      this.value = "";
    }
    append(...kids) {
      this.children.push(...kids);
    }
  }
  return {
    getElementById: (id) => {
      if (!nodes.has(id)) nodes.set(id, new Element());
      return nodes.get(id);
    },
    createElement: () => new Element(),
    nodes,
  };
}
test("status polls preserve typing and manual VM choice; stale responses cannot undo a save", async () => {
  const { createApp } = require("../public/app.js");
  const doc = fakeDOM();
  let delayed,
    mode = "normal";
  const status = {
    csrfToken: "synthetic",
    credentialConfigured: true,
    connection: "connected",
    candidates: [{ id: "vm-a", name: "<script>x</script>" }, { id: "vm-b" }],
    selectedVM: null,
    revision: 1,
    mode: "observe",
    paused: true,
  };
  const fetcher = async (url, opts) => {
    if (mode === "delay" && !opts)
      return new Promise(
        (r) =>
          (delayed = () =>
            r({ ok: true, status: 200, json: async () => status })),
      );
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ...status,
        revision: 2,
        candidates: [],
        connection: "untested",
      }),
    };
  };
  const app = createApp(doc, fetcher);
  app.render(status);
  doc.getElementById("cookie").value = "typed-synthetic";
  doc.getElementById("vm").value = "vm-b";
  app.render(status);
  assert.equal(doc.getElementById("cookie").value, "typed-synthetic");
  assert.equal(doc.getElementById("vm").value, "vm-b");
  assert.equal(
    doc.getElementById("vm").children[1].textContent,
    "<script>x</script> — vm-a",
  );
  mode = "delay";
  const poll = app.refresh();
  mode = "normal";
  await app.action("/api/session", { cookie: "new-synthetic" }, () =>
    app.clearSecrets(),
  );
  delayed();
  await poll;
  assert.equal(app.state().revision, 2);
  assert.equal(doc.getElementById("cookie").value, "");
  assert.equal(doc.getElementById("upload").value, "");
});
test("busy UI disables all submissions and file import filters only Muse session", async () => {
  const { createApp, importCookieJSON } = require("../public/app.js");
  assert.equal(
    importCookieJSON(
      '[{"name":"hatch_sess","domain":"evil.com","value":"evil"},{"name":"hatch_sess","domain":".muse.ai","value":"synthetic"}]',
    ).includes("evil"),
    false,
  );
  assert.throws(() =>
    importCookieJSON(
      '[{"name":"hatch_sess","domain":"evil.com","value":"evil"}]',
    ),
  );
  assert.throws(() =>
    importCookieJSON(
      '[{"name":"hatch_sess","domain":"muse.ai","value":"one"},{"name":"hatch_sess","domain":".muse.ai","value":"two"}]',
    ),
  );
  const doc = fakeDOM();
  let release;
  const app = createApp(doc, async () => {
    await new Promise((r) => (release = r));
    return {
      ok: true,
      status: 200,
      json: async () => ({ mode: "observe", paused: true, candidates: [] }),
    };
  });
  const p = app.action("/api/check", {});
  for (const id of [
    "login-button",
    "save",
    "check",
    "select",
    "finish",
    "logout",
    "refresh",
    "upload",
  ])
    assert.equal(doc.getElementById(id).disabled, true);
  release();
  await p;
});
