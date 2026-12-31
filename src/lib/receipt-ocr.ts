"use client";

import type { Worker as OcrWorker } from "tesseract.js";
import { parseReceiptText, type ReceiptBank, type ReceiptScan } from "./receipt-ocr-parser";

type ScanOptions = { signal?: AbortSignal; onProgress?: (value: number) => void };
const ASSETS = "/receipt-ocr/v1";

/** Decode and cap huge camera pictures locally for memory-constrained phones. */
async function receiptCanvas(file: File): Promise<HTMLCanvasElement> {
  if (!file.type.startsWith("image/") || file.type === "image/svg+xml" || file.size > 25 * 1024 * 1024) {
    throw new Error("تعذر قراءة هذه الصورة تلقائياً");
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("تعذر فتح الصورة"));
      img.src = url;
    });
    if (!img.naturalWidth || !img.naturalHeight) throw new Error("صورة غير صالحة");
    const maxSide=Math.max(img.naturalWidth,img.naturalHeight);
    // Small cropped mobile receipts need more pixels for adjacent RTL reference labels.
    const scale=maxSide<1500?Math.min(3,1500/maxSide):Math.min(1,2200/maxSide);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("جهازك لا يدعم قراءة الصور تلقائياً");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Recognise Arabic and English on the employee's phone or computer. Only the
 * generic engine and trained-data assets are fetched, from this origin.
 * The receipt and its OCR text are neither uploaded nor stored/telemetried.
 */
export async function scanReceiptLocally(file: File, banks: ReceiptBank[], options: ScanOptions = {}): Promise<ReceiptScan> {
  let worker: OcrWorker | undefined;
  let stopped = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  // Guard against slow downloads, unsupported workers and changed file selections.
  const interrupted = new Promise<never>((_, reject) => {
    abort = () => {
      stopped = true;
      reject(new Error("تعذر إكمال القراءة تلقائياً، أدخل الحقول يدوياً"));
    };
    if (options.signal?.aborted) abort();
    else options.signal?.addEventListener("abort", abort, { once: true });
    timeout = setTimeout(abort, 60_000);
  });
  const run = (async () => {
    if (stopped) throw new Error("ألغيت القراءة");
    if (!("Worker" in window) || !("WebAssembly" in window)) throw new Error("جهازك لا يدعم القراءة التلقائية");
    const canvas = await receiptCanvas(file);
    if (stopped) throw new Error("ألغيت القراءة");
    const { createWorker, OEM, PSM } = await import("tesseract.js");
    if (stopped) throw new Error("ألغيت القراءة");
    worker = await createWorker(["eng", "ara"], OEM.LSTM_ONLY, {
      workerPath: ASSETS + "/worker.min.js",
      corePath: ASSETS + "/core",
      langPath: ASSETS + "/lang",
      workerBlobURL: false,
      cachePath: "maestro-receipt-v1",
      cacheMethod: "write",
      logger: m => {
        if (!stopped && m.status === "recognizing text") options.onProgress?.(Math.round(m.progress * 100));
      },
      errorHandler: () => abort?.(),
    });
    if (stopped) {
      await worker.terminate().catch(() => {});
      throw new Error("ألغيت القراءة");
    }
    const read = async (mode: typeof PSM.SINGLE_BLOCK | typeof PSM.SPARSE_TEXT) => {
      await worker!.setParameters({ tessedit_pageseg_mode: mode });
      const { data } = await worker!.recognize(canvas);
      // An uncertain read, even with a seemingly labelled number, is left manual.
      return data.confidence >= 45 ? parseReceiptText(data.text, banks) : {};
    };
    // Receipt screenshots mostly form a single column. AUTO layout can incorrectly
    // drop adjacent Latin digits on RTL lines; the first pass keeps that column intact.
    const primary = await read(PSM.SINGLE_BLOCK);
    if (stopped || (primary.transactionRef && primary.amount && primary.bankId && primary.currency && primary.currency!=="UNKNOWN")) return primary;
    const alternate = await read(PSM.SPARSE_TEXT);
    const combine = <T>(a: T | undefined, b: T | undefined) =>
      a !== undefined && b !== undefined && a !== b ? undefined : a ?? b;
    const bankId = combine(primary.bankId, alternate.bankId);
    const amount=combine(primary.amount,alternate.amount);
    const currency=primary.amount!==undefined&&alternate.amount!==undefined
      ? combine(primary.currency==="UNKNOWN"?undefined:primary.currency,alternate.currency==="UNKNOWN"?undefined:alternate.currency)
      : primary.amount!==undefined?primary.currency:alternate.amount!==undefined?alternate.currency:combine(primary.currency,alternate.currency);
    const conflict=primary.currency!==undefined&&alternate.currency!==undefined&&primary.currency!=="UNKNOWN"&&alternate.currency!=="UNKNOWN"&&primary.currency!==alternate.currency;
    return {
      transactionRef: combine(primary.transactionRef, alternate.transactionRef),
      amount: conflict?undefined:amount,
      currency:conflict?undefined:currency,
      operation:combine(primary.operation,alternate.operation),
      bankId,
      bankName: bankId === undefined ? undefined : banks.find(b => b.id === bankId)?.name,
    };
  })();
  try {
    return await Promise.race([run, interrupted]);
  } finally {
    stopped = true;
    if (timeout) clearTimeout(timeout);
    if (abort) options.signal?.removeEventListener("abort", abort);
    await worker?.terminate().catch(() => {});
  }
}
