#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { atomicJSON } = require("../src/state.cjs");
const { generateAgentToken, hashAgentToken } = require("../src/agent-auth.cjs");

function parseArgs(argv) {
  const out = { output: "", tokenFile: "", printToken: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--output" && argv[i + 1]) out.output = argv[++i];
    else if (a === "--token-file" && argv[i + 1]) out.tokenFile = argv[++i];
    else if (a === "--print-token") out.printToken = true;
    else throw new Error("Usage: provision-agent-token.cjs --output <hash-json> [--token-file <raw-token-file>] [--print-token]");
  }
  if (!out.output) throw new Error("--output is required");
  return out;
}

function main() {
  process.umask(0o077);
  const args = parseArgs(process.argv.slice(2));
  const token = generateAgentToken();
  const material = hashAgentToken(token);
  fs.mkdirSync(path.dirname(path.resolve(args.output)), { recursive: true, mode: 0o700 });
  atomicJSON(path.resolve(args.output), material);
  fs.chmodSync(path.resolve(args.output), 0o600);
  if (args.tokenFile) {
    fs.mkdirSync(path.dirname(path.resolve(args.tokenFile)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.resolve(args.tokenFile), token + "\n", { mode: 0o600 });
    fs.chmodSync(path.resolve(args.tokenFile), 0o600);
  }
  if (args.printToken) {
    process.stdout.write(token + "\n");
  } else {
    process.stdout.write(JSON.stringify({ ok: true, output: path.resolve(args.output) }) + "\n");
  }
}

if (require.main === module) main();
