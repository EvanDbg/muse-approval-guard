"use strict";
const net = require("node:net"),
  path = require("node:path");
const commands = [
  "status",
  "ops",
  "accounts",
  "enable",
  "disable",
  "restore",
  "observe",
  "approve",
  "policy_once",
  "policy_retry",
  "archive",
  "test-notification",
  "notifications_on",
  "notifications_off",
  "clear-alert-history",
  "vm_wake_on",
  "vm_wake_off",
  "auto_relogin_on",
  "auto_relogin_off",
  "pending",
  "history",
  "pause",
  "resume",
  "check",
  "import-session",
  "reset-login-breaker",
];
function request(command, dataDir = process.env.MUSE_DATA_DIR || "/app/data", accountId) {
  return new Promise((resolve, reject) => {
    const c = net.createConnection(path.join(dataDir, "control.sock"));
    let text = "";
    const fail = () => {
      c.destroy();
      reject(new Error("CONTROL_UNAVAILABLE"));
    };
    c.setTimeout(65000, fail);
    c.on("error", fail);
    c.on("connect", () => c.write(JSON.stringify({ command, ...(accountId === undefined ? {} : {accountId}) }) + "\n"));
    c.on("data", (b) => {
      text += b.toString();
      if (text.length > 8 * 1024 * 1024) fail();
    });
    c.on("end", () => {
      try {
        const r = JSON.parse(text);
        if (!r.ok) reject(new Error(r.error));
        else resolve(r.result);
      } catch {
        reject(new Error("CONTROL_PROTOCOL"));
      }
    });
  });
}
if (require.main === module) {
  const cmd = process.argv[2];
  const id = process.argv.length === 5 && process.argv[3] === '--account' ? process.argv[4] : undefined;
  if (!(process.argv.length === 3 || (id && /^(?:default|[a-f0-9]{32})$/.test(id) && !id.includes('\n'))) || !commands.includes(cmd)) {
    console.error("usage: node src/cli.cjs " + commands.join("|") + " [--account ID]");
    process.exitCode = 2;
  } else
    request(cmd, undefined, id).then(
      (r) => console.log(JSON.stringify(r, null, 2)),
      (e) => {
        console.error(e.message);
        process.exitCode = 1;
      },
    );
}
module.exports = { request };
