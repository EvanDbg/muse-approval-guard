"use strict";
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const {createAdmin} = require('../src/admin.cjs');
const {hashPassword} = require('../src/admin-auth.cjs');
const origins = ['https://private.example:8444', 'https://public.example'];
const oldPassword = 'synthetic-old-password-071', newPassword = 'synthetic-new-password-071';
let cached;
async function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm71-'));
  const file = path.join(dir, 'admin-auth.json');
  const material = cached ||= await hashPassword(oldPassword);
  fs.writeFileSync(file, JSON.stringify(material), {mode:0o600});
  const calls = [];
  const config = {origins, auth:material, authFile:file, port:0,
    controller:{status:()=>({mode:'observe',paused:true}), check:async()=>{calls.push('check');return {}; }},
    operations:{snapshot:()=>({}),control:async action=>{calls.push(action);return {}; }}, ...options};
  let server = await createAdmin(config);
  t.after(async()=>{await server.stop();fs.chmodSync(dir,0o700);fs.rmSync(dir,{recursive:true,force:true});});
  function request(route, input, headers = {}, origin = origins[0], delayed = false) {
    const raw = input === undefined ? undefined : JSON.stringify(input);
    let req;
    const response = new Promise((resolve,reject)=>{
      req = http.request({host:'127.0.0.1',port:server.address().port,path:route,method:raw === undefined?'GET':'POST',headers:{Host:new URL(origin).host,Origin:origin,...(raw === undefined?{}:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(raw)}),...headers}},res=>{
        let text='';res.on('data',b=>text+=b);res.on('end',()=>resolve({code:res.statusCode,json:JSON.parse(text),headers:res.headers}));
      });req.on('error',reject);
      if(delayed) {req.flushHeaders();req.write(raw.slice(0,1));} else req.end(raw);
    });
    return delayed ? {response,finish:()=>req.end(raw.slice(1))} : response;
  }
  async function login(origin=origins[0], password=oldPassword) {
    const r=await request('/api/login',{password},{},origin);assert.equal(r.code,200);
    const Cookie=r.headers['set-cookie'][0].split(';')[0];
    const s=await request('/api/status',undefined,{Cookie},origin);
    return {Cookie,'X-CSRF-Token':s.json.csrfToken};
  }
  return {dir,file,material,calls,request,login,config,
    restart:async()=>{await server.stop();server=await createAdmin({...config,auth:JSON.parse(fs.readFileSync(file))});}};
}
const payload = (overrides={})=>({currentPassword:oldPassword,newPassword,confirmPassword:newPassword,...overrides});
module.exports={fixture,payload,oldPassword,newPassword,origins};
