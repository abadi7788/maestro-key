import { test } from "node:test";
import assert from "node:assert/strict";
import { parseReceiptText, mergeReceiptReads } from "../src/lib/receipt-ocr-parser.ts";

const banks = [{id: 1, name:"بنك الكريمي"}, {id: 2, name:"ون كاش"}, {id:3,name:"محفظة جيب"}];

test("Arabic receipt labels, Arabic/Persian digits and grouping", () => {
  const d = parseReceiptText("بنك الكريمي\nرقم الحوالة: ۱۲۳۴۵۶۷۸۹\nالمبلغ: ١٥٬٠٠٠٫٠٠ ريال يمني\nرسوم: ٣٠٠", banks);
  assert.equal(d.bankId, 1); assert.equal(d.transactionRef,"123456789"); assert.equal(d.amount,15000);
});
test("English receipt with mixed-case ref and alias",()=>{
  const d=parseReceiptText("One Cash\nReference No: MK-01234567\nTransfer amount: 15,500.00 YER\nBalance: 300,000 YER",banks);
  assert.equal(d.bankId,2); assert.equal(d.transactionRef,"MK-01234567"); assert.equal(d.amount,15500);
});
test("unlabelled phone/account numbers not accepted",()=>{
  const d=parseReceiptText("رقم الهاتف 777777777\nرقم الحساب 123456789\n١٥٠٠٠\n٢٠٢٦/١٢/٣١",banks);
  assert.equal(d.transactionRef,undefined);assert.equal(d.amount,undefined);
});
test("ambiguity and foreign currencies stay manual",()=>{
  assert.equal(parseReceiptText("المبلغ: 5000\nالمبلغ المحول: 6000",banks).amount,undefined);
  const sar=parseReceiptText("المبلغ: ٥٠٠٠ ريال سعودي",banks);
  assert.equal(sar.amount,5000);assert.equal(sar.currency,"SAR");
  assert.equal(parseReceiptText("Amount: 5,000.50 USD",banks).amount,undefined);
  assert.equal(parseReceiptText("Amount: 3,50",banks).amount,undefined);
  assert.equal(parseReceiptText("رقم الحوالة: 2026-12-31",banks).transactionRef,undefined);
  assert.equal(parseReceiptText("رقم الحوالة: 123456\nReference No: 987654",banks).transactionRef,undefined);
  assert.equal(parseReceiptText("الكريمي\nون كاش",banks).bankId,undefined);
});
test("separate field lines and reversed Arabic value",()=>{
  const d=parseReceiptText("رقم الحوالة\n12345678\n15000 ريال المبلغ",banks);
  assert.equal(d.transactionRef,"12345678");assert.equal(d.amount,15000);
});
test("unrelated balances, discounts, expenses and excessive value rejected",()=>{
  assert.equal(parseReceiptText("المبلغ المتبقي: 5000",banks).amount,undefined);
  assert.equal(parseReceiptText("عمولة المبلغ: 5000",banks).amount,undefined);
  assert.equal(parseReceiptText("المبلغ: 999999999999",banks).amount,undefined);
  assert.equal(parseReceiptText("Amount: -5000",banks).amount,undefined);
});

test("Kuraimi reversed amount label and transaction type",()=>{const d=parseReceiptText("33,100.00 YER المبلغ\nرقم المرجع FT12345678\nFund Transfer - Other Customer\nنوع العملية",banks);assert.equal(d.amount,33100);assert.equal(d.currency,"YER");assert.equal(d.operation,"TRANSFER");assert.equal(d.transactionRef,"FT12345678")});
test("SAR decimal, with a separate fee, is not interpreted as YER",()=>{const d=parseReceiptText("Amount: 12.50 SAR\nFee: 1.00 SAR\nCash Deposit",banks);assert.equal(d.amount,12.5);assert.equal(d.currency,"SAR");assert.equal(d.operation,"DEPOSIT")});

test("recovers a unique currency amount when Arabic label is lost but transfer context remains",()=>{
  const d=parseReceiptText("33,100.00 YER المبلف\nFund Transfer - Other Customer\nReference No: FT12345678",banks);
  assert.equal(d.amount,33100);assert.equal(d.currency,"YER");assert.equal(d.operation,"TRANSFER");
  assert.equal(parseReceiptText("3,50 YER\nFund Transfer - Other Customer",banks).amount,undefined);
  assert.equal(parseReceiptText("7,000 YER\n8,000 YER\nFund Transfer - Other Customer",banks).amount,undefined);
  assert.equal(parseReceiptText("Balance: 50,000 YER\nFee: 100 YER\nFund Transfer - Other Customer",banks).amount,undefined);
  assert.equal(parseReceiptText("33,100 YER",banks).amount,undefined);
});
test("native and enlarged reads retain a valid amount even when another pass only reads the reference",()=>{
  let merged=mergeReceiptReads([{amount:33100,currency:"YER",operation:"TRANSFER"},{transactionRef:"FT12345678",currency:"YER"}],banks);
  assert.equal(merged.amount,33100);assert.equal(merged.currency,"YER");assert.equal(merged.transactionRef,"FT12345678");
  merged=mergeReceiptReads([{amount:33100,currency:"YER"},{amount:33000,currency:"YER"}],banks);
  assert.equal(merged.amount,undefined);
  merged=mergeReceiptReads([{amount:33100,currency:"YER"},{amount:33100,currency:"SAR"}],banks);
  assert.equal(merged.amount,undefined);assert.equal(merged.currency,undefined);
});
