// Test the actual Tesseract OCR engine, not only a string parser. No external requests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import Tesseract from "tesseract.js";
import { parseReceiptText } from "../src/lib/receipt-ocr-parser.ts";

test("reads a synthetic PNG bank receipt locally", { timeout: 60_000 }, async () => {
  const worker = await Tesseract.createWorker(["eng", "ara"], Tesseract.OEM.LSTM_ONLY, {
    langPath: fileURLToPath(new URL("../public/receipt-ocr/v1/lang", import.meta.url)),
    gzip: true, cacheMethod: "none",
  });
  try {
    await worker.setParameters({ tessedit_pageseg_mode: Tesseract.PSM.SINGLE_BLOCK });
    const fixture = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1100" height="640">
      <rect width="100%" height="100%" fill="#ffffff"/>
      <g fill="#101010" font-family="DejaVu Sans" font-size="46">
        <text x="60" y="100" font-size="58" font-weight="bold">One Cash</text>
        <text x="60" y="200">Transfer reference: MK-12345678</text>
        <text x="60" y="310">Transfer amount: 15,500.00 YER</text>
        <text x="60" y="420">Fee: 300 YER</text>
        <text x="60" y="530">2026-12-31</text>
      </g></svg>`);
    const png = await sharp(fixture).png().toBuffer();
    const { data } = await worker.recognize(png);
    assert.ok(data.confidence >= 45);
    const extracted = parseReceiptText(data.text, [{ id:1, name: "ون كاش" }, {id:2, name:"الكريمي"}]);
    assert.equal(extracted.bankId,1);
    assert.equal(extracted.transactionRef,"MK-12345678");
    assert.equal(extracted.amount,15500);

    const arabic = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1100" height="580">
      <rect width="100%" height="100%" fill="#ffffff"/>
      <g fill="#101010" font-family="Noto Sans Arabic, DejaVu Sans" font-size="48" direction="rtl" text-anchor="start">
        <text x="1040" y="100" font-weight="bold">بنك الكريمي</text>
        <text x="1040" y="210">رقم الحوالة: 12345678</text>
        <text x="1040" y="320">المبلغ: 15500 ريال يمني</text>
        <text x="1040" y="440">الرسوم: 300 ريال</text>
      </g></svg>`);
    const rtl = await sharp(arabic).png().toBuffer();
    const arabicOCR = await worker.recognize(rtl);
    assert.ok(arabicOCR.data.confidence >= 45);
    const rtlFields = parseReceiptText(arabicOCR.data.text,[{id:2,name:"بنك الكريمي"}]);
    assert.equal(rtlFields.bankId,2);
    assert.equal(rtlFields.transactionRef,"12345678");
    assert.equal(rtlFields.amount,15500);
  } finally { await worker.terminate(); }
});
