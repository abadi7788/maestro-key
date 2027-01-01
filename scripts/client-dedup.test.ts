import test from "node:test";
import assert from "node:assert/strict";
import { api, cachedApi, clearClientCache, fetchMe, verifyMe } from "../src/lib/client";
const response=(value:unknown,status=200)=>Response.json(value,{status});
test("concurrent profile verification shares one network call; strict rejection remains visible",async()=>{
 const old=globalThis.fetch;let calls=0;let finish:(r:Response)=>void=()=>{};
 try{
  clearClientCache();
  globalThis.fetch=async()=>{calls++;return new Promise<Response>(r=>finish=r);};
  const a=verifyMe(),b=fetchMe(true),c=verifyMe();
  assert.equal(calls,1);
  finish(response({user:{id:1,username:"synthetic",displayName:"test",role:"ADMIN"}}));
  assert.equal((await a).id,1);assert.equal((await b)?.id,1);assert.equal((await c).id,1);
  globalThis.fetch=async()=>response({error:"session expired"},401);
  await assert.rejects(verifyMe(),(e:any)=>e.status===401);
  assert.equal(await fetchMe(true),null);
 }finally{globalThis.fetch=old;clearClientCache();}
});
test("an in-flight cache response cannot cross a cleared session",async()=>{
 const old=globalThis.fetch;let finish:(r:Response)=>void=()=>{};
 try{
  clearClientCache();
  globalThis.fetch=async()=>new Promise<Response>(r=>finish=r);
  const p=cachedApi("/api/synthetic",undefined,{force:true});
  clearClientCache();finish(response({data:"old session"}));
  await assert.rejects(p,/تم تغيير الجلسة/);
 }finally{globalThis.fetch=old;clearClientCache();}
});
test("simultaneous cache refresh and a mutation share one trailing post-mutation GET",async()=>{
 const old=globalThis.fetch;const oldWin=Object.getOwnPropertyDescriptor(globalThis,"window");
 const requests:Array<(r:Response)=>void>=[];
 try{
  clearClientCache();
  Object.defineProperty(globalThis,"window",{configurable:true,value:new EventTarget()});
  globalThis.fetch=async(url,opts)=>opts?.method==="POST"?response({ok:true}):new Promise<Response>(r=>requests.push(r));
  const a=cachedApi("/api/synthetic",undefined,{force:true});
  const b=cachedApi("/api/synthetic",undefined,{force:true});
  assert.equal(requests.length,1);
  await api("/api/other-mutation",{method:"POST",body:"{}"});
  requests[0](response({value:"old"}));
  await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(requests.length,2);
  requests[1](response({value:"new"}));
  assert.deepEqual(await a,{value:"new"});assert.deepEqual(await b,{value:"new"});
 }finally{
  globalThis.fetch=old;
  if(oldWin)Object.defineProperty(globalThis,"window",oldWin);else Reflect.deleteProperty(globalThis,"window");
  clearClientCache();
 }
});
