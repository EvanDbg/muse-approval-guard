"use strict";
const {test}=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),http=require("node:http");
const {hashPassword}=require("../src/admin-auth.cjs"),{request}=require("../src/cli.cjs"),{readJSON}=require("../src/state.cjs");
const {Archive}=require("../src/archive.cjs");
const {directory,service,until,deferred,card,Store,atomicJSON}=require("./fixtures/core-060.cjs");
const origin="https://ops.fixture.invalid";
function req(port,url,method="GET",data,headers={}) {
  return new Promise((resolve,reject)=>{
    const r=http.request({hostname:"127.0.0.1",port,path:url,method,headers:{Host:"ops.fixture.invalid",...(method==="POST"?{Origin:origin,"Content-Type":"application/json"}:{}),...headers}},res=>{
      let text="";res.on("data",b=>text+=b);res.on("end",()=>resolve({status:res.statusCode,headers:res.headers,body:JSON.parse(text)}));
    });r.on("error",reject);r.end(data===undefined?undefined:JSON.stringify(data));
  });
}
async function login(f) {
  const port=f.instance.admin.address().port;
  const auth=await req(port,"/api/login","POST",{password:"synthetic-admin-060"});assert.equal(auth.status,200);
  const Cookie=auth.headers["set-cookie"][0].split(";")[0];
  const status=await req(port,"/api/status","GET",undefined,{Cookie});
  return {port,headers:{Cookie,"x-csrf-token":status.body.csrfToken}};
}
async function adminOptions(){return {origin,host:"127.0.0.1",port:0,auth:await hashPassword("synthetic-admin-060")};}
for(const channel of ["cli","http"]) test(`060 immediate ${channel} pause during delayed decide permits no second send`,async t=>{
  const entered=deferred(),hold=deferred();let sends=0;t.after(()=>hold.resolve());
  const dir=directory(t);new Store(dir); // Existing operational state, not first onboarding.
  const f=await service(t,{dataDir:dir,start:channel==="http"?{admin:await adminOptions()}:{},client:{
    list:async()=>({pending:[card(),card({approval_id:"b"})]}),detail:async id=>({approval:card({approval_id:id})}),
    decide:async()=>{sends++;entered.resolve();await hold.promise;},
  }});
  await entered.promise;
  if(channel==="cli") {const result=await request("pause",dir);assert.equal(result.paused,true);assert.equal(result.busy,true);}
  else {const a=await login(f);const r=await req(a.port,"/api/ops/control","POST",{action:"pause"},a.headers);assert.equal(r.status,200);assert.equal(r.body.ops.status.paused,true);assert.equal(r.body.ops.status.busy,true);}
  assert.equal(new Store(dir).state.paused,true);assert.equal(sends,1);hold.resolve();await until(()=>!f.instance.status().busy);assert.equal(sends,1);
});
test("060 controls persist effective policy and mode without touching readonly config or resuming",async t=>{
  const f=await service(t);await until(()=>!f.instance.status().busy);
  await assert.rejects(f.instance.control("policy_once"),{code:"PAUSE_REQUIRED"});
  await f.instance.control("pause");await f.instance.control("policy_once");await f.instance.control("observe");
  assert.equal(f.instance.ops().policy.effective,"allow_once");assert.equal(f.instance.ops().status.paused,true);
  const doc=readJSON(path.join(f.dir,"controls.json"));assert.deepEqual(doc,{version:1,mode:"observe",policy:"allow_once"});assert.equal(fs.statSync(path.join(f.dir,"controls.json")).mode&0o777,0o600);
  await f.instance.stop();const next=await service(t,{dataDir:f.dir});await until(()=>!next.instance.status().busy);
  assert.equal(next.instance.ops().policy.effective,"allow_once");assert.equal(next.instance.status().mode,"observe");assert.equal(next.instance.status().paused,true);
  await next.instance.control("policy_retry");assert.equal(next.instance.ops().policy.effective,"retry_always");assert.equal(next.instance.ops().policy.scope,"destination_domain");assert.match(next.instance.ops().policy.description,/overridden/);
});
test("060 effective once policy is traced through real Engine sends, not just displayed",async t=>{
  const dir=directory(t),s=new Store(dir);s.state.paused=true;s.save();let sends=[];
  const f=await service(t,{dataDir:dir,client:{list:async()=>({pending:[card()]}),detail:async()=>({approval:card()}),decide:async(id,p)=>sends.push(p)}});
  await until(()=>!f.instance.status().busy);await f.instance.control("policy_once");await f.instance.control("resume");
  // Explicit check is read-only. Restart schedules the normal approval poll.
  await f.instance.control("check");assert.equal(sends.length,0);await f.instance.stop();
  const g=await service(t,{dataDir:dir,client:{list:async()=>({pending:[card()]}),detail:async()=>({approval:card()}),decide:async(id,p)=>sends.push(p)}});
  await until(()=>!g.instance.status().busy);assert.deepEqual(sends,[{decision:"allow_once"}]);
});
test("060 first admin onboarding is always observe+paused even with approve config",async t=>{
  const f=await service(t,{start:{admin:await adminOptions()}});await until(()=>!f.instance.status().busy);
  assert.equal(f.instance.status().mode,"observe");assert.equal(f.instance.status().paused,true);assert.equal(f.connections(),0);
});
test("060 ops HTTP exact body, auth, Host/Origin/CSRF and cached GET preserve old API",async t=>{
  const f=await service(t,{start:{admin:await adminOptions()}});await until(()=>!f.instance.status().busy);const a=await login(f);
  assert.equal((await req(a.port,"/api/ops")).status,401);
  for(const [body,headers,status] of [
    [{action:"pause"},{...a.headers,"x-csrf-token":"wrong"},403],
    [{action:"pause"},{...a.headers,Origin:"https://evil.invalid"},403],
    [{action:"pause"},{...a.headers,Host:"evil.invalid"},403],
    [{action:"pause"},{...a.headers,"Content-Type":"text/plain"},415],
    [{action:"pause",path:"/arbitrary"},a.headers,400],
    [{action:"rpc"},a.headers,400],[{},a.headers,400],
    [{action:"pause",credentials:"synthetic"},a.headers,400],
  ]) assert.equal((await req(a.port,"/api/ops/control","POST",body,headers)).status,status);
  const before=f.connections();
  for(let i=0;i<3;i++) {const r=await req(a.port,"/api/ops","GET",undefined,a.headers);assert.equal(r.status,200);assert.equal(r.body.version,"0.6.0");assert.equal(r.body.csrfToken,undefined);}
  assert.equal(f.connections(),before);
  const old=await req(a.port,"/api/status","GET",undefined,a.headers);assert.ok(old.body.csrfToken);assert.ok(Object.hasOwn(old.body,"credentialConfigured"));
  const r=await req(a.port,"/api/ops/control","POST",{action:"policy_retry"},a.headers);assert.equal(r.status,200);assert.deepEqual(Object.keys(r.body).sort(),["ok","ops"]);
});
test("060 GET ops is a pure memory projection: no archive IO, file writes or notifications",async t=>{
  const f=await service(t);await until(()=>!f.instance.status().busy);
  const saved=[];for(const method of ["readFileSync","writeFileSync","lstatSync","statSync","openSync"]) {
    saved.push(t.mock.method(fs,method,()=>{throw new Error("GET attempted filesystem IO");}));
  }
  try {const result=f.instance.ops();assert.equal(result.version,"0.6.0");assert.equal((await f.instance.control("ops")).version,"0.6.0");}
  finally {for(const mock of saved)mock.mock.restore();}
});
test("060 ops history projects safe fields, includes archived rows and never echoes legacy extras",async t=>{
  const dir=directory(t),store=new Store(dir);store.state.paused=true;
  store.state.submissions["vm-a:a"]={status:"approved",decision:"allow_once",at:1,scopeConformity:"mismatch",recipient:"PRIVATE_RECIPIENT",rawbody:"PRIVATE_BODY"};
  store.state.history.push({at:1,event:"private",cookie:"PRIVATE_COOKIE"});store.save();
  const f=await service(t,{dataDir:dir});await until(()=>!f.instance.status().busy);await f.instance.control("archive");
  const o=f.instance.ops();assert.equal(o.capacity.archived,1);assert.equal(o.status.approvedScopeMismatch,1);assert.equal(o.history[0].archived,true);
  assert.equal(JSON.stringify(o).includes("PRIVATE"),false);assert.deepEqual(Object.keys(o.history[0]).sort(),["archived","at","decision","id","scopeConformity","status","totalAttempts","totalCycles"].sort());
});
test("060 pause persistence failure latches memory; reset/resume cannot bypass storage failure",async t=>{
  const f=await service(t);await until(()=>!f.instance.status().busy);const file=path.join(f.dir,"state.json");fs.renameSync(file,file+".fixture-backup");fs.mkdirSync(file);
  await assert.rejects(f.instance.control("pause"),{code:"STATE_WRITE_FAILED"});assert.equal(f.instance.status().paused,true);
  fs.rmdirSync(file);fs.renameSync(file+".fixture-backup",file);
  await assert.rejects(f.instance.control("resume"),{code:"STATE_WRITE_FAILED"});await assert.rejects(f.instance.control("reset-login-breaker"),{code:"STATE_WRITE_FAILED"});
});
test("060 missing required SQLite leaves live blocked admin, never code-only replay",async t=>{
  const dir=directory(t),store=new Store(dir);store.state.submissions["vm-a:a"]={status:"approved",at:1};store.save();
  const archive=new Archive({dataDir:dir,store});archive.compact({force:true});archive.close();fs.unlinkSync(path.join(dir,"archive.sqlite"));
  const f=await service(t,{dataDir:dir});await until(()=>!f.instance.status().busy);
  assert.equal(f.connections(),0);assert.equal(f.instance.status().reason,"STATE_WRITE_FAILED");assert.equal(f.instance.ops().capacity.warning,true);
  await assert.rejects(f.instance.control("resume"),{code:"STATE_WRITE_FAILED"});
});
function notifyConfig(dir){atomicJSON(path.join(dir,"notifications.json"),{version:1,enabled:true,botToken:"123456:synthetic_token_060_not_real",chatId:"12345"});}
const receipt=()=>new Response(JSON.stringify({ok:true,result:{message_id:77,chat:{id:12345}}}),{status:200});
test("060 notification slow transport does not hold poll/control gate or delay pause",async t=>{
  const hold=deferred(),entered=deferred();t.after(()=>hold.resolve());const dir=directory(t);notifyConfig(dir);
  const f=await service(t,{dataDir:dir,start:{notificationOptions:{fetchImpl:async()=>{entered.resolve();await hold.promise;return receipt();}}}});await until(()=>!f.instance.status().busy);
  const delivery=f.instance.control("test-notification");await entered.promise;
  assert.equal(f.instance.status().busy,false);await f.instance.control("check");await f.instance.control("pause");assert.equal(f.instance.status().paused,true);
  hold.resolve();await delivery;assert.deepEqual(f.instance.ops().notifications.lastReceipt,{messageId:77,chatId:"12345"});
});
test("060 storage failure still reaches independent notification outbox",async t=>{
  const dir=directory(t);notifyConfig(dir);const texts=[];
  const f=await service(t,{dataDir:dir,start:{notificationOptions:{fetchImpl:async(u,o)=>{texts.push(JSON.parse(o.body).text);return receipt();}}}});await until(()=>!f.instance.status().busy);
  const file=path.join(dir,"state.json");fs.renameSync(file,file+".fixture-backup");fs.mkdirSync(file);
  await assert.rejects(f.instance.control("pause"));await until(()=>texts.some(text=>text.includes("STORAGE_FAILED")));
  assert.equal(f.instance.ops().notifications.active.some(x=>x.code==="STORAGE_FAILED"),true);
});
