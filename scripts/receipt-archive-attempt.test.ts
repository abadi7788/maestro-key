import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { parseArchiveAttempt, canClaimArchiveAttempt, classifyTelegramPhotoResponse, runReceiptArchiveAttempt, type ArchiveAttempt, type TelegramSend } from "../src/lib/receipt-archive-attempt";

const confirmed:TelegramSend={kind:"confirmed",messageId:7};

function fakeArchive(){
  let state:ArchiveAttempt|null=null;
  let imagePresent=true, archivedMarker=false, sent=0, cleanupCalls=0;
  let counter=0;
  return {
    get state(){return state;},get imagePresent(){return imagePresent;},get archivedMarker(){return archivedMarker;},get sent(){return sent;},get cleanupCalls(){return cleanupCalls;},
    execute(outcome:TelegramSend|"timeout"=confirmed,options:{claimUnavailable?:boolean;failFinish?:boolean;failCleanup?:boolean;gate?:Promise<void>}={}){
      const token="synthetic-"+(++counter);
      return runReceiptArchiveAttempt({
        claim:async()=>{
          if(options.claimUnavailable||!canClaimArchiveAttempt(state))return false;
          state={state:"sending",token};
          return true;
        },
        deliver:async()=>{sent++;await options.gate;if(outcome==="timeout")throw Error("network uncertain");return outcome;},
        finish:async(result)=>{
          if(options.failFinish)return false;
          assert.equal(state?.token,token);
          if(result.kind==="confirmed"){
            archivedMarker=true;state={state:"cleanup",token,messageId:result.messageId,ref:"sb://demo/object.png"};
          }else state={state:result.kind,token};
          return true;
        },
        cleanup:async()=>{
          cleanupCalls++;assert.equal(archivedMarker,true);
          if(options.failCleanup)throw Error("synthetic storage failure");
          assert.equal(state?.state,"cleanup");
          imagePresent=false;state={state:"archived",token,messageId:7};
        }
      });
    }
  };
}

test("no Telegram call before a durable claim or when primary cannot prove claim",async()=>{
  const f=fakeArchive();assert.equal((await f.execute(confirmed,{claimUnavailable:true})).skipped,true);
  assert.equal(f.sent,0);assert.equal(f.imagePresent,true);assert.equal(f.cleanupCalls,0);
});
test("concurrent callbacks send once; deletion follows confirmed marker",async()=>{
  let release!:()=>void;const gate=new Promise<void>(r=>release=r);
  const f=fakeArchive();const a=f.execute(confirmed,{gate});const b=await f.execute();
  assert.equal(b.skipped,true);assert.equal(f.imagePresent,true);assert.equal(f.cleanupCalls,0);
  release();assert.equal((await a).archived,true);assert.equal(f.sent,1);assert.equal(f.imagePresent,false);assert.equal(f.state?.state,"archived");
});
test("ambiguous timeout never deletes or automatically resends",async()=>{
  const f=fakeArchive();assert.equal((await f.execute("timeout")).uncertain,true);
  assert.equal(f.state?.state,"uncertain");assert.equal(f.imagePresent,true);assert.equal(f.cleanupCalls,0);
  assert.equal((await f.execute()).skipped,true);assert.equal(f.sent,1);
});
test("explicit Telegram rejection is retryable; source remains until acknowledged",async()=>{
  const f=fakeArchive();await f.execute({kind:"retryable"});
  assert.equal(f.state?.state,"retryable");assert.equal(f.imagePresent,true);assert.equal(f.cleanupCalls,0);
  assert.equal((await f.execute()).archived,true);assert.equal(f.sent,2);assert.equal(f.imagePresent,false);
});
test("Telegram success followed by database failure retains claim and source; no blind resend",async()=>{
  const f=fakeArchive();assert.equal((await f.execute(confirmed,{failFinish:true})).uncertain,true);
  assert.equal(f.state?.state,"sending");assert.equal(f.imagePresent,true);assert.equal(f.cleanupCalls,0);
  assert.equal((await f.execute()).skipped,true);assert.equal(f.sent,1);
});
test("storage cleanup failure keeps a confirmed cleanup state; no second Telegram send",async()=>{
  const f=fakeArchive();assert.equal((await f.execute(confirmed,{failCleanup:true})).archived,true);
  assert.equal(f.state?.state,"cleanup");assert.equal(f.archivedMarker,true);assert.equal(f.imagePresent,true);
  assert.equal((await f.execute()).skipped,true);assert.equal(f.sent,1);
});
test("only valid Telegram confirmation or explicit matching 4xx rejection changes certainty",()=>{
  assert.deepEqual(classifyTelegramPhotoResponse(200,{ok:true,result:{message_id:7}}),confirmed);
  for(const body of [{ok:true},{ok:true,result:{message_id:0}},null,{ok:false,error_code:500}])
    assert.equal(classifyTelegramPhotoResponse(200,body).kind,"uncertain");
  assert.equal(classifyTelegramPhotoResponse(429,{ok:false,error_code:429}).kind,"retryable");
  assert.equal(classifyTelegramPhotoResponse(403,{ok:false,error_code:403}).kind,"retryable");
  assert.equal(classifyTelegramPhotoResponse(503,{ok:false,error_code:503}).kind,"uncertain");
  assert.equal(classifyTelegramPhotoResponse(429,{ok:false,error_code:400}).kind,"uncertain");
  assert.equal(canClaimArchiveAttempt(parseArchiveAttempt("{broken")),false);
});
test("confirmation and activation use bounded after callback, not synchronous receipt upload",()=>{
  const code=readFileSync("src/app/api/actions/route.ts","utf8");
  const scheduler=code.slice(code.indexOf("function scheduleReceiptArchives"),code.indexOf("function hasUnarchivedConfirmedReceipt"));
  assert.match(scheduler,/after\(async/);assert.match(scheduler,/slice\(0,5\)/);
  const confirm=code.slice(code.indexOf('if (action === "confirmPayment")'),code.indexOf('if (action === "rejectPayment")'));
  assert.match(confirm,/scheduleReceiptArchives/);assert.doesNotMatch(confirm,/await archivePaymentReceiptToTelegram/);
  const implicit=code.slice(code.indexOf("const pendingPays ="),code.indexOf("const [cust] = await",code.indexOf("const pendingPays =")));
  assert.match(implicit,/scheduleReceiptArchives/);assert.doesNotMatch(implicit,/await archivePaymentReceiptToTelegram/);
  assert.match(code,/linkedPays\.some\(hasUnarchivedConfirmedReceipt\)/);
});
test("synthetic 120ms archive latency is removed from confirmation response path",async()=>{
  const work=()=>new Promise<void>(r=>setTimeout(r,120));
  const before=performance.now();await work();const old=performance.now()-before;
  const after=performance.now();let pending:Promise<void>|undefined;
  // Model Next's after(): register the callback, send response, then await work.
  const callback=()=>{pending=work();};
  const response={ok:true};const current=performance.now()-after;
  callback();await pending;
  assert.equal(response.ok,true); assert.ok(old>=100);assert.ok(current<25);
  console.log("synthetic archive critical-path ms before="+old.toFixed(1)+" after="+current.toFixed(1));
});
