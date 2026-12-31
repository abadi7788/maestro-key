import "server-only";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";

/** Only the store's selected platform image; never fetch a user-controlled URL. */
export async function prepareSmartCardLogo(source: string | null | undefined): Promise<string | null | undefined> {
  if (!source) return null;
  try {
    let input: Buffer;
    const match = /^data:image\/(?:png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(source);
    if (match && source.length <= 1_800_000) input = Buffer.from(match[1], "base64");
    else if (/^\/platforms\/[A-Za-z0-9_-]+\.(?:png|jpe?g|webp)$/i.test(source)) input = await readFile(join(process.cwd(), "public", source));
    else return undefined;
    for (const size of [128, 96, 64]) {
      const image = await sharp(input, { limitInputPixels: 16_777_216 })
        .rotate().resize(size, size, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
        .webp({ quality: 82 }).toBuffer();
      const encoded = image.toString("base64");
      if (encoded.length <= 12_000) return encoded;
    }
  } catch { /* The card remains usable if the image is missing or invalid. */ }
  return undefined;
}
