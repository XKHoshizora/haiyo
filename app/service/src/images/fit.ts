import sharp from "sharp";
import type { ImageInput } from "./engine.ts";

/**
 * A picture as an engine accepts it (design 2026-12-09, docs/design/2026-12-09-pictures-see-pictures.md, Engine): EVERY picture that
 * leaves goes through `sharp` first, whether or not it needs scaling — its pixels turned upright from its orientation tag (`autoOrient`,
 * as the attachment re-encoder does: attachments/reencode.ts) and written without any metadata (no `keepMetadata`/`withMetadata`: sharp
 * writes none), so no GPS or other tag reaches a vendor and a portrait is never sent sideways. Of a type the engine takes (a still PNG
 * for one it does not: a GIF's first frame), and scaled down only as far as its limit asks, its upright shape kept. Never scaled up,
 * never smaller than needed by more than the steps below make it.
 */

/** The picture could not be decoded to be made to fit: nothing of it is sent. No detail of the picture is in the error. */
export class InputUnusable extends Error {
  constructor() {
    super("input_unusable");
    this.name = "InputUnusable";
  }
}

const FORMATS: Readonly<Record<string, "png" | "jpeg" | "webp">> = { "image/png": "png", "image/jpeg": "jpeg", "image/webp": "webp" };
/** The first frame only; decoding stops at the first error. */
const READ = { pages: 1, page: 0, failOn: "error" as const };
/**
 * How far under the size the arithmetic gives a scaled picture is aimed (its bytes go about with its pixels, not exactly): 3 % of the
 * side — small, so that what is sent stays close to the most the engine accepts, and each further step is as small.
 */
const UNDER = 0.97;

export async function fitInput(input: ImageInput, limit: { maxBytes: number; mimes: ReadonlySet<string> }): Promise<ImageInput> {
  try {
    const mime = limit.mimes.has(input.mime) && FORMATS[input.mime] !== undefined ? input.mime : "image/png";
    const format = FORMATS[mime]!;
    // (Its size upright: a picture stored sideways is scaled by the shape it is seen in.)
    const meta = await sharp(input.bytes, READ).metadata();
    const { width, height } = meta.autoOrient ?? meta;
    if (!width || !height) throw new InputUnusable();
    const encoded = (scale: number): Promise<Buffer> => {
      const picture = sharp(input.bytes, READ).autoOrient();
      return (scale < 1 ? picture.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), fit: "fill" }) : picture).toFormat(format).toBuffer();
    };
    // At its own size first (upright and stripped, or a change of type, may be all it needs); then by the root of what is still too much.
    let scale = 1;
    let out = await encoded(scale);
    while (out.length > limit.maxBytes) {
      if (width * scale <= 1 && height * scale <= 1) throw new InputUnusable();
      scale *= Math.sqrt(limit.maxBytes / out.length) * UNDER;
      out = await encoded(scale);
    }
    return { bytes: out, mime };
  } catch {
    throw new InputUnusable();
  }
}

/**
 * Whether `sharp` decodes `bytes` — the first frame, whole, as `fitInput` reads it: what the tool asks of each picture before anything
 * is reserved, so that one that cannot be made upright and clean is said to the model and nothing is sent or charged.
 */
export async function decodes(bytes: Buffer): Promise<boolean> {
  try {
    await sharp(bytes, READ).stats();
    return true;
  } catch {
    return false;
  }
}

/**
 * `inputs` made to fit ONE budget for all of them (an engine that documents a limit for the whole request): a picture no larger than
 * an even share of what is left goes at its own size (upright and stripped, as every one), and what the small ones leave is the larger ones' — so nothing is scaled while
 * everything fits, and only what must be is. The order handed is the order returned.
 */
export async function fitTogether(inputs: readonly ImageInput[], limit: { totalBytes: number; mimes: ReadonlySet<string> }): Promise<ImageInput[]> {
  const out: ImageInput[] = new Array(inputs.length);
  const bySize = inputs.map((input, i) => ({ input, i })).sort((a, b) => a.input.bytes.length - b.input.bytes.length);
  let left = limit.totalBytes;
  for (const [k, { input, i }] of bySize.entries()) {
    const fitted = await fitInput(input, { maxBytes: Math.max(0, Math.floor(left / (bySize.length - k))), mimes: limit.mimes });
    out[i] = fitted;
    left -= fitted.bytes.length;
  }
  return out;
}
