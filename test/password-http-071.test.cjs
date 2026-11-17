"use strict";
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {fixture,payload,oldPassword,newPassword,origins}=require('./password-071-helper.cjs');
const {adminEnvironment}=require('../src/admin.cjs');
test('071 durable rotation invalidates every ingress session, survives restart and preserves worker state',async t=>{
 const x=await fixture(t), a=await x.login(), a2=await x.login(), b=await x.login(origins[1]);
 const before=fs.readFileSync(x.file,'utf8');
 assert.equal(adminEnvironment({MUSE_ADMIN_ENABLED:'true',MUSE_ADMIN_ORIGIN:origins[0],MUSE_ADMIN_AUTH_FILE:x.file}).authFile,x.file);
 const status=await x.request('/api/status',undefined,a);assert.equal(status.json.passwordChangeAvailable,true);assert.ok(!JSON.stringify(status.json).includes(x.file));
 const r=await x.request('/api/admin/password',payload(),a);
 assert.equal(r.code,200);assert.deepEqual(r.json,{ok:true,reauthenticate:true});assert.match(r.headers['set-cookie'][0],/Max-Age=0/);
 assert.notEqual(fs.readFileSync(x.file,'utf8'),before);assert.equal(fs.statSync(x.file).mode&0o777,0o600);
 assert.equal(fs.statSync(x.file).nlink,1);assert.deepEqual(fs.readdirSync(x.dir),['admin-auth.json']);
 for(const [h,o] of [[a,origins[0]],[a2,origins[0]],[b,origins[1]]])assert.equal((await x.request('/api/status',undefined,h,o)).code,401);
 for(const o of origins){assert.equal((await x.request('/api/login',{password:oldPassword},{},o)).code,401);await x.login(o,newPassword);}
 await x.restart();assert.equal((await x.request('/api/login',{password:oldPassword})).code,401);await x.login(origins[1],newPassword);
 assert.deepEqual(x.calls,[]);assert.ok(!fs.readFileSync(x.file,'utf8').includes(newPassword));
});
test('071 rejected requests never write: wrong, mismatch, invalid, same, extra, anonymous, origin and CSRF',async t=>{
 const x=await fixture(t),h=await x.login(),before=fs.readFileSync(x.file,'utf8');
 const cases=[
 [payload({currentPassword:'wrong'}),h,403,'CURRENT_PASSWORD_INVALID'],
 [payload({confirmPassword:'different'}),h,400,'PASSWORD_CONFIRM_MISMATCH'],
 [payload({newPassword:'short',confirmPassword:'short'}),h,400,'PASSWORD_INVALID'],
 [payload({newPassword:'😀'.repeat(11),confirmPassword:'😀'.repeat(11)}),h,400,'PASSWORD_INVALID'],
 [{currentPassword:oldPassword,newPassword},h,400,'BAD_REQUEST'],
 [payload({newPassword:'😀'.repeat(257),confirmPassword:'😀'.repeat(257)}),h,400,'PASSWORD_INVALID'],
 [payload({newPassword:oldPassword,confirmPassword:oldPassword}),h,400,'PASSWORD_UNCHANGED'],
 [payload({extra:true}),h,400,'BAD_REQUEST'],
 [payload(),{},401,'UNAUTHORIZED'],
 [payload(),{...h,'X-CSRF-Token':'bad'},403,'FORBIDDEN'],
 [payload(),{...h,Origin:origins[1]},403,'FORBIDDEN']];
 for(const [input,headers,code,error] of cases){const r=await x.request('/api/admin/password',input,headers);assert.equal(r.code,code,error);assert.deepEqual(r.json,{error});assert.equal(fs.readFileSync(x.file,'utf8'),before);}
 assert.deepEqual(x.calls,[]);
});
test('071 material-only embedding explicitly unavailable',async t=>{
 const x=await fixture(t,{authFile:undefined}),h=await x.login();
 assert.equal((await x.request('/api/status',undefined,h)).json.passwordChangeAvailable,false);
 const r=await x.request('/api/admin/password',payload(),h);assert.equal(r.code,503);assert.deepEqual(r.json,{error:'PASSWORD_CHANGE_UNAVAILABLE'});
});
test('071 concurrent rotation singleflight and delayed request bodies cannot act with old credentials',async t=>{
 const x=await fixture(t),h=await x.login();
 const slowLogin=x.request('/api/login',{password:oldPassword},{},origins[1],true);
 const slowWrite=x.request('/api/check',{},h,origins[0],true);
 const slowChange=x.request('/api/admin/password',payload(),h,origins[0],true);
 await new Promise(r=>setTimeout(r,30));
 const results=await Promise.all([x.request('/api/admin/password',payload(),h),x.request('/api/admin/password',payload(),h)]);
 slowLogin.finish();slowWrite.finish();slowChange.finish();
 const delayed=await Promise.all([slowLogin.response,slowWrite.response,slowChange.response]);
 assert.deepEqual(results.map(r=>r.code).sort(),[200,409]);assert.equal(results.find(r=>r.code===409).json.error,'PASSWORD_CHANGE_BUSY');
 for(const r of delayed)assert.equal(r.code,401);
 assert.deepEqual(x.calls,[]);await x.login(origins[0],newPassword);
});
test('071 Unicode codepoints and exact unnormalized whitespace survive rotation',async t=>{
 const x=await fixture(t),h=await x.login(),password='  '+ '😀'.repeat(10);
 const r=await x.request('/api/admin/password',payload({newPassword:password,confirmPassword:password}),h);assert.equal(r.code,200);
 await x.login(origins[1],password);assert.equal((await x.request('/api/login',{password:password.trim()})).code,401);
});
