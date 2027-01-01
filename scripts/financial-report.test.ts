import test from "node:test";
import assert from "node:assert/strict";
import { buildFinancialReport, reportPeriod, type ReportPayment } from "../src/lib/financial-report";
const now=new Date("2027-01-02T18:00:00Z");
const base:ReportPayment={id:1,rentalId:1,customerId:1,amount:8000,status:"CONFIRMED",isCredit:false,transactionRef:"BANK-A",createdAt:"2027-01-01T21:00:00Z",reviewedAt:"2027-01-02T07:00:00Z",sellerId:1,sellerName:"موظف",paymentMethodId:1,paymentMethodName:"بنك",rentalStatus:"ACTIVE"};
const row=(patch:Partial<ReportPayment>):ReportPayment=>({...base,...patch});
test("Yemen day/month bounds account for UTC+3 and valid calendar",()=>{
  assert.deepEqual(reportPeriod("day","2027-01-02",now),{kind:"day",date:"2027-01-02",start:"2027-01-01T21:00:00.000Z",end:"2027-01-02T21:00:00.000Z"});
  assert.equal(reportPeriod("month","2027-01",now).end,"2027-01-31T21:00:00.000Z");
  assert.throws(()=>reportPeriod("day","2027-02-30",now));
  assert.throws(()=>reportPeriod("month","2027-13",now));
});
test("pending, rejected, refund, and wallet are kept separate from received",()=>{
  const t=buildFinancialReport([
    base,row({id:2,amount:3000,status:"PENDING"}),row({id:3,status:"REJECTED"}),
    row({id:4,status:"REFUNDED"}),row({id:5,refundedAt:now,status:"CONFIRMED"}),
    row({id:6,transactionRef:"WALLET-100",paymentMethodId:null,amount:5000}),
    row({id:7,rentalDeletedAt:now,amount:1000}), // archive preserves financial history
  ],[],reportPeriod("day","2027-01-02",now),now).totals;
  assert.equal(t.sold,14000);assert.equal(t.saleCount,3);
  assert.equal(t.receiptReceived,9000);assert.equal(t.walletPaid,5000);
  assert.equal(t.waitingAmount,3000);assert.equal(t.waitingCount,1);
});
test("sale order and receipt approval dates may belong to different periods",()=>{
  const p=row({createdAt:"2026-12-31T20:59:59Z"});
  const t=buildFinancialReport([p],[],reportPeriod("month","2027-01",now),now).totals;
  assert.equal(t.sold,0);assert.equal(t.receiptReceived,8000);
});
test("installments reconstruct original credit sale without counting extra sales; debts remain current",()=>{
  const principal=row({id:10,isCredit:true,status:"PENDING",amount:5000,transactionRef:"CREDIT-ORDER-x",createdAt:"2026-12-25T08:00:00Z",reviewedAt:"2026-12-25T09:00:00Z"});
  const first=row({id:11,isCredit:true,amount:2000,transactionRef:"CREDIT-DOWN-x",createdAt:principal.createdAt,reviewedAt:principal.reviewedAt});
  const paid=row({id:12,isCredit:true,amount:3000,transactionRef:"CREDIT-PAID-10-uuid",createdAt:"2027-01-02T08:00:00Z",reviewedAt:"2027-01-02T08:00:00Z",sellerId:2,sellerName:"المراجع"});
  const approval=row({id:13,rentalId:2,isCredit:true,status:"PENDING",amount:9000,transactionRef:"CREDIT-ORDER-y",reviewedAt:null});
  const pendingFirst=row({id:14,rentalId:2,isCredit:true,status:"PENDING",amount:1000,transactionRef:"CREDIT-DOWN-y",reviewedAt:null});
  const blocked=row({id:15,rentalId:3,isCredit:true,status:"PENDING",amount:700,transactionRef:"CREDIT-legacy",createdAt:"2026-11-01T00:00:00Z",rentalDeletedAt:now});
  const rows=[principal,first,paid,approval,pendingFirst,blocked];
  const jan=buildFinancialReport(rows,[],reportPeriod("day","2027-01-02",now),now);
  assert.equal(jan.totals.sold,0);assert.equal(jan.totals.creditReceived,3000);
  assert.equal(jan.totals.waitingAmount,10000);assert.equal(jan.totals.waitingCount,1);
  assert.equal(jan.totals.outstanding,5000);assert.equal(jan.totals.blockedOutstanding,700);
  assert.equal(jan.sellers.find(s=>s.id===1)?.creditReceived,3000);
  const dec=buildFinancialReport(rows,[],reportPeriod("month","2026-12",now),now);
  assert.equal(dec.totals.sold,10000);assert.equal(dec.totals.saleCount,1);assert.equal(dec.totals.creditReceived,2000);
  assert.equal(dec.totals.outstanding,5000);
  const fullyPaid=buildFinancialReport([{...principal,status:"CONFIRMED",reviewedAt:now},first,paid],[],reportPeriod("day","2027-01-02",now),now);
  assert.equal(fullyPaid.totals.creditReceived,8000);assert.equal(fullyPaid.totals.sold,0);assert.equal(fullyPaid.totals.outstanding,0);
});
test("missing installment parent never invents a sale, but retains confirmed collection",()=>{
  const t=buildFinancialReport([row({isCredit:true,transactionRef:"CREDIT-PAID-99-x",amount:1500})],[],reportPeriod("day","2027-01-02",now),now).totals;
  assert.equal(t.saleCount,0);assert.equal(t.sold,0);assert.equal(t.creditReceived,1500);assert.equal(t.unknownSaleLinks,1);
});
