"use strict";
// No upstream strings leave this boundary except the parsed successful result.
const { fault } = require("./state.cjs");
const { fatalCodes, outcomeConflict } = require("./outcome-contract.cjs");
const object = x => x !== null && typeof x === "object" && !Array.isArray(x);
const codes = new Set(["OK", "OTHER", "INVALID_SCOPE", "UNSUPPORTED_SCOPE", "RPC_REJECTED", "RPC_SCHEMA", "RPC_PROTOCOL", "RPC_RESET", "RPC_STREAM", "RPC_LIMIT", "TIMEOUT", "WS_CLOSED", "WS_ERROR", "HTTP_NETWORK", "HTTP_400", "HTTP_422", "HTTP_401", "HTTP_403", "HTTP_429", "HTTP_500", "HTTP_503", "RATE_LIMIT", "CAPTCHA", "NO_MATCH", "LOGIN_TERMINAL", "STATE_WRITE_FAILED", "STATE_INVALID"]);
const envelopes = new Set(["none", "incomplete", "text", "malformed_json", "json_object", "json_string", "json_other"]);
const terminalCodes = new Set(fatalCodes);
function terminal(texts, status) {
  if (status === 429) return "RATE_LIMIT";
  if (status === 401 || status === 403) return "HTTP_" + status;
  const patterns = [
    [/(?:^|\W)(?:hatch_vm_auth_no_match|no_match|no match)(?:$|\W)/i, "NO_MATCH"],
    [/(?:^|\W)(?:captcha(?:_required)?)(?:$|\W)/i, "CAPTCHA"],
    [/(?:^|\W)(?:rate_limit(?:ed)?|rate limit(?:ed)?|too many requests|HTTP_429|429)(?:$|\W)/i, "RATE_LIMIT"],
    [/(?:^|\W)(?:unauthorized|unauthenticated|authentication (?:required|failed)|session expired|login required|not authenticated|HTTP_401|401)(?:$|\W)/i, "HTTP_401"],
    [/(?:^|\W)(?:forbidden|HTTP_403|403)(?:$|\W)/i, "HTTP_403"],
  ];
  return patterns.find(([re]) => texts.some(s => re.test(s)))?.[1] ||
    fatalCodes.find(code => texts.some(s => new RegExp("(?:^|\\W)" + code + "(?:$|\\W)", "i").test(s)));
}
function inspect(json) {
  const texts = [], tokens = []; let explicit = false, conflict = false, budget = 256;
  function visit(x, depth = 0) {
    if (--budget < 0 || depth > 12) { conflict = true; return; }
    if (typeof x === "string") { texts.push(x); return; }
    if (Array.isArray(x)) { for (const item of x.slice(0, 257)) visit(item, depth + 1); return; }
    if (!object(x)) return;
    if (x.ok === false) explicit = true;
    if (outcomeConflict(x)) conflict = true;
    for (const k of ["code", "error_code", "errorCode"]) {
      if (typeof x[k] === "string") tokens.push(x[k]);
      if (typeof x[k] === "string" || typeof x[k] === "number") texts.push(String(x[k]));
    }
    for (const k of ["status", "statusCode", "status_code", "httpStatus", "http_status", "message", "error_description"]) {
      if (typeof x[k] === "string" || typeof x[k] === "number") texts.push(String(x[k]));
    }
    if ((typeof x.error === "string" && x.error.trim()) || (object(x.error) && Object.keys(x.error).length)) explicit = true;
    for (const k of ["error", "result", "data", "cause", "details", "approval"]) {
      if (x[k] !== undefined) visit(x[k], depth + 1);
    }
  }
  visit(json);
  return { texts, tokens, explicit, conflict };
}
function parseResponse(status, text) {
  let j, envelope;
  try { j = JSON.parse(text); envelope = object(j) ? "json_object" : typeof j === "string" ? "json_string" : "json_other"; }
  catch { envelope = /^[\s]*[\[{\"]/.test(text) ? "malformed_json" : "text"; }
  const info = inspect(j);
  if (envelope === "text" || envelope === "malformed_json") info.texts.push(text);
  const blocked = terminal(info.texts, status);
  const httpError = status < 200 || status >= 300;
  const humanRejection = info.texts.some(s => /(?:\b(?:unsupported|invalid|rejected|denied)\b|\bnot (?:supported|allowed|permitted)\b)/i.test(s));
  const explicitHTTP = info.explicit || info.tokens.some(s => /^[A-Za-z0-9_.-]{1,128}$/.test(s)) || humanRejection;
  const definite = !blocked && !info.conflict && !["malformed_json", "json_other"].includes(envelope) &&
    ([400, 422].includes(status) ? explicitHTTP : !httpError && envelope === "json_object" && info.explicit);
  const rejected = blocked || httpError || info.explicit || !object(j) || j.error;
  if (rejected) {
    const code = blocked || (httpError ? "HTTP_" + status : ["text", "malformed_json"].includes(envelope) ? "RPC_SCHEMA" : "RPC_REJECTED");
    const known = { invalid_scope: "INVALID_SCOPE", unsupported_scope: "UNSUPPORTED_SCOPE" };
    const diagnosticCode = blocked || info.tokens.map(s => Object.hasOwn(known, s) ? known[s] : null).find(Boolean) || (info.tokens.length ? "OTHER" : code);
    throw Object.assign(fault(code), { httpStatus: status, envelope, completeResponse: true, definiteRejection: !!definite, diagnosticCode: codes.has(diagnosticCode) ? diagnosticCode : "OTHER" });
  }
  return { value: j.ok === true && Object.hasOwn(j, "result") ? j.result : j, envelope };
}
function diagnostic(error, response) {
  const e = error || response || {};
  const code = error ? e.diagnosticCode || e.code : "OK";
  return {
    stage: e.completeResponse ? "response" : "transport",
    httpStatus: Number.isInteger(e.httpStatus) && e.httpStatus >= 100 && e.httpStatus <= 599 ? e.httpStatus : null,
    code: codes.has(code) ? code : "OTHER",
    envelope: envelopes.has(e.envelope) ? e.envelope : "none",
    definiteRejection: e.definiteRejection === true,
    fallbackReason: terminalCodes.has(e.code) ? "terminal" : "awaiting_readback",
    readback: "not_checked",
  };
}
module.exports = { parseResponse, diagnostic };
