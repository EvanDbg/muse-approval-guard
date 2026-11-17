"use strict";
// DOM/event boundary tests, not layout or real HTTP evidence (see password-http).
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {createApp}=require('../public/app.js');
const secretIDs=['current-password','new-password','confirm-password'];
const status=()=>({csrfToken:'synthetic-csrf',passwordChangeAvailable:true,mode:'observe',paused:true});
const ops=()=>({version:'0.6.0',status:{mode:'observe',paused:true,login:{}},policy:{},session:{},capacity:{},notifications:{},pending:[],history:[]});
const response=(json,code=200)=>({ok:code<400,status:code,json:async()=>json});
const deferred=()=>{let resolve;return {promise:new Promise(r=>{resolve=r;}),resolve:(r)=>resolve(r)};};
function setup(handler) {
 const html=fs.readFileSync(path.join(__dirname,'../public/index.html'),'utf8');
 class Element{constructor(){this.value='';this.textContent='';this.children=[];this.hidden=false;this.disabled=false;this.listeners={};this.files=[];}addEventListener(k,f){this.listeners[k]=f;}replaceChildren(...c){this.children=c;this.value='';}append(...c){this.children.push(...c);}focus(){}}
 const nodes=new Map([...html.matchAll(/id="([^"]+)"/g)].map(m=>[m[1],new Element()]));
 const doc={hidden:false,getElementById:id=>nodes.get(id)||null,createElement:()=>new Element(),addEventListener(){}};
 const calls=[];const app=createApp(doc,async(url,options)=>{calls.push({url,options});return handler?handler(url,options):response({ok:true,reauthenticate:true});});
 app.render(status());app.renderOps(ops());
 return {app,calls,el:id=>nodes.get(id),click(id){const n=nodes.get(id);assert.ok(n,`missing ${id}`);assert.equal(n.disabled,false,`${id} disabled`);assert.equal(typeof n.listeners.click,'function',`${id} handler`);return n.listeners.click();},fill(){for(const id of secretIDs){assert.ok(nodes.has(id),`missing ${id}`);nodes.get(id).value=id==='current-password'?'synthetic-current':'synthetic-next-password';}},clear(){for(const id of secretIDs)assert.equal(nodes.get(id).value,'',id);}};
}
test('071 global password form uses safe metadata and is unavailable without capability',()=>{
 const f=setup();assert.ok(f.el('change-password'));assert.equal(f.el('change-password').hidden,false);
 f.app.render({...status(),passwordChangeAvailable:false});assert.equal(f.el('change-password').hidden,true);
 const html=fs.readFileSync(path.join(__dirname,'../public/index.html'),'utf8');
 for(const id of secretIDs)assert.match(html,new RegExp(`id="${id}"[^>]*type="password"[^>]*autocomplete="${id==='current-password'?'current-password':'new-password'}"`));
 assert.match(html,/12.*Unicode/);assert.match(html,/1024.*字节/);assert.match(html,/不会.*明文/);assert.match(html,/自行保管/);assert.match(html,/初始.*密码文件.*不会/);
});
test('071 cancel clears all fields; success returns to login without echo or storage',async()=>{
 const f=setup();await f.click('change-password');f.fill();await f.click('cancel-password');f.clear();assert.equal(f.el('password-change-panel').hidden,true);
 await f.click('change-password');f.fill();await f.click('save-password');f.clear();assert.equal(f.app.state(),null);assert.match(f.el('message').textContent,/重新登录/);
 assert.equal(f.calls.length,1);assert.equal(f.calls[0].url,'/api/admin/password');assert.equal(f.calls[0].options.headers['X-CSRF-Token'],'synthetic-csrf');
 assert.deepEqual(Object.keys(JSON.parse(f.calls[0].options.body)).sort(),['confirmPassword','currentPassword','newPassword']);
});
for(const code of [400,403,401,503])test(`071 failed attempt ${code} clears secrets and only allowlists errors`,async()=>{
 const f=setup(()=>response({error:code===401?'UNAUTHORIZED':'synthetic-private-path'},code));await f.click('change-password');f.fill();await f.click('save-password');f.clear();
 assert.ok(!f.el('password-message').textContent.includes('synthetic-private-path'));if(code===401)assert.equal(f.app.state(),null);
});
test('071 password singleflight never blocks emergency pause or logout; stale success cannot log out new auth',async()=>{
 const wait=deferred();const f=setup((url)=>url==='/api/admin/password'?wait.promise:response(url==='/api/ops/control'?{ok:true,ops:ops()}:{ok:true}));
 await f.click('change-password');f.fill();const pending=f.click('save-password');f.clear();
 assert.equal(f.el('save-password').disabled,true);assert.equal(f.el('logout').disabled,false);
 await f.click('ops-pause');assert.ok(f.calls.some(c=>c.url==='/api/ops/control'));
 await f.click('logout');assert.equal(f.app.state(),null);
 f.app.render(status());f.app.renderOps(ops());await f.click('change-password');f.fill();
 wait.resolve(response({ok:true,reauthenticate:true}));await pending;
 assert.ok(f.app.state());assert.equal(f.el('new-password').value,'synthetic-next-password');assert.equal(f.el('password-change-panel').hidden,false);
});
test('071 late body and old finally cannot wipe a newer password flight',async()=>{
 const body=deferred(),next=deferred();let count=0;
 const f=setup(()=>++count===1?{ok:true,status:200,json:()=>body.promise}:next.promise);
 await f.click('change-password');f.fill();const first=f.click('save-password');await Promise.resolve();await Promise.resolve();
 f.app.loggedOut();f.app.render(status());await f.click('change-password');f.fill();const second=f.click('save-password');
 body.resolve({ok:true,reauthenticate:true});await first;assert.ok(f.app.state());assert.equal(f.el('save-password').disabled,true);
 next.resolve(response({error:'CURRENT_PASSWORD_INVALID'},403));await second;f.clear();assert.match(f.el('password-message').textContent,/当前密码/);
});
test('071 multi-account switch suppresses stale password errors while global pause remains independent',async()=>{
 const wait=deferred();const ids=['a'.repeat(32),'b'.repeat(32)];
 const snapshot=()=>({version:'0.7.0',multiAccount:true,globalPaused:false,storageBlocked:false,
  accounts:ids.map(id=>({id,label:id,enabled:true,removed:false,onboarding:status(),ops:ops()}))});
 // Onboarding never advertises a password capability; it is global status only.
 const data=snapshot();for(const a of data.accounts)delete a.onboarding.passwordChangeAvailable;
 const f=setup((url)=>url==='/api/status'?response({...status(),multiAccount:true}):url==='/api/admin/password'?wait.promise:
   url==='/api/ops/control'?response({ok:true,ops:{...data,globalPaused:true}}):response(data));
 await f.app.refresh();await f.click('change-password');f.fill();const pending=f.click('save-password');
 f.el('account-select').value=ids[1];f.el('account-select').listeners.change();f.clear();assert.equal(f.el('password-change-panel').hidden,true);
 await f.click('global-pause');assert.ok(f.calls.some(c=>c.url==='/api/ops/control'));
 const heading=f.el('account-heading').textContent,global=f.el('global-state').textContent;
 wait.resolve(response({error:'CURRENT_PASSWORD_INVALID'},403));await pending;
 assert.equal(f.el('password-message').textContent,'');assert.equal(f.el('account-heading').textContent,heading);assert.equal(f.el('global-state').textContent,global);
 assert.equal(f.el('change-password').disabled,false);assert.equal(f.el('change-password').hidden,false);
});
test('071 poll 401 clears password fields and late response cannot revive workspace',async()=>{
 const wait=deferred();const f=setup(url=>url==='/api/admin/password'?wait.promise:response({error:'UNAUTHORIZED'},401));
 await f.click('change-password');f.fill();const pending=f.click('save-password');await f.app.pollOps();f.clear();assert.equal(f.app.state(),null);
 wait.resolve(response({ok:true,reauthenticate:true}));await pending;assert.equal(f.el('workspace').hidden,true);
});
