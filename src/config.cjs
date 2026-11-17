"use strict";
function fail() {
  throw Object.assign(new Error("Invalid configuration"), {
    code: "CONFIG_INVALID",
  });
}
const object = (x) => !!x && typeof x === "object" && !Array.isArray(x);
const host = (x) =>
  typeof x === "string" &&
  x.length <= 253 &&
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(
    x,
  );
function parseConfig(raw) {
  if (
    !object(raw) ||
    Object.keys(raw).some(
      (k) =>
        ![
          "mode",
          "intervalMs",
          "autoLogin",
          "vms",
          "hostnames",
          "decision",
          "approvalStrategy",
          "upstreamScope",
          "upstreamFallbackOnce",
          "upstreamRetryPending",
          "connectorsEnabled",
          "timeoutMs",
          "sessionTouchEnabled",
          "sessionTouchIntervalMs",
        ].includes(k),
    )
  )
    fail();
  const c = {
    mode: "observe",
    intervalMs: 10000,
    autoLogin: false,
    vms: [],
    hostnames: null,
    decision: "allow_once",
    approvalStrategy: "strict",
    upstreamScope: "destination_domain",
    upstreamFallbackOnce: true,
    upstreamRetryPending: false,
    connectorsEnabled: false,
    timeoutMs: 15000,
    sessionTouchEnabled: false,
    sessionTouchIntervalMs: 300000,
    ...raw,
  };
  if (
    !["observe", "approve"].includes(c.mode) ||
    !["allow_once", "allow_always", "prefer_always"].includes(c.decision) ||
    !["strict", "upstream"].includes(c.approvalStrategy) ||
    typeof c.upstreamScope !== "string" ||
    !/^[a-z][a-z0-9_]{0,63}$/.test(c.upstreamScope) ||
    typeof c.upstreamFallbackOnce !== "boolean" ||
    typeof c.upstreamRetryPending !== "boolean" ||
    (c.approvalStrategy === "upstream" &&
      (c.decision === "prefer_always" || c.hostnames !== null)) ||
    typeof c.connectorsEnabled !== "boolean" ||
    typeof c.autoLogin !== "boolean" ||
    typeof c.sessionTouchEnabled !== "boolean" ||
    !Number.isSafeInteger(c.sessionTouchIntervalMs) ||
    c.sessionTouchIntervalMs < 60000 || c.sessionTouchIntervalMs > 86400000
  )
    fail();
  if (
    !Number.isInteger(c.intervalMs) ||
    c.intervalMs < 1000 ||
    c.intervalMs > 3600000 ||
    !Number.isInteger(c.timeoutMs) ||
    c.timeoutMs < 100 ||
    c.timeoutMs > 60000
  )
    fail();
  if (
    !Array.isArray(c.vms) ||
    c.vms.length > 16 ||
    c.vms.some(
      (v) =>
        !object(v) ||
        Object.keys(v).some((k) => !["id", "name"].includes(k)) ||
        typeof v.id !== "string" ||
        !/^[a-z0-9][a-z0-9-]{0,62}$/.test(v.id) ||
        (v.name !== undefined &&
          (typeof v.name !== "string" ||
            !v.name.length ||
            v.name.length > 128)),
    )
  )
    fail();
  if (
    new Set(c.vms.map((v) => v.id)).size !== c.vms.length ||
    (c.mode === "approve" && !c.vms.length)
  )
    fail();
  if (
    c.hostnames !== null &&
    (!Array.isArray(c.hostnames) ||
      c.hostnames.length > 1000 ||
      c.hostnames.some((h) => !host(h)))
  )
    fail();
  return c;
}
module.exports = { parseConfig, host, object };
