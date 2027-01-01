import test from "node:test";
import assert from "node:assert/strict";
import { ALERT_FALLBACK_MS, PAGE_FALLBACK_MS, PAGE_PUSH_MS, mayPollAlerts, pageRefreshMs, createRefreshGate } from "../src/lib/polling-policy";

test("foreground alerts retain 15s fallback and hidden registered devices skip polling", () => {
  assert.equal(ALERT_FALLBACK_MS,15000);
  for(const registered of [true,false])assert.equal(mayPollAlerts(true,true,registered),true);
  assert.equal(mayPollAlerts(false,true,true),false);
  assert.equal(mayPollAlerts(false,true,false),true);
  assert.equal(mayPollAlerts(true,false,true),false);
  assert.equal(pageRefreshMs(PAGE_FALLBACK_MS,true),PAGE_PUSH_MS);
  assert.equal(pageRefreshMs(PAGE_FALLBACK_MS,false),25000);
});
test("one in-flight and a single trailing event; focus/timer duplicates coalesce",async()=>{
  let now=0, calls=0, allowed=true;
  const pending:Array<()=>void>=[];
  const gate=createRefreshGate(()=>{calls++; return new Promise<void>(r=>pending.push(r));},()=>allowed,()=>now);
  const first=gate.run("initial");
  await gate.run("focus");await gate.run("poll");await gate.run("event");await gate.run("event");
  assert.equal(calls,1);
  pending.shift()!();await first;assert.equal(calls,2);
  pending.shift()!();await Promise.resolve();
  await gate.run("focus");assert.equal(calls,2);
  now=1001; const later=gate.run("focus");assert.equal(calls,3);
  pending.shift()!();await later;
  allowed=false;await gate.run("event");assert.equal(calls,3);
  gate.dispose();allowed=true;await gate.run("event");assert.equal(calls,3);
});
test("deterministic Dashboard scheduled request counts; no user events or mount",()=>{
  const counts=(seconds:number,registered:boolean)=>{
    const alert=Math.floor(seconds*1000/ALERT_FALLBACK_MS), oldPage=Math.floor(seconds*1000/PAGE_FALLBACK_MS), page=Math.floor(seconds*1000/pageRefreshMs(PAGE_FALLBACK_MS,registered));
    return {before:alert+6*oldPage,after:alert+5*page};
  };
  assert.deepEqual([60,300,600].map(s=>counts(s,true)),[{before:16,after:9},{before:92,after:50},{before:184,after:105}]);
  assert.deepEqual([60,300,600].map(s=>counts(s,false)),[{before:16,after:14},{before:92,after:80},{before:184,after:160}]);
});
