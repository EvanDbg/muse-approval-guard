"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { atomicJSON, readJSON, fault } = require("./state.cjs");
const delays = [2, 5, 15, 30].map(minutes => minutes * 60000);
const validTime = value => Number.isSafeInteger(value) && value >= 0;
class VmWake {
  constructor(dir, clock = Date.now) {
    this.file = path.join(dir, "vm-wake.json");
    this.clock = clock;
    this.value = {version:1, enabled:true, lastAt:null, nextAt:0, streak:0, result:null};
    if (!fs.lstatSync(this.file, {throwIfNoEntry:false})) return;
    const v = readJSON(this.file);
    if (!v || v.version !== 1 || typeof v.enabled !== "boolean" ||
        !(v.lastAt === null || validTime(v.lastAt)) || !validTime(v.nextAt) ||
        !Number.isInteger(v.streak) || v.streak < 0 || v.streak > delays.length ||
        ![null,"unknown","accepted","failed","busy"].includes(v.result) ||
        Object.keys(v).some(k => !Object.hasOwn(this.value,k))) throw fault("STATE_CORRUPT");
    this.value = v;
  }
  status() {
    const {enabled,lastAt,nextAt,result} = this.value;
    return {enabled,lastAt,nextAt,result};
  }
  commit(fields) {
    const next = {...this.value,...fields};
    atomicJSON(this.file,next);
    this.value = next;
  }
  set(enabled) {
    if (typeof enabled !== "boolean") throw fault("BAD_REQUEST");
    if (enabled !== this.value.enabled) this.commit({enabled});
  }
  healthy() {
    // Keep the last cooldown even if the gateway flaps immediately after recovery.
    if (this.value.streak) this.commit({streak:0});
  }
  async attempt(send) {
    const now = this.clock(), v = this.value;
    if (!v.enabled || !validTime(now) || now < v.nextAt) return;
    const streak = Math.min(v.streak+1,delays.length);
    // Persist before dispatch. A crash or lost response cannot replay a wake immediately.
    this.commit({lastAt:now, nextAt:now+delays[streak-1], streak, result:"unknown"});
    let result;
    try { result = await send() ? "accepted" : "failed"; }
    catch (err) {
      if (err?.code === "BUSY") {
        this.commit({lastAt:v.lastAt, nextAt:v.nextAt, streak:v.streak, result:"busy"});
        return;
      }
      result = "failed";
    }
    this.commit({result});
    return result === "accepted";
  }
}
module.exports = {VmWake};
