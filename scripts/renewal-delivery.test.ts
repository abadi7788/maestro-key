import test from "node:test";
import assert from "node:assert/strict";
import {canSendRenewal, isRenewalRental, latestPurchase, renewalText} from "../src/lib/renewal-delivery";
const now=Date.parse("2027-01-01T00:00:00Z");
const original={id:1,status:"CONFIRMED",isCredit:false,transactionRef:"WALLET-old"};
const extension={id:2,status:"PENDING",isCredit:true,isExtension:true,transactionRef:"CREDIT-ORDER-example",reviewedAt:"2027-01-01T00:00:00Z",creditNeedsApproval:false};
const rental={id:7,rentalType:"NEW",status:"ACTIVE",activationStatus:"NOT_REQUIRED",endDate:"2027-01-31T12:00:00Z",customerName:"عميل تجريبي",customerPhone:"967770000000",platformName:"خدمة اختبار",payments:[original,extension]};
test("approved credit extension is a renewal even though original rental says NEW",()=>{
 assert.equal(isRenewalRental(rental),true);assert.equal(canSendRenewal(rental,now),true);
 const msg=renewalText(rental);assert.match(msg,/تم تجديد اشتراك/);assert.match(msg,/يناير/);assert.doesNotMatch(msg,/كلمة المرور|000000/);
});
test("the renewal waits for credit approval; bank receipt must be confirmed",()=>{
 assert.equal(canSendRenewal({...rental,payments:[original,{...extension,reviewedAt:null,creditNeedsApproval:true}]},now),false);
 assert.equal(canSendRenewal({...rental,payments:[original,{...extension,isCredit:false,status:"PENDING",transactionRef:"bank"}]},now),false);
 assert.equal(canSendRenewal({...rental,payments:[original,{...extension,isCredit:false,status:"CONFIRMED",transactionRef:"bank"}]},now),true);
});
test("partial settlements and first installments do not replace latest purchase",()=>{
 const down={...extension,id:3,firstInstallment:true,status:"CONFIRMED",transactionRef:"CREDIT-DOWN-example"};
 const settlement={...extension,id:4,status:"CONFIRMED",isExtension:false,transactionRef:"CREDIT-PAID-2-random"};
 const rows=[original,extension,down,settlement];assert.equal(latestPurchase(rows)?.id,2);
 assert.equal(canSendRenewal({...rental,payments:rows},now),true);
});
test("expired, rejected, deleted or pending activation does not offer renewal send",()=>{
 for(const patch of [{status:"ENDED"},{status:"REJECTED"},{deletedAt:"2027-01-01"},{refundedAt:"2027-01-01"},{activationStatus:"PENDING"},{endDate:"2026-12-31T00:00:00Z"},{payments:[original,{...extension,status:"REJECTED"}]}])assert.equal(canSendRenewal({...rental,...patch},now),false);
 assert.equal(isRenewalRental({...rental,payments:[original]}),false);
 assert.equal(canSendRenewal({...rental,payments:[original]},now),false);
});
