import { test } from "node:test";
import assert from "node:assert/strict";
import { parseReceiptText } from "../src/lib/receipt-ocr-parser.ts";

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
  assert.equal(parseReceiptText("المبلغ: ٥٠٠٠ ريال سعودي",banks).amount,undefined);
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
