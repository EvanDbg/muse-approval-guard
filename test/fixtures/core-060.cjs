"use strict";
const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const {Store, atomicJSON} = require("../../src/state.cjs");
const {parseConfig} = require("../../src/config.cjs");
const {startService} = require("../../src/service.cjs");
const immediate = () => new Promise(resolve => setImmediate(resolve));
async function until(fn) { for (let i=0;i<500;i++) { if (fn()) return; await immediate(); } throw new Error("fixture did not settle"); }
const cleanup = new Map();
function directory(t) { const dir=fs.mkdtempSync(path.join(os.tmpdir(), "core060-")); cleanup.set(dir,[]); t.after(async () => { for (const fn of cleanup.get(dir) || []) await fn(); cleanup.delete(dir); fs.rmSync(dir,{recursive:true,force:true}); }); return dir; }
function deferred() { let resolve,reject; const promise=new Promise((a,b)=>{resolve=a;reject=b;}); return {promise,resolve,reject}; }
function timers() {
  const callbacks=new Map(); let sequence=0;
  return {setTimeout(fn) { callbacks.set(++sequence,fn); return sequence; }, clearTimeout(id) { callbacks.delete(id); },
    async tick() { const entries=[...callbacks]; callbacks.clear(); await Promise.all(entries.map(([,fn])=>fn())); }, size:()=>callbacks.size};
}
const config = extra => parseConfig({mode:"approve",approvalStrategy:"upstream",upstreamRetryPending:true,decision:"allow_always",vms:[{id:"vm-a"}],intervalMs:3600000,...extra});
const card = extra => ({approval_id:"a",status:"pending",...extra});
async function service(t, options={}) {
  const dir=options.dataDir || directory(t), clockState={now:2000000000000}, scheduler=timers();
  let sends=[], reads=0, connections=0, closes=0;
  const client={list:async()=>{reads++;return {pending:[]};},detail:async()=>({approval:card()}),decide:async(id,p)=>sends.push(p),close:()=>closes++, ...options.client};
  const instance=await startService({dataDir:dir,secretsDir:dir,config:config(options.config),clock:()=>clockState.now,timers:scheduler,
    clientFactory:async(vm,opts)=>{connections++;return client;},...options.start});
  cleanup.get(dir)?.push(()=>instance.stop());
  t.after(()=>instance.stop());
  return {dir,instance,clockState,scheduler,client,sends,reads:()=>reads,connections:()=>connections,closes:()=>closes};
}
function syntheticCookie(dir) { atomicJSON(path.join(dir,"cookies.json"),[{name:"hatch_sess",value:"synthetic-cookie-060"}]); }
module.exports={directory,deferred,timers,config,card,service,until,immediate,syntheticCookie,Store,atomicJSON};
