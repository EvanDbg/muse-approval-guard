"use strict";
const fs = require("node:fs"),
  path = require("node:path");
function heartbeatHealthy(s, now = Date.now(), maxAge = 30000) {
  return (
    Number.isFinite(s?.heartbeat) &&
    (!s.adminRequired || s.adminReady === true) &&
    now >= s.heartbeat &&
    now - s.heartbeat <= maxAge
  );
}
if (require.main === module) {
  try {
    const s = JSON.parse(
      fs.readFileSync(
        path.join(process.env.MUSE_DATA_DIR || "/app/data", "heartbeat.json"),
        "utf8",
      ),
    );
    process.exit(heartbeatHealthy(s) ? 0 : 1);
  } catch {
    process.exit(1);
  }
}
module.exports = { heartbeatHealthy };
