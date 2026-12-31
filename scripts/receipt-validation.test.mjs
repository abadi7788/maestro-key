import test from "node:test";
import assert from "node:assert/strict";
import {assessReceipt, normalizeEvidence, parseStoredEvidence} from "../src/lib/receipt-validation.ts";
const e=(currency,gross,operation="TRANSFER")=>({currency,gross,operation});
test("the store's Kuraimi YER fee is 100 and never changes the subscription price",()=>{
 assert.deepEqual(assessReceipt(8000,"بنك الكريمي",e("YER",8100)),{...e("YER",8100),fee:100,net:8000,shortage:0,status:"SUFFICIENT"});
 assert.equal(assessReceipt(33000,"الكريمي",e("YER",33100,"DEPOSIT")).net,33000);
 assert.equal(assessReceipt(8000,"Kuraimi Bank",e("YER",8000)).shortage,100);
 assert.equal(assessReceipt(8000,"الكريمي",e("YER",7900)).status,"SHORT");
 assert.equal(assessReceipt(8000,"ون كاش",e("YER",8000)).fee,0);
});
test("Saudi and ambiguous receipts always await manager review, no exchange conversion",()=>{
 for(const evidence of [e("SAR",12.5),e("UNKNOWN",8000),e("YER",null)]){
  const a=assessReceipt(8000,"الكريمي",evidence);
  assert.equal(a.status,"REVIEW");assert.equal(a.net,null);assert.equal(a.fee,null);
  assert.deepEqual(parseStoredEvidence(JSON.stringify(a)),a);
 }
});
test("invalid evidence does not become money",()=>{
 assert.equal(normalizeEvidence(e("YER",123.5)),null);
 assert.equal(normalizeEvidence(e("SAR",1.999)),null);
 assert.equal(normalizeEvidence(e("SAR",-1)),null);
 assert.equal(normalizeEvidence(e("USD",100)),null);
 assert.equal(normalizeEvidence({}),null);
 assert.deepEqual(normalizeEvidence(e("SAR",10.25)),e("SAR",10.25));
});
