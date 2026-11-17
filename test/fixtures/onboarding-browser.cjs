"use strict";
// TEST ENTRYPOINT ONLY. Never copied into the production image. No real network adapter.
const http = require("node:http"),
  fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");
const {
  Onboarding,
  Exclusive,
  normalizeCookie,
} = require("../../src/onboarding.cjs");
const { Store } = require("../../src/state.cjs");
const { securityHeaders } = require("../../src/admin.cjs");
async function startFixture(port = 18762) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-ui-fixture-"));
  const store = new Store(dir);
  store.state.paused = true;
  store.save();
  const controller = new Onboarding({
    dataDir: dir,
    store,
    config: { mode: "observe", autoLogin: false, vms: [] },
    gate: new Exclusive(),
    check: async (cookie, vm) => {
      await new Promise((r) => setTimeout(r, 100));
      if (cookie === "synthetic-invalid")
        throw Object.assign(new Error("synthetic"), { code: "HTTP_401" });
      if (cookie === "synthetic-error") throw new Error("synthetic");
      return {
        cookie,
        candidates: [
          { id: "synthetic-vm-a", name: "离线演示 · 工作 VM" },
          {
            id: "synthetic-vm-b",
            name: "超长测试名称-" + "LongUnbrokenName".repeat(6),
          },
        ],
        vmChecked: !!vm,
      };
    },
  });
  const files = {
    "/": ["index.html", "text/html; charset=utf-8"],
    "/app.js": ["app.js", "text/javascript; charset=utf-8"],
    "/style.css": ["style.css", "text/css; charset=utf-8"],
  };
  let origin,
    authenticated = true;
  const server = http.createServer(async (req, res) => {
    const send = (status, data) => {
      res.writeHead(status, {
        ...securityHeaders,
        "Content-Type": "application/json",
      });
      res.end(JSON.stringify(data));
    };
    try {
      if (req.headers.host !== new URL(origin).host || req.url.includes("?")) {
        send(403, { error: "FORBIDDEN" });
        return;
      }
      if (req.method === "GET" && files[req.url]) {
        const [file, type] = files[req.url];
        res.writeHead(200, { ...securityHeaders, "Content-Type": type });
        res.end(fs.readFileSync(path.join(__dirname, "../../public", file)));
        return;
      }
      const status = () => ({
        ...controller.status(),
        fixture: true,
        csrfToken: "synthetic-fixture-csrf",
      });
      if (req.url === "/api/status" && req.method === "GET") {
        send(
          authenticated ? 200 : 401,
          authenticated ? status() : { error: "UNAUTHORIZED" },
        );
        return;
      }
      if (
        req.method !== "POST" ||
        req.headers.origin !== origin ||
        req.headers["content-type"] !== "application/json"
      ) {
        send(403, { error: "FORBIDDEN" });
        return;
      }
      let text = "";
      for await (const chunk of req) {
        text += chunk;
        if (text.length > 65536) {
          send(413, { error: "BODY_LIMIT" });
          return;
        }
      }
      const body = JSON.parse(text || "{}");
      if (req.url === "/api/login") {
        authenticated = true;
        send(200, { ok: true });
        return;
      }
      if (!authenticated) {
        send(401, { error: "UNAUTHORIZED" });
        return;
      }
      if (req.headers["x-csrf-token"] !== "synthetic-fixture-csrf") {
        send(403, { error: "FORBIDDEN" });
        return;
      }
      if (req.url === "/api/logout") {
        authenticated = false;
        send(200, { ok: true });
        return;
      }
      if (req.url === "/api/session") {
        // Avoid retaining accidental real credentials even on a local demo.
        const cookie = normalizeCookie(body.cookie);
        if (!cookie.startsWith("synthetic-")) {
          send(400, { error: "COOKIES_INVALID" });
          return;
        }
        await controller.save(cookie);
      } else if (req.url === "/api/check") await controller.check();
      else if (req.url === "/api/select-vm")
        await controller.select(body.vmId, body.revision);
      else if (req.url === "/api/finish") await controller.finish();
      else {
        send(404, { error: "NOT_FOUND" });
        return;
      }
      send(200, status());
    } catch (e) {
      send(409, {
        error: [
          "BUSY",
          "STALE_REVISION",
          "CHECK_SELECTED_VM_REQUIRED",
          "COOKIES_INVALID",
        ].includes(e.code)
          ? e.code
          : "REQUEST_FAILED",
      });
    }
  });
  server.requestTimeout = 5000;
  server.headersTimeout = 5000;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    address: server.address(),
    async stop() {
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
if (require.main === module)
  startFixture(Number(process.argv[2] || 18762))
    .then((f) => {
      console.log(
        `SYNTHETIC ONLY: ${f.origin} — preauthenticated. Use synthetic-demo-cookie, never real credentials.`,
      );
      for (const sig of ["SIGINT", "SIGTERM"])
        process.once(sig, () => f.stop().then(() => process.exit(0)));
    })
    .catch(() => {
      console.error("Fixture failed to start");
      process.exitCode = 1;
    });
module.exports = { startFixture };
