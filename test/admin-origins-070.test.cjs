"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const net = require("node:net");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createAdmin, adminEnvironment } = require("../src/admin.cjs");
const { AdminAuth, hashPassword } = require("../src/admin-auth.cjs");
const origins = ["https://private.example:8444", "https://public.example"];
const password = "synthetic-only-admin-070";
let material;
async function fixture(t, options = {}) {
  material ||= await hashPassword(password);
  const calls = [];
  const server = await createAdmin({ origins, auth: material, port: 0,
    controller: { status: () => ({ready:true}), check: async () => { calls.push("check"); return {}; } }, ...options });
  t.after(() => server.stop());
  const request = (origin, route, body, headers = {}) => new Promise((resolve,reject) => {
    const raw = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({host:"127.0.0.1",port:server.address().port,path:route,method:raw === undefined ? "GET":"POST",
      headers:{Host:new URL(origin).host,Origin:origin,...(raw === undefined ? {} : {"Content-Type":"application/json","Content-Length":Buffer.byteLength(raw)}),...headers}}, res => {
      let text=""; res.on("data",b=>text+=b);res.on("end",()=>resolve({code:res.statusCode,headers:res.headers,json:JSON.parse(text)}));
    });req.on("error",reject);req.end(raw);
  });
  async function login(origin) {
    const r=await request(origin,"/api/login",{password});assert.equal(r.code,200);
    const Cookie=r.headers["set-cookie"][0].split(";")[0];
    const s=await request(origin,"/api/status",undefined,{Cookie});
    return {Cookie,"X-CSRF-Token":s.json.csrfToken};
  }
  return {server,request,login,calls};
}
test("exact bounded HTTPS origin config and JSON environment retain old compatibility", async t => {
  material ||= await hashPassword(password);
  for (const options of [ {origins:[]}, {origins:origins.concat(origins)}, {origins:Array.from({length:5},(_,i)=>`https://a${i}.example`)},
    {origins:"https://public.example"}, {origins:["http://public.example"]}, {origins:[origins[0]+"/"]},
    {origins:["https://u:p@public.example"]}, {origins:["https://public.example?q=x"]}, {origins:["https://public.example#x"]},
    {origins:["https://*.example"]}, {origin:origins[0],origins}, {origins:[null]} ]) {
    await assert.rejects(createAdmin({...options,auth:material,port:0}).then(server => { t.after(()=>server.stop()); return server; }),{code:"ADMIN_CONFIG_INVALID"});
  }
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"origins-070-"));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,"auth.json");fs.writeFileSync(file,JSON.stringify(material),{mode:0o600});
  const env={MUSE_ADMIN_ENABLED:"true",MUSE_ADMIN_AUTH_FILE:file,MUSE_ADMIN_ORIGINS:JSON.stringify(origins)};
  assert.deepEqual(adminEnvironment(env).origins,origins);
  assert.equal(adminEnvironment({...env,MUSE_ADMIN_ORIGINS:undefined,MUSE_ADMIN_ORIGIN:origins[0]}).origin,origins[0]);
  for(const value of ["not-json","{}","[]",JSON.stringify(["http://bad.example"])])
    assert.throws(()=>adminEnvironment({...env,MUSE_ADMIN_ORIGINS:value,MUSE_ADMIN_AUTH_FILE:"/not-read-invalid-config"}),{code:"ADMIN_CONFIG_INVALID"});
  assert.throws(()=>adminEnvironment({...env,MUSE_ADMIN_ORIGIN:origins[0]}),{code:"ADMIN_CONFIG_INVALID"});
  assert.deepEqual(JSON.parse(fs.readFileSync(file)),material);
});
for(const attacked of origins) test(`login failure budget isolated from ${attacked} in actual TCP`,async t=>{
  const x=await fixture(t);const other=origins.find(o=>o!==attacked);
  for(let i=0;i<5;i++) assert.equal((await x.request(attacked,"/api/login",{password:"incorrect"},{"X-Forwarded-Host":new URL(other).host,"X-Forwarded-For":`192.0.2.${i}`,Forwarded:`host=${new URL(other).host};proto=https`})).code,401);
  assert.equal((await x.request(attacked,"/api/login",{password})).code,429);
  await x.login(other);
  assert.equal((await x.request(other,"/api/login",{password},{Host:"evil.example","X-Forwarded-Host":new URL(other).host})).code,403);
});
test("sessions, writes and supplied Origin must match actual authority",async t=>{
  const x=await fixture(t); const a=await x.login(origins[0]),b=await x.login(origins[1]);
  for(const [o,own,foreign] of [[origins[0],a,b],[origins[1],b,a]]) {
    assert.equal((await x.request(o,"/api/status",undefined,foreign)).code,401);
    assert.equal((await x.request(o,"/api/check",{},foreign)).code,401);
    assert.equal((await x.request(o,"/api/check",{}, {...own,Origin:origins.find(v=>v!==o)})).code,403);
    assert.equal((await x.request(o,"/api/status",undefined,{...own,Origin:"https://evil.example"})).code,403);
    assert.equal((await x.request(o,"/api/check",{},own)).code,200);
  }
  assert.deepEqual(x.calls,["check","check"]);
  const r=await x.request(origins[0],"/api/login",{password});
  assert.match(r.headers["set-cookie"][0],/^__Host-muse_admin=[a-f0-9]{64}; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=31536000$/);
});
test("duplicate Host and Origin rejected using raw TCP headers",async t=>{
  const x=await fixture(t);
  for(const duplicate of [`Host: ${new URL(origins[0]).host}`,`Origin: ${origins[0]}`]) {
    const response=await new Promise((resolve,reject)=>{
      const socket=net.connect(x.server.address().port,"127.0.0.1",()=>socket.write(`GET /api/status HTTP/1.1\r\nHost: ${new URL(origins[0]).host}\r\nOrigin: ${origins[0]}\r\n${duplicate}\r\nConnection: close\r\n\r\n`));
      let raw="";socket.on("data",b=>raw+=b);socket.on("end",()=>resolve(raw));socket.on("error",reject);
    });assert.match(response,/^HTTP\/1\.1 403 /);
  }
});
test("authority auth instances share one scrypt concurrency limit",async()=>{
  material ||= await hashPassword(password);
  const limiter={inflight:0};const a=new AdminAuth(material,{limiter}),b=new AdminAuth(material,{limiter});
  const pending=[a.login(password,"one"),b.login(password,"two")];
  await assert.rejects(a.login(password,"three"),{code:"RATE_LIMIT"});
  await Promise.all(pending);assert.equal(limiter.inflight,0);
});
for(const attacked of origins) test(`global failure budget isolated from ${attacked} over TCP`,async t=>{
  const x=await fixture(t),other=origins.find(o=>o!==attacked);
  for(let group=0;group<5;group++) {
    for(let i=0;i<4;i++) assert.equal((await x.request(attacked,"/api/login",{password:"wrong"})).code,401);
    // Successful login resets per-peer failures, not authority-global failures.
    if(group<4) await x.login(attacked);
  }
  assert.equal((await x.request(attacked,"/api/login",{password})).code,429);
  await x.login(other);
});
