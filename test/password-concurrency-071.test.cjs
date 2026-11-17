"use strict";
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const crypto=require('node:crypto');
// Hold only a real scrypt completion callback, never fabricate its result.
// The HTTP server, KDF, sessions and filesystem remain real.
const original=crypto.scrypt;
let hold=null;
crypto.scrypt=function(...args){const cb=args.pop(), gate=hold && hold.password===args[0]?hold:null;if(gate)hold=null;
 return original(...args,(...result)=>{if(gate){gate.release=()=>cb(...result);gate.started();}else cb(...result);});};
const {fixture,payload,oldPassword,newPassword,origins}=require('./password-071-helper.cjs');
function gate(password){let started;const ready=new Promise(r=>started=r);const value={password,started,ready,release:null};hold=value;return value;}
test('071 real HTTP delayed login KDF cannot mint old-epoch session after durable rotation',async t=>{
 const x=await fixture(t),h=await x.login();const g=gate(oldPassword);
 const pending=x.request('/api/login',{password:oldPassword},{},origins[1]);await g.ready;
 const r=await x.request('/api/admin/password',payload(),h);g.release();const login=await pending;
 assert.equal(r.code,200);assert.equal(login.code,401);assert.equal(login.headers['set-cookie'],undefined);
 await x.login(origins[1],newPassword);
});
for(const phase of ['reauth','hash'])test(`071 delayed ${phase} cannot persist after session logout`,async t=>{
 const x=await fixture(t),h=await x.login(),before=fs.readFileSync(x.file,'utf8');
 const g=gate(phase==='reauth'?oldPassword:newPassword);
 const pending=x.request('/api/admin/password',payload(),h);await g.ready;
 assert.equal((await x.request('/api/logout',{},h)).code,200);g.release();
 assert.equal((await pending).code,401);assert.equal(fs.readFileSync(x.file,'utf8'),before);await x.login();
});
test('071 password verification preserves failure budget and does not mint a session',async t=>{
 const x=await fixture(t),h=await x.login();
 for(let i=0;i<4;i++)assert.equal((await x.request('/api/admin/password',payload({currentPassword:'wrong'}),h)).code,403);
 assert.equal((await x.request('/api/admin/password',payload(),h)).code,200);
 const next=await x.login(origins[1],newPassword);
 // Same authority/peer has four failures: correct reauth/rotation did not reset.
 assert.equal((await x.request('/api/login',{password:'wrong'})).code,401);
 assert.equal((await x.request('/api/login',{password:newPassword})).code,429);
 assert.equal((await x.request('/api/status',undefined,next,origins[1])).code,200);
});
test('071 password hashing participates in the shared two-KDF budget',async t=>{
 const x=await fixture(t),h=await x.login();const hash=gate(newPassword);
 const changing=x.request('/api/admin/password',payload(),h);await hash.ready;
 const loginGate=gate(oldPassword),login=x.request('/api/login',{password:oldPassword},{},origins[1]);await loginGate.ready;
 const third=await x.request('/api/login',{password:oldPassword});
 hash.release();const changed=await changing;loginGate.release();const late=await login;
 assert.equal(third.code,429);assert.equal(changed.code,200);assert.equal(late.code,401);
});
test('071 file fsync failure leaves old target intact and cleans private temp',async t=>{
 const x=await fixture(t),h=await x.login(),before=fs.readFileSync(x.file,'utf8');const sync=fs.fsyncSync;
 fs.fsyncSync=()=>{throw new Error('synthetic-fsync-failure');};t.after(()=>{fs.fsyncSync=sync;});
 const r=await x.request('/api/admin/password',payload(),h);fs.fsyncSync=sync;
 assert.equal(r.code,503);assert.equal(r.json.error,'ADMIN_AUTH_WRITE_FAILED');assert.equal(fs.readFileSync(x.file,'utf8'),before);assert.deepEqual(fs.readdirSync(x.dir),['admin-auth.json']);
 assert.equal((await x.request('/api/login',{password:oldPassword})).code,503);
});
