"use strict";
const {test}=require("node:test"), assert=require("node:assert/strict"), fs=require("node:fs"), path=require("node:path");
const {Session}=require("../src/session.cjs"), {Cookies,fault,readJSON}=require("../src/state.cjs");
const {connect,mintToken,httpJSON}=require("../src/transport.cjs");
const {parseConfig}=require("../src/config.cjs");
const {directory,config,service,until,syntheticCookie,Store,deferred,atomicJSON}=require("./fixtures/core-060.cjs");
test("060 touch config defaults off and enforces interval and booleans",()=>{
  const c=parseConfig({});assert.equal(c.sessionTouchEnabled,false);assert.equal(c.sessionTouchIntervalMs,300000);
  for(const v of [59999,86400001,1.5,"300000",null]) assert.throws(()=>parseConfig({sessionTouchIntervalMs:v}),{code:"CONFIG_INVALID"});
  for(const v of [60000,86400000]) assert.equal(parseConfig({sessionTouchIntervalMs:v}).sessionTouchIntervalMs,v);
  assert.throws(()=>parseConfig({sessionTouchEnabled:"true"}),{code:"CONFIG_INVALID"});
});
test("060 shared token mint preserves HTTP metadata and rotation before a failed WS",async t=>{
  const dir=directory(t);syntheticCookie(dir);const store=new Store(dir);let now=10,websockets=0;
  const session=new Session({dataDir:dir,store,config:config(),clock:()=>now}), jar=session.cookies(new Cookies(dir));
  const http=async(url,o)=>{
    assert.equal(url,"https://muse.ai/api/hatch/token");assert.equal(o.method,"POST");assert.equal(o.headers.Cookie,"hatch_sess=synthetic-cookie-060");
    assert.equal(o.headers.Origin,"https://muse.ai");assert.equal(o.headers.Referer,"https://muse.ai/");
    assert.deepEqual([o.headers["Sec-Fetch-Dest"],o.headers["Sec-Fetch-Mode"],o.headers["Sec-Fetch-Site"]],["empty","cors","same-origin"]);
    assert.deepEqual(JSON.parse(o.body),{vmAddress:"https://vm-a.metaaivm.com/",vmName:"vm-a"});
    return {json:{token:"synthetic-token"},cookies:["hatch_sess=rotated-synthetic; Path=/"]};
  };
  class BrokenWS { constructor(){websockets++;assert.equal(new Cookies(dir).header(),"hatch_sess=rotated-synthetic");assert.equal(readJSON(path.join(dir,"session-state.json")).lastTokenMint,10);throw fault("WS_OPEN");} }
  await assert.rejects(connect({id:"vm-a"},jar,100,{http,WebSocket:BrokenWS}),{code:"WS_OPEN"});
  assert.equal(websockets,1);assert.equal(session.status().lastCookieRotation,10);
  now=20;jar.rotate(["hatch_sess=rotated-synthetic"]);assert.equal(session.status().lastCookieRotation,10);
  jar.rotate(["hatch_sess="]);assert.equal(session.status().lastCookieRotation,20);assert.throws(()=>new Cookies(dir).header(),{code:"NO_SESSION"});
  assert.equal(fs.statSync(path.join(dir,"session-state.json")).mode&0o777,0o600);
  assert.equal(JSON.stringify(session.status()).includes("synthetic"),false);
});
test("060 real httpJSON wrapper processes identical cookie headers once per successful mint",async t=>{
  const dir=directory(t);syntheticCookie(dir);const session=new Session({dataDir:dir,store:new Store(dir),config:config()});
  const jar=session.cookies(new Cookies(dir));let rotations=0,requests=0,mints=0;
  const cookies={header:()=>jar.header(),rotate:sets=>{rotations++;jar.rotate(sets);},onTokenMint:()=>{mints++;jar.onTokenMint();}};
  const http=(u,o,ms)=>httpJSON(u,o,ms,async()=>{requests++;return {ok:true,status:200,headers:{getSetCookie:()=>["hatch_sess=synthetic-cookie-060"]},text:async()=>'{"token":"synthetic-token"}'};});
  for(let i=1;i<=2;i++) {
    assert.equal((await mintToken({id:"vm-a"},cookies,100,{http})).token,"synthetic-token");
    assert.equal(rotations,i,"one callback per response, even when cookie value is unchanged");
  }
  assert.equal(requests,2);assert.equal(mints,2);assert.equal(session.status().lastCookieRotation,null);
});
test("060 cookies-only injected adapter still rotates once before token metric",async()=>{
  const events=[];
  await mintToken({id:"vm-a"},{header:()=>"hatch_sess=synthetic",rotate:sets=>events.push(sets),onTokenMint:()=>events.push("mint")},100,{
    http:async()=>({json:{token:"synthetic-token"},cookies:["hatch_sess=synthetic"]}),
  });
  assert.deepEqual(events,[["hatch_sess=synthetic"],"mint"]);
});
for(const [body,code] of [["not-json synthetic-private-body","HTTP_SCHEMA"],['{"token":null}',"TOKEN_SCHEMA"]])
  test(`060 real HTTP 200 ${code} preserves single rotation and never opens WS`,async t=>{
    const dir=directory(t);syntheticCookie(dir);const session=new Session({dataDir:dir,store:new Store(dir),config:config()});
    const jar=session.cookies(new Cookies(dir));let rotations=0,requests=0,sockets=0;
    await assert.rejects(connect({id:"vm-a"},{...jar,rotate:sets=>{rotations++;jar.rotate(sets);}},100,{
      http:(u,o,ms)=>httpJSON(u,o,ms,async()=>{requests++;return {ok:true,status:200,headers:{getSetCookie:()=>["hatch_sess=body-failure-rotated"]},text:async()=>body};}),
      WebSocket:class {constructor(){sockets++;throw fault("WS_OPEN");}},
    }),{code,message:code});
    assert.equal(rotations,1);assert.equal(requests,1);assert.equal(sockets,0);
    assert.equal(new Cookies(dir).header(),"hatch_sess=body-failure-rotated");assert.equal(session.status().lastTokenMint,null);
  });
for(const sets of [["hatch_sess="],["hatch_sess=synthetic-cookie-060; Max-Age=0"],["hatch_sess=synthetic-cookie-060; Expires=Thu, 01 Jan 1970 00:00:00 GMT"]])
  test(`060 HTTP 403 invalid body deletion ${sets[0]} prevents old-cookie reuse or login`,async t=>{
    const {makeProvider}=require("../src/provider.cjs");const dir=directory(t);syntheticCookie(dir);const store=new Store(dir);
    const session=new Session({dataDir:dir,store,config:config()});let requests=0,sockets=0,logins=0,rotations=0;
    const provider=makeProvider({dataDir:dir,secretsDir:dir,store,session,config:config({autoLogin:false}),loginImpl:async()=>{logins++;},
      connectImpl:(vm,jar,ms)=>connect(vm,{...jar,rotate:sets=>{rotations++;jar.rotate(sets);}},ms,{
        http:(u,o,ms)=>httpJSON(u,o,ms,async()=>{requests++;assert.equal(o.headers.Cookie,"hatch_sess=synthetic-cookie-060");return {ok:false,status:403,headers:{getSetCookie:()=>sets},text:async()=>"not-json synthetic-private-body"};}),
        WebSocket:class {constructor(){sockets++;throw fault("WS_OPEN");}},
      }),
    });
    await assert.rejects(provider({id:"vm-a"},{allowLogin:true}),{code:"HTTP_403",message:"HTTP_403"});
    assert.throws(()=>new Cookies(dir).header(),{code:"NO_SESSION"});
    await assert.rejects(provider({id:"vm-a"},{allowLogin:true}),{code:"NO_SESSION"});
    assert.deepEqual([requests,rotations,sockets,logins],[1,1,0,0]);assert.equal(session.status().lastTokenMint,null);
  });
for(const status of [200,403]) for(const targetName of ["cookies.json","session-state.json"])
  test(`060 HTTP ${status} ${targetName} persistence failure wins over status and latches service`,async t=>{
    const dir=directory(t);syntheticCookie(dir);let requests=0,sockets=0,logins=0;
    const f=await service(t,{dataDir:dir,start:{clientFactory:undefined,providerOptions:{
      loginImpl:async()=>{logins++;},
      connectImpl:(vm,jar,ms)=>connect(vm,jar,ms,{
        http:(u,o,ms)=>httpJSON(u,o,ms,async()=>{
          requests++;const target=path.join(dir,targetName);fs.renameSync(target,target+".backup");fs.mkdirSync(target);
          return {ok:status===200,status,headers:{getSetCookie:()=>["hatch_sess=storage-rotated"]},text:async()=>'{"token":"synthetic-token"}'};
        }),
        WebSocket:class {constructor(){sockets++;throw fault("WS_OPEN");}},
      }),
    }}});
    await until(()=>!f.instance.status().busy);
    assert.equal(f.instance.status().reason,"STATE_WRITE_FAILED");assert.equal(f.instance.status().paused,true);
    assert.equal(f.instance.status().login.terminal,null,"storage fault must not become HTTP_403 terminal");
    const target=path.join(dir,targetName);fs.rmdirSync(target);fs.renameSync(target+".backup",target);
    await assert.rejects(f.instance.control("resume"),{code:"STATE_WRITE_FAILED"});
    await assert.rejects(f.instance.control("check"),{code:"STATE_WRITE_FAILED"});
    await f.scheduler.tick();assert.deepEqual([requests,sockets,logins],[1,0,0]);
    if(targetName==="session-state.json") assert.equal(new Cookies(dir).header(),"hatch_sess=storage-rotated");
  });
test("060 provider service wiring records rotation before later connection failure",async t=>{
  const dir=directory(t);syntheticCookie(dir);
  const f=await service(t,{dataDir:dir,start:{clientFactory:undefined,providerOptions:{
    connectImpl:(vm,jar,ms)=>connect(vm,jar,ms,{http:async()=>({json:{token:"synthetic-token"},cookies:["hatch_sess=provider-rotated"]}),WebSocket:class {constructor(){throw fault("WS_OPEN");}}}),
    loginImpl:async()=>assert.fail("no login permitted"),
  }}});await until(()=>!f.instance.status().busy);
  assert.equal(new Cookies(dir).header(),"hatch_sess=provider-rotated");assert.ok(f.instance.ops().session.lastTokenMint);assert.ok(f.instance.ops().session.lastCookieRotation);
  assert.equal(f.instance.status().login.otpUncertain,false);assert.notEqual(f.instance.status().upstream,"healthy");
});
test("060 onboarding check persists and observes rotation before WS failure",async t=>{
  const {Onboarding}=require("../src/onboarding.cjs"),{makeOnboardingCheck}=require("../src/provider.cjs");
  const dir=directory(t),store=new Store(dir);store.state.paused=true;store.save();
  const c=config({mode:"observe"}),session=new Session({dataDir:dir,store,config:c});
  const controller=new Onboarding({dataDir:dir,store,config:c,check:makeOnboardingCheck({store,session,approvalStrategy:"upstream",http:async()=>({json:{vms:[{id:"vm-a"}]},cookies:[]}),
    connectImpl:async(vm,jar)=>{jar.rotate(["hatch_sess=onboarding-rotated"]);assert.equal(readJSON(path.join(dir,"onboarding.json")).draft.cookie,"onboarding-rotated");throw fault("WS_OPEN");}})});
  await controller.save("synthetic-onboarding");await controller.check();await controller.select("vm-a",controller.status().revision);await controller.check();
  assert.equal(controller.status().connection,"error");assert.equal(readJSON(path.join(dir,"onboarding.json")).draft.cookie,"onboarding-rotated");assert.ok(session.status().lastCookieRotation);
});
test("060 nonempty deletion attributes share active and legacy cookie semantics",async t=>{
  const dir=directory(t);syntheticCookie(dir);const jar=new Cookies(dir);jar.rotate(["hatch_sess=synthetic-cookie-060; Max-Age=0"]);assert.throws(()=>jar.header(),{code:"NO_SESSION"});
  jar.rotate(["hatch_sess=synthetic-cookie-060"]);jar.rotate(["hatch_sess=synthetic-cookie-060; Expires=Thu, 01 Jan 1970 00:00:00 GMT"]);assert.throws(()=>jar.header(),{code:"NO_SESSION"});
});
test("060 failed HTTP status still persists rotated cookies without WS or login",async t=>{
  const dir=directory(t);syntheticCookie(dir);const store=new Store(dir), session=new Session({dataDir:dir,store,config:config()});
  const fetchImpl=async()=>({ok:false,status:403,headers:{getSetCookie:()=>["hatch_sess=new-on-403"]},text:async()=>'{"token":"not-success"}'});
  await assert.rejects(mintToken({id:"vm-a"},session.cookies(new Cookies(dir)),100,{http:(u,o,ms)=>httpJSON(u,o,ms,fetchImpl)}),{code:"HTTP_403"});
  assert.equal(new Cookies(dir).header(),"hatch_sess=new-on-403");assert.equal(session.status().lastTokenMint,null);assert.ok(session.status().lastCookieRotation);
});
test("060 session metric persistence failure after rotation cannot roll back cookie and closes gate",async t=>{
  const dir=directory(t);syntheticCookie(dir);const store=new Store(dir);let latched=0;
  const session=new Session({dataDir:dir,store,config:config(),onStorageFault:()=>latched++});
  const target=path.join(dir,"session-state.json");fs.unlinkSync(target);fs.mkdirSync(target);
  assert.throws(()=>session.cookies(new Cookies(dir)).rotate(["hatch_sess=new-durable"]),{code:"STATE_WRITE_FAILED"});
  assert.equal(new Cookies(dir).header(),"hatch_sess=new-durable");assert.ok(latched);assert.equal(session.failed,true);
});
test("060 healthy cached worker still gets periodic touch without replacement/OTP and no catch-up burst",async t=>{
  let minted=0;
  const f=await service(t,{config:{sessionTouchEnabled:true,sessionTouchIntervalMs:60000},start:{sessionOptions:{mint:async(vm,jar)=>{minted++;jar.onTokenMint();jar.rotate(["hatch_sess=rotated-timer"]);}}}});
  syntheticCookie(f.dir);await until(()=>!f.instance.status().busy);assert.equal(f.instance.status().upstream,"healthy");
  await f.scheduler.tick();const due=f.instance.ops().session.nextTouchAt;assert.equal(due,f.clockState.now+60000);
  f.clockState.now=due+600000;await f.scheduler.tick();assert.equal(minted,1);assert.equal(f.connections(),1);assert.equal(f.closes(),0);
  await f.scheduler.tick();assert.equal(minted,1);assert.equal(f.instance.ops().session.nextTouchAt,f.clockState.now+60000);
  await f.instance.control("pause");f.clockState.now+=600000;await f.scheduler.tick();assert.equal(minted,1);assert.equal(f.instance.ops().session.nextTouchAt,null);
  await f.instance.control("check");assert.equal(minted,1);
  await f.instance.control("resume");await f.scheduler.tick();assert.equal(minted,1);
  await f.instance.stop();assert.equal(f.scheduler.size(),0);await f.scheduler.tick();assert.equal(minted,1);
});
for(const code of ["HTTP_401","HTTP_403","HTTP_429","RATE_LIMIT"]) test(`060 touch ${code} persists breaker until explicit paused reset`,async t=>{
  let minted=0;
  const f=await service(t,{config:{sessionTouchEnabled:true,sessionTouchIntervalMs:60000},start:{sessionOptions:{mint:async()=>{minted++;throw fault(code);}}}});
  syntheticCookie(f.dir);await until(()=>!f.instance.status().busy);await f.scheduler.tick();f.clockState.now+=60000;await f.scheduler.tick();
  assert.equal(f.instance.status().login.terminal,code);assert.equal(new Store(f.dir).state.login.terminal,code);
  f.clockState.now+=1000000;await f.scheduler.tick();assert.equal(minted,1);
  await assert.rejects(f.instance.control("resume"),{code:"LOGIN_TERMINAL"});
  await f.instance.control("pause");await f.instance.control("reset-login-breaker");assert.equal(f.instance.status().paused,true);assert.equal(f.instance.status().login.terminal,null);
});
test("060 network touch failures back off and never erase a rotated cookie",async t=>{
  const dir=directory(t);syntheticCookie(dir);const store=new Store(dir);let now=100;
  const session=new Session({dataDir:dir,store,config:config({sessionTouchEnabled:true,sessionTouchIntervalMs:60000}),clock:()=>now,mint:async(vm,jar)=>{jar.rotate(["hatch_sess=network-rotated"]);throw fault("HTTP_NETWORK");}});
  await assert.rejects(session.touch({id:"vm-a"},new Cookies(dir)));assert.equal(session.status().nextTouchAt,60100);
  now=60100;await assert.rejects(session.touch({id:"vm-a"},new Cookies(dir)));assert.equal(session.status().nextTouchAt,180100);
  assert.equal(new Cookies(dir).header(),"hatch_sess=network-rotated");assert.equal(store.state.login.terminal,null);
});
test("060 poll gate delays touch; pause during minted request prevents next interval",async t=>{
  const hold=deferred(),entered=deferred();let minted=0;t.after(()=>hold.resolve());
  const f=await service(t,{client:{list:async()=>{entered.resolve();await hold.promise;return {pending:[]};}},config:{sessionTouchEnabled:true,sessionTouchIntervalMs:60000},start:{sessionOptions:{mint:async()=>minted++}}});
  await entered.promise;syntheticCookie(f.dir);await f.scheduler.tick();f.clockState.now+=60000;await f.scheduler.tick();assert.equal(minted,0);
  await f.instance.control("pause");hold.resolve();await until(()=>!f.instance.status().busy);await f.scheduler.tick();assert.equal(minted,0);
});
