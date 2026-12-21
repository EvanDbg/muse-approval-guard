"use strict";
const test=require("node:test"), assert=require("node:assert/strict");
const path=require("node:path"),fs=require("node:fs"),os=require("node:os");
const {startService}=require("../src/service.cjs");
const {makeOnboardingCheck}=require("../src/provider.cjs");
const {parseConfig}=require("../src/config.cjs");
async function setup(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"wake-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const trace={calls:[],login:0,reads:0,fail:0,status:502,accepted:true,allowed:true};
  const check=makeOnboardingCheck({store:{state:{login:{}},save(){}},approvalStrategy:"upstream",
    http:async()=>({json:{vms:[{vm_id:"vm-a"},{vm_id:"vm-b"}]},cookies:[]}),
    connectImpl:async(vm,jar)=>{
      if(trace.fail>0){trace.fail--;jar.rotate(["hatch_sess=rotated-fixture; Path=/"]);
        throw Object.assign(new Error(),{code:"WS_OPEN",upgradeStatus:trace.status});}
      return {list:async()=>{trace.reads++;return {pending:[]};},close(){}};
    }});
  const s=await startService({dataDir:dir,secretsDir:dir,startPaused:true,
    config:parseConfig({mode:"observe",vms:[],approvalStrategy:"upstream"}),onboardingCheck:check,
    canWake:()=>trace.allowed, wakeDelay:async()=>{},
    providerOptions:{loginImpl:async(_cred,jar)=>{trace.login++;jar.rotate(["hatch_sess=new-login"]);}},
    museCli:{autoWake:async ctx=>{trace.calls.push([ctx.vmId,ctx.cookieValue]);return trace.accepted;}}});
  t.after(()=>s.stop());const o=s.onboarding;
  await new Promise(resolve=>setImmediate(resolve));
  async function select(vm="vm-a") {await o.save("fixture-cookie");const d=await o.check();return o.select(vm,d.revision);}
  await select();await o.check();await o.finish();trace.reads=0;
  return {s,trace,o,select};
}
for(const kind of ["password","cookie","web"])test(`wake a sleeping VM during ${kind} renewal and verify the list before finish`,async t=>{
  const {s,trace,o,select}=await setup(t);trace.fail=1;
  if(kind==="password")await s.loginWithCredentials({email:"user@example.test",password:"fixture-password",resume:false});
  if(kind==="cookie")await s.renewCookie({cookie:"replacement-cookie",resume:false});
  if(kind==="web"){const d=await select();await o.check(d.revision);await o.finish();}
  assert.equal(o.status().finished,true);assert.equal(o.status().paused,true);
  assert.deepEqual(trace.calls,[["vm-a","rotated-fixture"]]);assert.equal(trace.login,kind==="password"?1:0);assert.equal(trace.reads,1);
  assert.equal(s.ops().vmWake.result,"accepted");assert.equal(s.museContext().cookieValue,"rotated-fixture");
});
test("explicit validation rejects a stale selection and never wakes on manual checks, wrong VM, login errors, disabled or global pause",async t=>{
  const {s,trace,o,select}=await setup(t);trace.fail=20;
  let d=await select();await assert.rejects(o.check(d.revision-1),{code:"STALE_REVISION"});
  await o.check();d=await select("vm-b");await o.check(d.revision);
  trace.status=403;d=await select();await o.check(d.revision);trace.status=503;
  trace.allowed=false;d=await select();await o.check(d.revision);trace.allowed=true;
  await s.control("vm_wake_off");d=await select();await o.check(d.revision);
  assert.deepEqual(trace.calls,[]);assert.equal(o.status().finished,false);assert.equal(s.museContext().cookieValue,"fixture-cookie");
});
test("wake acceptance alone cannot finish or replace credentials and repeated errors respect cooldown",async t=>{
  const {s,trace,o,select}=await setup(t);trace.fail=10;trace.status=504;
  for(let i=0;i<2;i++){const d=await select();const result=await o.check(d.revision);assert.equal(result.vmChecked,false);}
  assert.equal(trace.calls.length,1);assert.equal(trace.reads,0);assert.equal(s.museContext().cookieValue,"fixture-cookie");
});
