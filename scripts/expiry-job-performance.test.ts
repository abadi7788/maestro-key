import test from "node:test";
import assert from "node:assert/strict";
import { createExpiryReadGate, refreshDueExpiry, PAGE_MAINTENANCE_MS, RECENT_PROFILE_CLAIM_MS } from "../src/lib/expiry-job-policy";
test("no due expiry performs one probe, no update, HA write or account refresh",async()=>{
  const calls:string[]=[];
  const result=await refreshDueExpiry(
    async()=>{calls.push("probe");return false},
    async()=>{calls.push("write");return [] as {accountId:number|null}[]},
    async()=>{calls.push("refresh")}
  );
  assert.equal(result,0);assert.deepEqual(calls,["probe"]);
});
test("due expiry updates once and refreshes each affected account once",async()=>{
  const calls:string[]=[];
  const result=await refreshDueExpiry(
    async()=>{calls.push("probe");return true},
    async()=>{calls.push("write");return [{accountId:2},{accountId:2},{accountId:3},{accountId:null}]},
    async(id)=>{calls.push("refresh:"+id)}
  );
  assert.equal(result,4);assert.deepEqual(calls,["probe","write","refresh:2","refresh:3"]);
});
test("concurrent read checks coalesce; failed check is not marked successful",async()=>{
  let calls=0;
  let resolve!: (r:{success:boolean})=>void;
  const gate=createExpiryReadGate(()=>{calls++;return new Promise<{success:boolean}>(r=>{resolve=r;});});
  const one=gate(1000),two=gate(1010);
  assert.equal(one,two);await Promise.resolve();assert.equal(calls,1);
  resolve({success:false});await one;
  const three=gate(2000);await Promise.resolve();assert.equal(calls,2);
  resolve({success:true});await three;
  assert.equal(await gate(61999),null);
  const four=gate(62000);await Promise.resolve();assert.equal(calls,3);resolve({success:true});await four;
});
test("background repair uses bounded cooldown and does not release recent sale claims",()=>{
  assert.equal(PAGE_MAINTENANCE_MS,30*60_000);
  assert.equal(RECENT_PROFILE_CLAIM_MS,30*60_000);
});
