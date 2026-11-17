"use strict";
const {test} = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const {startService} = require("../src/service.cjs"), {Engine} = require("../src/engine.cjs");
const {directory, timers, config, card, Store, atomicJSON, until, immediate} = require("./fixtures/core-060.cjs");
const saved = dir => JSON.parse(fs.readFileSync(path.join(dir,"state.json"),"utf8")).submissions["vm-a:a"];

test("round2 real service monitor alerts continuous pending through retries, ring eviction and restarts", async t => {
  const dir=directory(t), first=2000000000000; let now=first, sends=0, resolved=false, instance;
  t.mock.method(Date,"now",()=>now);
  atomicJSON(path.join(dir,"notifications.json"),{version:1,enabled:true,botToken:"123456789:synthetic_round2_token",chatId:"123456789"});
  const messages=[];
  const start=async()=>{
    instance=await startService({dataDir:dir,secretsDir:dir,config:config(),clock:()=>now,timers:timers(),
      clientFactory:async()=>({list:async()=>({pending:[card()]}),detail:async()=>({approval:card({status:resolved?"denied":"pending"})}),decide:async()=>{sends++;},close(){}}),
      notificationOptions:{fetchImpl:async(url,init)=>{messages.push(JSON.parse(init.body).text);return new Response(JSON.stringify({ok:true,result:{message_id:messages.length,chat:{id:123456789}}}));}}});
    await until(()=>!instance.status().busy && instance.status().lastPoll===now); await immediate();
  };
  t.after(async()=>instance?.stop());
  for(let cycle=0;cycle<8;cycle++) {
    now=first+cycle*60000; await start();
    const s=saved(dir);
    assert.equal(s.at,now,"latest intent still updates");
    if(cycle<5) assert.equal(instance.ops().notifications.active.some(x=>x.code==="UNCERTAIN_OLD"),false);
    if(cycle===7) {
      assert.ok(instance.ops().notifications.active.some(x=>x.code==="UNCERTAIN_OLD"),"real monitor must alert despite fresh retries");
      assert.equal(s.firstUncertainAt,first);
      assert.equal(s.totalAttempts,16); assert.equal(s.attempts.length,8);
      assert.ok(s.attempts[0].at>first,"first attempt has left bounded ring");
      assert.equal(instance.ops().pending[0].firstUncertainAt,first);
    }
    await instance.stop();
  }
  assert.equal(sends,16); assert.equal(messages.filter(x=>x.includes("ALERT")&&x.includes("UNCERTAIN_OLD")).length,1);
  resolved=true; now+=60000; await start();
  assert.equal(saved(dir).status,"denied"); assert.equal(instance.ops().notifications.active.some(x=>x.code==="UNCERTAIN_OLD"),false);
  await instance.stop(); resolved=false; now+=60000; await start();
  assert.equal(sends,16,"terminal ID never reactivates on stale pending");
  assert.equal(instance.ops().notifications.active.some(x=>x.code==="UNCERTAIN_OLD"),false);
});

for(const earlier of ["at","attempt"]) test(`round2 legacy uncertain migration persists earliest surviving ${earlier} timestamp`,async t=>{
  const dir=directory(t), store=new Store(dir), now=2000000600000, first=now-600000;
  t.mock.method(Date,"now",()=>now);
  store.state.paused=true;
  store.state.submissions["vm-a:a"]={status:"uncertain",at:earlier==="at"?first:now-1,attempts:[{at:earlier==="attempt"?first:now-1,decision:"allow_once"}]};
  store.save();
  const instance=await startService({dataDir:dir,secretsDir:dir,config:config(),clock:()=>now,timers:timers(),clientFactory:async()=>{throw new Error("no upstream while paused");}});
  t.after(()=>instance.stop());
  assert.equal(saved(dir).firstUncertainAt,first); assert.equal(instance.ops().pending[0].firstUncertainAt,first);
  await instance.stop(); assert.equal(new Store(dir).state.submissions["vm-a:a"].firstUncertainAt,first);
});

for(const mode of ["strict","upstream","retry"]) test(`round2 ${mode} initial intent durably carries first uncertainty before send`,async t=>{
  const dir=directory(t), store=new Store(dir), first=2000000000000; let now=first;
  t.mock.method(Date,"now",()=>now);
  const request={...require("./fixtures/approval-policy.cjs").legacy(),approval_id:"a"};
  const seen=[];
  const engine=new Engine(config({approvalStrategy:mode==="strict"?"strict":"upstream",upstreamRetryPending:mode==="retry",decision:"allow_once"}),store,async()=>({
    list:async()=>({pending:[request]}),detail:async()=>({approval:request}),decide:async()=>{seen.push(saved(dir));now+=1000;},close(){}}));
  t.after(()=>engine.close()); await engine.poll();
  assert.ok(seen.length>0); assert.ok(seen.every(s=>s.firstUncertainAt===first));
});

test("round2 non-retry upstream fallback retains original uncertainty while latest attempt advances",async t=>{
  const dir=directory(t),store=new Store(dir),first=2000000000000;let now=first;
  t.mock.method(Date,"now",()=>now);const seen=[];
  const engine=new Engine(config({upstreamRetryPending:false,upstreamFallbackOnce:true}),store,async()=>({
    list:async()=>({pending:[card()]}),detail:async()=>({approval:card()}),
    decide:async()=>{seen.push(saved(dir));now+=1000;if(seen.length===1)throw Object.assign(new Error("synthetic"),{code:"HTTP_400",httpStatus:400,definiteRejection:true});},close(){}}));
  t.after(()=>engine.close());await engine.poll();
  assert.equal(seen.length,2);assert.deepEqual(seen.map(s=>s.decision),["allow_always","allow_once"]);
  assert.deepEqual(seen.map(s=>s.firstUncertainAt),[first,first]);assert.equal(seen[1].at,first+1000);
  assert.equal(new Store(dir).state.submissions["vm-a:a"].firstUncertainAt,first);
});

test("round2 optional age validates malformed new values without rejecting legacy records",t=>{
  const dir=directory(t), store=new Store(dir);
  for(const bad of [null,"1",-1,1.5]) {
    store.state.submissions["vm-a:a"]={status:"uncertain",at:10,firstUncertainAt:bad};
    assert.throws(()=>store.save(),{code:"STATE_INVALID"});
  }
  store.state.submissions["vm-a:a"]={status:"uncertain",at:0}; store.save();
  assert.equal(new Store(dir).state.submissions["vm-a:a"].firstUncertainAt,0);
});
