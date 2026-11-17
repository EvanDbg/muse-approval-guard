"use strict";
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {fixture,payload,origins,oldPassword}=require('./password-071-helper.cjs');
for(const kind of ['directory-read-only','file-read-only','symlink','hardlink','missing','expected-current'])test(`071 fail-closed real filesystem ${kind}`,async t=>{
 assert.notEqual(process.getuid(),0,'permission proof must run non-root');
 const x=await fixture(t),h=await x.login(),b=await x.login(origins[1]);const before=fs.readFileSync(x.file,'utf8');
 let target=x.file;
 if(kind==='directory-read-only')fs.chmodSync(x.dir,0o500);
 if(kind==='file-read-only')fs.chmodSync(x.file,0o400);
 if(kind==='symlink'){target=path.join(x.dir,'real.json');fs.renameSync(x.file,target);fs.symlinkSync(target,x.file);}
 if(kind==='hardlink'){target=path.join(x.dir,'link.json');fs.linkSync(x.file,target);}
 if(kind==='missing')fs.unlinkSync(x.file);
 if(kind==='expected-current')fs.writeFileSync(x.file,JSON.stringify({...x.material,salt:'f'.repeat(64)}));
 const expected=kind==='expected-current'?fs.readFileSync(x.file,'utf8'):before;
 const r=await x.request('/api/admin/password',payload(),h);assert.equal(r.code,503);assert.deepEqual(r.json,{error:'ADMIN_AUTH_WRITE_FAILED'});
 if(kind!=='missing')assert.equal(fs.readFileSync(target,'utf8'),expected);else assert.equal(fs.existsSync(x.file),false);
 assert.equal((await x.request('/api/status',undefined,h)).code,401);assert.equal((await x.request('/api/status',undefined,b,origins[1])).code,401);
 assert.equal((await x.request('/api/login',{password:oldPassword})).code,503);
 fs.chmodSync(x.dir,0o700);
 assert.ok(fs.readdirSync(x.dir).every(n=>!n.includes('.tmp')));
 assert.deepEqual(x.calls,[]);
});
test('071 post-rename fsync failure never reports success or permits old memory auth',async t=>{
 const x=await fixture(t),h=await x.login();const before=fs.readFileSync(x.file,'utf8');
 const original=fs.fsyncSync;
 fs.fsyncSync=function(fd){if(fs.fstatSync(fd).isDirectory())throw Object.assign(new Error('secret path must not escape'),{code:'EIO'});return original(fd);};
 t.after(()=>{fs.fsyncSync=original;});
 const r=await x.request('/api/admin/password',payload(),h);
 fs.fsyncSync=original;
 assert.equal(r.code,503);assert.deepEqual(r.json,{error:'ADMIN_AUTH_WRITE_FAILED'});
 assert.notEqual(fs.readFileSync(x.file,'utf8'),before);
 assert.equal((await x.request('/api/status',undefined,h)).code,401);
 assert.equal((await x.request('/api/login',{password:oldPassword})).code,503);
 assert.deepEqual(fs.readdirSync(x.dir),['admin-auth.json']);
});
