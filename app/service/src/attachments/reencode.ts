import sharp, { type Metadata } from "sharp";

/**
 * THE decode → re-encode step for a picture the service will store and show (the Agent's look, design 2026-12-07 §4 "One clean image
 * first"; image generation in chat uses the same one). It turns whatever bytes were given into one clean still image:
 *  - only PNG, JPEG, WebP and GIF are decoded at all (read from the bytes' header, never from a declared type); anything else — SVG,
 *    TIFF, HEIF, text, a cut-off file — is refused before a pixel is decoded (`undecodable`);
 *  - the input may have at most `REENCODE_MAX_INPUT_PIXELS` pixels (its header's width × height), or what `maxInputPixels` makes of its
 *    header: more is refused before decoding (`too_many_pixels`);
 *  - only the first frame of an animated image is read;
 *  - the EXIF orientation is applied, so the result is upright;
 *  - nothing of the input's metadata is written: no EXIF (GPS included), no XMP, no IPTC, no ICC profile (colours are converted to
 *    sRGB);
 *  - the long side is brought down to `longSide` (never up), alpha kept where the format has it — or, with `square`, the centre square
 *    is cut out and its side brought down to `longSide` (never up): a push's avatar (push/avatar-link.ts);
 *  - the result is encoded as `format`.
 * Errors are `ReencodeRefused` with a code only: nothing of the input (no name, size or decoder text) is in the message, so a log that
 * carries one carries no detail of the picture.
 */

/** The most pixels (width × height of the header) an input may have: 40 MP. */
export const REENCODE_MAX_INPUT_PIXELS = 40_000_000;

export type ReencodeFormat = "webp" | "png" | "jpeg";

const MIME: Record<ReencodeFormat, string> = { webp: "image/webp", png: "image/png", jpeg: "image/jpeg" };
/** What sharp's header reader calls the four formats decoded. */
const DECODED = new Set(["png", "jpeg", "webp", "gif"]);

export type ReencodeRefusal = "too_many_pixels" | "undecodable";

export class ReencodeRefused extends Error {
  constructor(readonly code: ReencodeRefusal) {
    super(code);
    this.name = "ReencodeRefused";
  }
}

export interface Reencoded {
  data: Buffer;
  mime: string;
  width: number;
  height: number;
  /** What the INPUT was, as the decoder read it from the bytes' header (one of the four decoded): a picture's original keeps it. */
  inputMime: string;
}

/** The content type of each format decoded, by sharp's name for it. */
const INPUT_MIME: Record<string, string> = { png: "image/png", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif" };

/** sharp's input options: the pixel limit, the first frame only, decoding stops at the first error. */
const inputOptions = (maxInputPixels: number) => ({ limitInputPixels: maxInputPixels, pages: 1, page: 0, failOn: "error" as const });

export async function reencodeImage(
  input: Buffer,
  o: { longSide: number; format: ReencodeFormat; maxInputPixels?: (header: Metadata) => number; quality?: number; square?: boolean },
): Promise<Reencoded> {
  let max = REENCODE_MAX_INPUT_PIXELS;
  let format: string | undefined;
  let width = 0;
  let height = 0;
  try {
    // The header only: its format and its size, before anything is decoded.
    const meta = await sharp(input, { ...inputOptions(Number.MAX_SAFE_INTEGER) }).metadata();
    format = meta.format;
    width = meta.width ?? 0;
    height = meta.height ?? 0;
    if (o.maxInputPixels) max = o.maxInputPixels(meta);
  } catch {
    throw new ReencodeRefused("undecodable");
  }
  if (!format || !DECODED.has(format) || width <= 0 || height <= 0) throw new ReencodeRefused("undecodable");
  if (width * height > max) throw new ReencodeRefused("too_many_pixels");

  // `square`: the centre square (a cover crop) of the short side, brought down to `longSide` — never up. The short side is the same
  // whether the picture is turned or not, so the header's size serves before `autoOrient`.
  const side = Math.min(o.longSide, width, height);
  let pipeline = sharp(input, inputOptions(max))
    .autoOrient()
    .resize(o.square ? { width: side, height: side, fit: "cover", position: "centre" } : { width: o.longSide, height: o.longSide, fit: "inside", withoutEnlargement: true });
  const quality = o.quality ?? 85;
  pipeline = o.format === "webp" ? pipeline.webp({ quality, alphaQuality: 100 }) : o.format === "png" ? pipeline.png() : pipeline.flatten({ background: "#ffffff" }).jpeg({ quality, mozjpeg: true });
  try {
    // No `keepMetadata`/`withMetadata`: sharp writes none of the input's metadata by default.
    const { data, info } = await pipeline.toBuffer({ resolveWithObject: true });
    return { data, mime: MIME[o.format], width: info.width, height: info.height, inputMime: INPUT_MIME[format]! };
  } catch (err) {
    if (err instanceof Error && /pixel limit/i.test(err.message)) throw new ReencodeRefused("too_many_pixels");
    throw new ReencodeRefused("undecodable");
  }
}
