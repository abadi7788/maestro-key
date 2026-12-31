"use client";

import type { Worker as OcrWorker } from "tesseract.js";
import { parseReceiptText, mergeReceiptReads, type ReceiptBank, type ReceiptScan } from "./receipt-ocr-parser";

type ScanOptions = { signal?: AbortSignal; onProgress?: (value: number) => void };
const ASSETS = "/receipt-ocr/v1";

/** Decode and cap huge camera pictures locally for memory-constrained phones. */
async function receiptCanvases(file: File): Promise<{native:HTMLCanvasElement; enlarged:HTMLCanvasElement}> {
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
    function draw(scale:number){
      const canvas=document.createElement("canvas");
      canvas.width=Math.max(1,Math.round(img.naturalWidth*scale));
      canvas.height=Math.max(1,Math.round(img.naturalHeight*scale));
      const ctx=canvas.getContext("2d");
      if(!ctx)throw new Error("جهازك لا يدعم قراءة الصور تلقائياً");
      ctx.fillStyle="#fff";ctx.fillRect(0,0,canvas.width,canvas.height);
      ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality="high";
      ctx.drawImage(img,0,0,canvas.width,canvas.height);
      return canvas;
    }
    // Native-sized SMS/bank screenshots often keep the clearest Latin amount.
    // Enlarge only as a complementary pass for small Arabic labels and references.
    const native=draw(Math.min(1,2200/maxSide));
    const enlarged=maxSide<1500?draw(Math.min(3,1500/maxSide)):native;
    return {native,enlarged};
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
  let partial:ReceiptScan={};
  // Guard against slow downloads, unsupported workers and changed file selections.
  const interrupted = new Promise<ReceiptScan>((resolve, reject) => {
    abort = () => {
      stopped = true;
      reject(new Error("تعذر إكمال القراءة تلقائياً، أدخل الحقول يدوياً"));
    };
    if (options.signal?.aborted) abort();
    else options.signal?.addEventListener("abort", abort, { once: true });
    timeout = setTimeout(()=>{stopped=true;if(partial.amount||partial.transactionRef||partial.currency)resolve(partial);else reject(new Error("تعذر إكمال القراءة تلقائياً"));},60_000);
  });
  const run = (async () => {
    if (stopped) throw new Error("ألغيت القراءة");
    if (!("Worker" in window) || !("WebAssembly" in window)) throw new Error("جهازك لا يدعم القراءة التلقائية");
    const canvases = await receiptCanvases(file);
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
    const reads:ReceiptScan[]=[];
    const read = async (canvas:HTMLCanvasElement,mode: typeof PSM.SINGLE_BLOCK | typeof PSM.SPARSE_TEXT) => {
      if(stopped)return;
      await worker!.setParameters({ tessedit_pageseg_mode: mode });
      const { data } = await worker!.recognize(canvas);
      if(stopped)return;
      if(data.confidence>=45)reads.push(parseReceiptText(data.text,banks));
      partial=mergeReceiptReads(reads,banks);
    };
    const complete=()=>partial.amount!==undefined&&partial.currency!==undefined&&partial.currency!=="UNKNOWN"&&Boolean(partial.transactionRef);
    try{
      await read(canvases.native,PSM.SINGLE_BLOCK);
      if(stopped||complete())return partial;
      await read(canvases.enlarged,canvases.enlarged===canvases.native?PSM.SPARSE_TEXT:PSM.SINGLE_BLOCK);
      if(stopped||complete())return partial;
      if(canvases.enlarged!==canvases.native)await read(canvases.enlarged,PSM.SPARSE_TEXT);
      return partial;
    }catch(e){
      if(options.signal?.aborted)throw e;
      if(partial.amount||partial.transactionRef||partial.currency)return partial;
      throw e;
    }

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
