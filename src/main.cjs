"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { parseConfig } = require("./config.cjs");
const { atomicJSON } = require("./state.cjs");
const { startService } = require("./service.cjs");
const { startMultiService, REGISTRY_FILE } = require("./multi-service.cjs");
const { adminEnvironment } = require("./admin.cjs");
process.umask(0o077);

const DEFAULT_CONFIG = Object.freeze({
  mode: "observe",
  intervalMs: 10000,
  autoLogin: false,
  sessionTouchEnabled: true,
  sessionTouchIntervalMs: 300000,
  vms: [],
  decision: "allow_once",
  approvalStrategy: "upstream",
  upstreamScope: "destination_domain",
  upstreamFallbackOnce: true,
  upstreamRetryPending: true,
  connectorsEnabled: false,
  timeoutMs: 15000,
});

function loadOrBootstrapConfig(dataDir, env = process.env) {
  if (env.MUSE_CONFIG) {
    return parseConfig(JSON.parse(fs.readFileSync(env.MUSE_CONFIG, "utf8")));
  }
  const legacyPath = "/app/config/config.json";
  if (fs.existsSync(legacyPath)) {
    return parseConfig(JSON.parse(fs.readFileSync(legacyPath, "utf8")));
  }
  const dataConfigPath = path.join(dataDir, "config.json");
  if (fs.existsSync(dataConfigPath)) {
    return parseConfig(JSON.parse(fs.readFileSync(dataConfigPath, "utf8")));
  }
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  atomicJSON(dataConfigPath, DEFAULT_CONFIG);
  return parseConfig(DEFAULT_CONFIG);
}

async function main() {
  const dataDir = process.env.MUSE_DATA_DIR || "/app/data";
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const config = loadOrBootstrapConfig(dataDir);
  const secretsDir = process.env.MUSE_SECRETS_DIR || "/app/secrets";
  const notificationSecretsDir =
    !process.env.MUSE_SECRETS_DIR &&
    !fs.existsSync(path.join(secretsDir, "notifications.json")) &&
    fs.existsSync(path.join(dataDir, "notifications.json"))
      ? dataDir
      : secretsDir;
  const multi = process.env.MUSE_MULTI_ACCOUNT === "true" || fs.existsSync(path.join(dataDir, REGISTRY_FILE));
  const pushPolicy = process.env.MUSE_NOTIFICATION_POLICY || "cookie_once";
  const service = await (multi ? startMultiService : startService)({
    dataDir,
    secretsDir,
    notificationSecretsDir,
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
module.exports = { main, loadOrBootstrapConfig, DEFAULT_CONFIG };
