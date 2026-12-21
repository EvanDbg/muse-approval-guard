"use strict";
const {test}=require("node:test"),assert=require("node:assert/strict"),http=require("node:http");
const {createAdmin}=require("../src/admin.cjs"),{hashPassword}=require("../src/admin-auth.cjs");
const origin="https://private.example:8444",other="https://public.example",accountId="a".repeat(32);
let material;
async function fixture(t,options={}) {
  material ||= await hashPassword("synthetic-multi-070");
  const calls=[];let serial=0,fail=null;
  const snapshot=()=>({version:"0.7.0",multiAccount:true,globalPaused:true,storageBlocked:false,serial,accounts:[{id:accountId,label:"fixture",enabled:true,removed:false,onboarding:{},ops:{}}]});
  const accounts={snapshot};
  for(const name of ["create","save","check","select","finish","rename","control","remove"]) accounts[name]=async(...args)=>{
    calls.push([name,...args]);if(fail)throw Object.assign(new Error("PRIVATE_UNKNOWN_MESSAGE"),{code:fail});serial++;return name==="create"?{id:accountId}:{secret:"MUST_NOT_SERIALIZE_CALLBACK_RESULT"};
  };
  const required=async()=>{throw Object.assign(new Error("private"),{code:"ACCOUNT_REQUIRED"});};
  const server=await createAdmin({origin,port:0,auth:material,accounts,controller:{status:()=>({multiAccount:true,globalPaused:true}),save:required,check:required,select:required,finish:required},operations:{snapshot:()=>({aggregate:true}),control:async(action)=>{calls.push(["global",action]);return {globalPaused:action==="pause"};}},...options});
  t.after(()=>server.stop());let credentials={};
  function request(route,body,headers={},at=origin) {
    const raw=body===undefined?undefined:typeof body==="string"?body:JSON.stringify(body);
    return new Promise((resolve,reject)=>{
      const req=http.request({host:"127.0.0.1",port:server.address().port,path:route,method:raw===undefined?"GET":"POST",headers:{Host:new URL(at).host,Origin:at,...credentials,...(raw===undefined?{}:{"Content-Type":"application/json","Content-Length":Buffer.byteLength(raw)}),...headers}},res=>{
        let text="";res.on("data",b=>text+=b);res.on("end",()=>resolve({code:res.statusCode,headers:res.headers,text,json:JSON.parse(text)}));
      });req.on("error",reject);req.end(raw);
    });
  }
  async function login(at=origin) {
    const r=await request("/api/login",{password:"synthetic-multi-070"},{},at);assert.equal(r.code,200);
    const Cookie=r.headers["set-cookie"][0].split(";")[0];
    const s=await request("/api/status",undefined,{Cookie},at);credentials={Cookie,"X-CSRF-Token":s.json.csrfToken};return {...credentials};
  }
  return {request,login,calls,snapshot,server,fail:v=>fail=v};
}
test("authenticated cached account snapshot and complete callback mapping",async t=>{
  const x=await fixture(t);
  assert.equal((await x.request("/api/accounts")).code,401);await x.login();
  assert.deepEqual((await x.request("/api/accounts")).json,x.snapshot());
  assert.equal((await x.request("/api/status")).json.multiAccount,true);
  assert.equal(typeof (await x.request("/api/status")).json.csrfToken,"string");
  assert.deepEqual((await x.request("/api/ops")).json,{aggregate:true});assert.deepEqual(x.calls,[]);
  const created=await x.request("/api/accounts",{label:"fixture"});assert.equal(created.code,200);assert.equal(created.json.accountId,accountId);assert.deepEqual(created.json.accounts,x.snapshot());
  const routes=[["session",{cookie:"SYNTHETIC_COOKIE"},["save",accountId,"SYNTHETIC_COOKIE"]],["check",{},["check",accountId]],["check",{wakeRevision:5},["check",accountId,5]],["select-vm",{vmId:"vm-fixture",revision:4},["select",accountId,"vm-fixture",4]],["finish",{},["finish",accountId]],["label",{label:"renamed"},["rename",accountId,"renamed"]],["remove",{},["remove",accountId]]];
  for(const [route,body,expected] of routes) {
    const r=await x.request(`/api/accounts/${accountId}/${route}`,body);assert.equal(r.code,200);assert.deepEqual(x.calls.at(-1),expected);assert.deepEqual(r.json,{ok:true,accounts:x.snapshot()});assert.equal(r.text.includes("MUST_NOT_SERIALIZE"),false);
  }
  for(const action of ["pause","resume","observe","approve","policy_once","policy_retry","reset-login-breaker","check","archive","test-notification","enable","disable","restore"]){
    assert.equal((await x.request("/api/accounts/default/control",{action})).code,200);assert.deepEqual(x.calls.at(-1),["control","default",action]);
  }
});
test("strict account routes, field types and extra keys reject before callbacks",async t=>{
  const x=await fixture(t);await x.login();
  for(const suffix of ["default/","../default/check","%64efault/check",`${"A".repeat(32)}/check`,"bad/check",`${accountId}/check/`,`${accountId}/%63heck`,`${accountId}/check?x=1`]) assert.ok([400,404].includes((await x.request(`/api/accounts/${suffix}`,{})).code));
  for(const [route,value] of [["",{}],["",{label:12}],["",{label:"ok",id:accountId}],["/default/session",{}],["/default/session",{cookie:[]}],["/default/check",{extra:true}],["/default/select-vm",{vmId:1,revision:1}],["/default/select-vm",{vmId:"vm",revision:"1"}],["/default/select-vm",{vmId:"vm",revision:1.5}],["/default/finish",{extra:true}],["/default/label",{label:null}],["/default/control",{action:"arbitrary"}],["/default/control",{action:"pause",extra:1}],["/default/remove",{force:true}]]) assert.equal((await x.request("/api/accounts"+route,value)).code,400,route);
  assert.deepEqual(x.calls,[]);
});
test("multi mutations require HTTP auth Origin CSRF content type and bounded body",async t=>{
  const x=await fixture(t);const route="/api/accounts/default/check";
  assert.equal((await x.request(route,{})).code,401);await x.login();
  for(const headers of [{Origin:other},{"X-CSRF-Token":"wrong"},{Host:"wrong.example","X-Forwarded-Host":new URL(origin).host}]) assert.equal((await x.request(route,{},headers)).code,403);
  assert.equal((await x.request(route,{}, {"Content-Type":"text/plain"})).code,415);
  assert.equal((await x.request(route,"{")).code,400);
  assert.equal((await x.request("/api/accounts/default/session",{cookie:"x".repeat(65536)})).code,413);
  assert.deepEqual(x.calls,[]);
});
test("slow account body rechecks expired auth before callback",async t=>{
  let now=0;const x=await fixture(t,{clock:()=>now,sessionTtlMs:1000});const headers=await x.login();
  const response=await new Promise((resolve,reject)=>{
    const req=http.request({host:"127.0.0.1",port:x.server.address().port,path:"/api/accounts/default/check",method:"POST",headers:{Host:new URL(origin).host,Origin:origin,...headers,"Content-Type":"application/json","Content-Length":2}},res=>{res.resume();res.on("end",()=>resolve(res.statusCode));});
    req.on("error",reject);req.write("{");setTimeout(()=>{now=1001;req.end("}");},30);
  });assert.equal(response,401);assert.deepEqual(x.calls,[]);
});
test("multi account errors sanitized; legacy facade requires account; root allowlist restricted",async t=>{
  const x=await fixture(t);await x.login();
  for(const [code,status] of Object.entries({ACCOUNT_NOT_FOUND:409,ACCOUNT_REQUIRED:409,ACCOUNT_LIMIT:409,VM_ALREADY_MANAGED:409,VM_BINDING_IMMUTABLE:409,ACCOUNT_DISABLED:409,ACCOUNT_REMOVED:409,GLOBAL_PAUSED:409,REGISTRY_CORRUPT:503,INVALID_LABEL:400,UNKNOWN_SECRET_CODE:500})) {
    x.fail(code);const r=await x.request("/api/accounts/default/check",{});assert.equal(r.code,status);assert.deepEqual(r.json,{error:status===500?"REQUEST_FAILED":code});
  }
  for(const [route,body] of [["session",{cookie:"synthetic"}],["check",{}],["select-vm",{vmId:"vm",revision:1}],["finish",{}]]) assert.deepEqual((await x.request(`/api/${route}`,body)).json,{error:"ACCOUNT_REQUIRED"});
  for(const action of ["approve","observe","enable","archive"]) assert.equal((await x.request("/api/ops/control",{action})).code,400);
  for(const action of ["pause","resume"]) assert.equal((await x.request("/api/ops/control",{action})).code,200);
});
test("bounded authority-wide mutation budget includes unknown IDs; pause bypasses only ordinary budget",async t=>{
  const x=await fixture(t,{origin:undefined,origins:[origin,other]});await x.login();
  for(let i=0;i<60;i++) assert.equal((await x.request(`/api/accounts/${i.toString(16).padStart(32,"0")}/control`,{action:"observe"})).code,200);
  assert.equal((await x.request("/api/accounts/default/control",{action:"observe"})).code,429);
  assert.equal((await x.request("/api/accounts",{label:"new"})).code,429);
  assert.equal((await x.request("/api/ops/control",{action:"resume"})).code,429);
  assert.equal((await x.request("/api/accounts/default/control",{action:"pause"})).code,200);
  assert.equal((await x.request("/api/ops/control",{action:"pause"})).code,200);
  assert.equal((await x.request("/api/accounts/default/control",{action:"pause"},{"X-CSRF-Token":"bad"})).code,403);
  assert.equal((await x.request("/api/accounts")).code,200);
  await x.login(other);assert.equal((await x.request("/api/accounts/default/control",{action:"observe"},{},other)).code,200);
});
test("account writes cannot replay another authority session",async t=>{
  const x=await fixture(t,{origin:undefined,origins:[origin,other]});const a=await x.login(),b=await x.login(other);
  for(const [at,foreign] of [[origin,b],[other,a]]) {
    assert.equal((await x.request("/api/accounts/default/control",{action:"pause"},foreign,at)).code,401);
    assert.equal((await x.request("/api/accounts",undefined,foreign,at)).code,401);
  }
  assert.deepEqual(x.calls,[]);
});
test("account callback unknown prototype-like error codes remain sanitized",async t=>{
  const x=await fixture(t);await x.login();
  for(const code of ["constructor","toString","__proto__"]) {
    x.fail(code);const r=await x.request("/api/accounts/default/check",{});
    assert.equal(r.code,500);assert.deepEqual(r.json,{error:"REQUEST_FAILED"});
  }
});
