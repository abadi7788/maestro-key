import test from "node:test";
import assert from "node:assert/strict";
import { customerPaymentSummary, customerPaymentState, type CustomerPayment } from "../src/lib/customer-profile";
import { groupCreditRows } from "../src/lib/credit-contract";
const row:CustomerPayment={id:1,rentalId:1,amount:5000,status:"PENDING",isCredit:false,transactionRef:"BANK",createdAt:"2027-01-01T09:00:00Z",reviewedAt:null,customerId:1,customerName:"عميل تجريبي",customerPhone:"967700000000",platformName:"خدمة تجريبية",rentalStatus:"ACTIVE",isExtension:false};
test("pending bank is not confirmed; approved credit only is collectible",()=>{
 const rows=[row,{...row,id:2,status:"CONFIRMED"},{...row,id:3,isCredit:true,transactionRef:"CREDIT-ORDER-X",amount:6000,reviewedAt:"2027-01-01"},{...row,id:4,isCredit:true,transactionRef:"CREDIT-ORDER-Y",amount:3000},{...row,id:5,isCredit:true,transactionRef:"CREDIT-DOWN-Y",amount:2000}];
 assert.deepEqual(customerPaymentSummary(rows),{confirmed:5000,pendingBank:5000,balanceDue:6000,approval:5000,blockedPending:0});
 assert.equal(customerPaymentSummary(rows).balanceDue,groupCreditRows(rows)[0].total);
});
test("deleted or refunded debt and rejected payments are not collectible",()=>{
 const p={...row,isCredit:true,transactionRef:"CREDIT-ORDER-X",reviewedAt:"2027-01-01"};
 const rows=[{...p,rentalDeletedAt:"2027-01-01"},{...p,refundedAt:"2027-01-01"},{...p,status:"REJECTED"},{...p,status:"CONFIRMED",rentalDeletedAt:"2027-01-01"}];
 assert.deepEqual(customerPaymentSummary(rows),{confirmed:5000,pendingBank:0,balanceDue:0,approval:0,blockedPending:10000});
 assert.equal(customerPaymentState(rows[0]),"BLOCKED");
});
test("partial settlement remains a confirmed historical payment and only principal remainder is due",()=>{
 const rows=[{...row,isCredit:true,transactionRef:"CREDIT-ORDER-X",amount:7000,reviewedAt:"2027-01-01",isExtension:true},{...row,isCredit:true,transactionRef:"CREDIT-DOWN-X",amount:1000,status:"CONFIRMED",isExtension:true},{...row,isCredit:true,transactionRef:"CREDIT-PAID-1-X",amount:2000,status:"CONFIRMED"}];
 assert.equal(customerPaymentSummary(rows).balanceDue,7000);
 assert.equal(customerPaymentSummary(rows).confirmed,3000);
 assert.equal(customerPaymentSummary(rows).approval,0);
});
