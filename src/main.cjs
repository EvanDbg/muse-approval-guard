"use strict";
const fs = require("node:fs");
const { parseConfig } = require("./config.cjs");
const { startService } = require("./service.cjs");
const path = require("node:path");
const { startMultiService, REGISTRY_FILE } = require("./multi-service.cjs");
const { adminEnvironment } = require("./admin.cjs");
process.umask(0o077);
async function main() {
  const config = parseConfig(
    JSON.parse(
      fs.readFileSync(
        process.env.MUSE_CONFIG || "/app/config/config.json",
        "utf8",
      ),
    ),
  );
  const dataDir = process.env.MUSE_DATA_DIR || "/app/data";
  const multi = process.env.MUSE_MULTI_ACCOUNT === "true" || fs.existsSync(path.join(dataDir, REGISTRY_FILE));
  const pushPolicy = process.env.MUSE_NOTIFICATION_POLICY || "cookie_once";
  const service = await (multi ? startMultiService : startService)({
    dataDir,
    secretsDir: process.env.MUSE_SECRETS_DIR || "/app/secrets",
    config,
    admin: adminEnvironment(),
    notificationOptions: { pushPolicy },
  });
  console.log(JSON.stringify({ event: "started", version: require("../package.json").version, mode: service.status().mode, multiAccount: multi }));
  let stopping = false;
  for (const sig of ["SIGTERM", "SIGINT"])
    process.on(sig, () => {
      if (stopping) return;
      stopping = true;
      const force = setTimeout(() => process.exit(1), 25000);
      service.stop().then(
        () => {
          clearTimeout(force);
          process.exit(0);
        },
        () => process.exit(1),
      );
    });
}
if (require.main === module)
  main().catch(() => {
    console.error(
      JSON.stringify({
        event: "startup_failed",
        hint: "Check configuration, state integrity, ownership and singleton socket",
      }),
    );
    process.exitCode = 1;
  });
module.exports = { main };
