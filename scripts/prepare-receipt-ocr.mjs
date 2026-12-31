// Bundle the pinned browser OCR code/models locally at build time. The browser
// never contacts an OCR provider and no customer receipt is passed to a CDN.
import { copyFile, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const output = join(root, "public", "receipt-ocr", "v1");
const pkg = name => dirname(require.resolve(name + "/package.json"));
const worker = pkg("tesseract.js");
const core = pkg("tesseract.js-core");
await mkdir(join(output, "core"), { recursive: true });
await mkdir(join(output, "lang"), { recursive: true });
await copyFile(join(worker, "dist", "worker.min.js"), join(output, "worker.min.js"));
await copyFile(join(worker, "LICENSE.md"), join(output, "LICENSE-tesseract.md"));
await copyFile(join(worker, "dist", "worker.min.js.LICENSE.txt"), join(output, "worker.min.js.LICENSE.txt"));
await copyFile(join(core, "LICENSE"), join(output, "LICENSE-core.txt"));
// Both CPU variants, LSTM-only. Tesseract chooses the appropriate one on each phone.
for (const file of ["tesseract-core-lstm.wasm.js", "tesseract-core-simd-lstm.wasm.js"]) {
  await copyFile(join(core, file), join(output, "core", file));
}
for (const lang of ["ara", "eng"]) {
  const data = pkg("@tesseract.js-data/" + lang);
  await copyFile(join(data, "4.0.0_best_int", lang + ".traineddata.gz"), join(output, "lang", lang + ".traineddata.gz"));
}
console.log("Same-origin receipt OCR assets prepared");
