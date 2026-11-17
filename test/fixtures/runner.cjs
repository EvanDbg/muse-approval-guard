// Explicitly synthetic transport exists only in this test entrypoint.
const { startService } = require("../../src/service.cjs");
const { parseConfig } = require("../../src/config.cjs");
const config = parseConfig({
  mode: process.argv[3] || "observe",
  vms: [{ id: "synthetic-vm" }],
  intervalMs: 1000,
});
const api = {
  list: async () => ({
    pending: [
      { approval_id: "synthetic-id", type: "reader", status: "pending" },
    ],
  }),
  detail: async () => ({}),
  decide: async () => {
    throw new Error("test must not approve");
  },
  close() {},
};
startService({ dataDir: process.argv[2], config, clientFactory: () => api })
  .then((s) => {
    console.log("READY");
    for (const sig of ["SIGTERM", "SIGINT"])
      process.on(sig, () => s.stop().then(() => process.exit(0)));
  })
  .catch(() => process.exit(1));
