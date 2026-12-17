"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const { EventEmitter } = require("node:events");
const { connect } = require("../src/transport.cjs");
const { createMuseCliBridge } = require("../src/muse-cli-bridge.cjs");
const tmp = t => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(),"wake-"));
  t.after(() => fs.rmSync(d,{recursive:true,force:true}));
  return d;
};
test("WS opening records only retryable HTTP upgrade codes after a token mint", async () => {
  for (const code of [502,503,504,401,403,429,500,0]) {
    class WS extends EventEmitter {
      constructor() {
        super(); setImmediate(() => this.emit("error",new Error(code ? `Unexpected server response: ${code}` : "timeout")));
      }
      terminate() {}
    }
    await assert.rejects(connect({id:"test"},{header:()=>"fixture",rotate(){}},1000,
      {WebSocket:WS,http:async()=>({json:{token:"fixture"}})}), e => {
      assert.equal(e.code,"WS_OPEN");
      assert.equal(e.upgradeStatus,[502,503,504].includes(code) ? code : undefined);
      return true;
    });
  }
});
test("automatic wake cannot relogin or queue behind another command", async t => {
  let count=0, login=0;
  const b=createMuseCliBridge({runtimeRoot:tmp(t),runner:async()=>{count++;return {exitCode:0,stdout:'{"status":503}'};}});
  const ctx={accountId:"default",vmId:"vm-a",cookieValue:"fixture",tryAutoRelogin:()=>login++};
  assert.equal(typeof b.autoWake,"function");
  await assert.rejects(b.autoWake({...ctx,cookieValue:""}),{code:"NO_SESSION"});
  const first=b.autoWake(ctx);
  await assert.rejects(b.autoWake(ctx),{code:"BUSY"});
  assert.equal(await first,false);
  assert.equal(count,1); assert.equal(login,0);
});
test("wake cooldown survives restart and successful polls reset escalation",async t=>{
  const {VmWake}=require("../src/vm-wake.cjs");
  let now=10000, calls=0;
  const d=tmp(t), make=()=>new VmWake(d,()=>now);
  let w=make();
  const run=()=>w.attempt(async()=>{calls++;return true;});
  for(const minutes of [2,5,15,30,30]) {
    const prev=calls;
    await run();assert.equal(calls,prev+1);
    assert.equal(w.status().nextAt,now+minutes*60000);
    w=make(); now+=minutes*60000-1;
    await run();assert.equal(calls,prev+1);now++;
  }
  w.healthy();await run();assert.equal(w.status().nextAt,now+120000);
  w.set(false);now+=120001;w=make();await run();assert.equal(calls,6);
  w.set(true);await w.attempt(async()=>{throw new Error("private error");});
  assert.equal(w.status().result,"failed");
  assert.doesNotMatch(JSON.stringify(w.status()),/private/);
});
