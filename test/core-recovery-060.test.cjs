"use strict";
// New v0.6 contracts; deliberately unexecuted during the integration workstream.
const {test}=require("node:test"), assert=require("node:assert/strict");
const {Engine}=require("../src/engine.cjs"), {fault}=require("../src/state.cjs");
const {Archive}=require("../src/archive.cjs");
const {directory,config,card,Store}=require("./fixtures/core-060.cjs");
function fixture(t,options={}) {
  const dir=directory(t), store=new Store(dir), sends=[]; let reads=0;
  const api={list:async()=>({pending:[card()]}),detail:async()=>{reads++;return {approval:card()};},decide:async(id,p)=>{sends.push(p);},close(){},...options.api};
  const engine=new Engine(config(options.config),store,async()=>api,options.archive);
  t.after(()=>engine.close()); return {dir,store,engine,sends,reads:()=>reads};
}
function seed(f,extra={}) { f.store.state.submissions["vm-a:a"]={status:"uncertain",at:Date.now(),approvalStrategy:"upstream",decision:"allow_always",expectedScope:"destination_domain",...extra}; f.store.save(); }
test("060 known expiry terminates before unavailable detail, including restart and vanished lists",async t=>{
  let attempts=0;
  const f=fixture(t,{api:{list:async()=>({pending:[]}),detail:async()=>{attempts++;throw fault("TIMEOUT");}}});
  seed(f,{request_expires_at_ms:1}); await f.engine.poll();
  assert.equal(f.store.state.submissions["vm-a:a"].status,"expired"); assert.equal(attempts,0); assert.equal(f.sends.length,0);
  const disk=new Store(f.dir); assert.equal(disk.state.submissions["vm-a:a"].status,"expired");
});
for(const mode of ["retry","upstream","strict"]) test(`060 list failure still reconciles historical uncertain (${mode}) without new send`,async t=>{
  let detailReads=0;
  const f=fixture(t,{config:{approvalStrategy:mode==="strict"?"strict":"upstream",upstreamRetryPending:mode==="retry"},api:{
    list:async()=>{throw fault("HTTP_500");},detail:async()=>{detailReads++;return {approval:card({status:"approved",decision:"allow_always",always_scope:"destination_domain",allow_always_scope:"destination_domain"})};}}});
  seed(f,{approvalStrategy:mode==="strict"?undefined:"upstream"}); await f.engine.poll(); assert.equal(detailReads,1); assert.equal(f.sends.length,0);
  assert.equal(f.store.state.submissions["vm-a:a"].status,"approved"); assert.notEqual(f.engine.upstream,"healthy");
});
test("060 failed list with fresh pending never advances retry stage",async t=>{
  const f=fixture(t,{api:{list:async()=>{throw fault("HTTP_500");}}}); seed(f,{retryStage:"once"});
  await f.engine.poll(); assert.equal(f.reads(),1); assert.equal(f.sends.length,0); assert.equal(f.store.state.submissions["vm-a:a"].retryStage,"once");
});
for(const detail of [
  {schema_version:2,approval:card()}, {schema_version:null,approval:card()},
  ...[null,"1",0,-1,1.5,Number.MAX_SAFE_INTEGER+1].map(v=>({approval:card({request_expires_at_ms:v})})),
  {approval:card({approval_id:"other"})}, {approval:null},
]) test("060 malformed detail cannot authorize any retry stage "+JSON.stringify(detail),async t=>{
  const f=fixture(t,{api:{detail:async()=>detail}}); await f.engine.poll();
  assert.equal(f.sends.length,0); assert.equal(f.engine.readbackDegraded,true); assert.equal(f.engine.upstream,"degraded");
});
for(const schema of [undefined,1]) test(`060 detail schema ${schema} permits unknown types without introducing adapters`,async t=>{
  let sent=false;
  const f=fixture(t,{api:{detail:async()=>({...(schema===undefined?{}:{schema_version:schema}),approval:card({status:sent?"approved":"pending",type:"unknown",payload:{type:"unknown"}})}),decide:async()=>{sent=true;}}});
  await f.engine.poll(); assert.equal(sent,true); assert.equal(f.store.state.submissions["vm-a:a"].status,"approved");
});
test("060 approved mismatch remains terminal despite malformed pending-only fields",async t=>{
  const f=fixture(t,{api:{detail:async()=>({schema_version:2,approval:card({status:"approved",request_expires_at_ms:"bad",decision:"allow_always",always_scope:"recipient",allow_always_scope:"recipient"})})}});
  seed(f); await f.engine.poll(); await f.engine.poll(); assert.equal(f.sends.length,0);
  assert.equal(f.store.state.submissions["vm-a:a"].status,"approved"); assert.equal(f.store.state.submissions["vm-a:a"].scopeConformity,"mismatch");
});
test("060 one local readback failure cannot be painted healthy by another successful ID",async t=>{
  const f=fixture(t,{api:{list:async()=>({pending:[card(),card({approval_id:"b"})]}),detail:async id=>{if(id==="a")throw fault("TIMEOUT");return {approval:card({approval_id:id,status:"approved"})};}}});
  await f.engine.poll(); assert.equal(f.engine.readbackDegraded,true); assert.equal(f.engine.upstream,"degraded"); assert.equal(f.sends.length,0);
});
for(const strategy of ["strict","upstream","retry"]) test(`060 actual SQLite tombstone prevents replay (${strategy})`,async t=>{
  const dir=directory(t), store=new Store(dir); store.state.submissions["vm-a:a"]={status:"approved",at:1,decision:"allow_once"};store.save();
  const archive=new Archive({dataDir:dir,store}); t.after(()=>archive.close()); archive.compact({force:true});
  const replay = {...require("./fixtures/approval-policy.cjs").legacy(), approval_id:"a"};
  let sends=0; const engine=new Engine(config({decision:"allow_once",approvalStrategy:strategy==="strict"?"strict":"upstream",upstreamRetryPending:strategy==="retry"}),store,async()=>({
    list:async()=>({pending:[replay]}),detail:async()=>({approval:replay}),decide:async()=>sends++,close(){}
  }),archive); t.after(()=>engine.close()); await engine.poll(); assert.equal(sends,0); assert.equal(archive.has("vm-a:a"),true); assert.equal(store.state.submissions["vm-a:a"],undefined);
});
for (const resolved of [true,false]) test(`060 real closed RpcClient list 500 reconnects for read-only recovery (${resolved})`,async t=>{
  const {EventEmitter}=require("node:events"), {RpcClient,Inbox}=require("../src/transport.cjs");
  const dir=directory(t),store=new Store(dir);let connections=0,detailReads=0,writes=0;
  store.state.submissions["vm-a:a"]={status:"uncertain",at:Date.now(),approvalStrategy:"upstream",decision:"allow_always",retryStage:"once"};store.save();
  const engine=new Engine(config(),store,async()=>{
    const first=++connections===1, ws=new EventEmitter();ws.terminate=()=>ws.emit("close");let sid=0,request;
    const noise={encryptHttpRequest:async r=>{request=r;return {streamId:++sid,frames:[Buffer.from("fixture")]};},decryptFrame:b=>JSON.parse(b.toString())};
    ws.send=()=>{
      const listing=request.path==="/approvals";if(!listing)detailReads++;if(request.httpMethod==="POST")writes++;
      const status=first&&listing?500:200,body=listing?{error:"synthetic"}:{approval:card({status:resolved?"approved":"pending"})};
      ws.emit("message",Buffer.from(JSON.stringify({streamId:sid,type:"response",status,endBody:true,body:[...Buffer.from(JSON.stringify(body))]})),true);
    };
    return new RpcClient(ws,noise,new Inbox(ws,100),100);
  });t.after(()=>engine.close());await engine.poll();
  assert.equal(connections,2);assert.equal(detailReads,1);assert.equal(writes,0);assert.equal(engine.upstream,"degraded");
  assert.equal(store.state.submissions["vm-a:a"].status,resolved?"approved":"uncertain");
  if(!resolved)assert.equal(store.state.submissions["vm-a:a"].retryStage,"once");
});
test("060 archive read failure is a sticky storage latch, not healthy upstream",async t=>{
  const f=fixture(t,{archive:{has(){throw fault("ARCHIVE_READ_FAILED");}}}); await f.engine.poll();
  assert.equal(f.sends.length,0);assert.equal(f.engine.stopping,true);assert.equal(f.store.state.paused,true);assert.equal(f.engine.reason,"STATE_WRITE_FAILED");
});
