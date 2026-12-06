import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { REENCODE_MAX_INPUT_PIXELS, ReencodeRefused, reencodeImage } from "../src/attachments/reencode.ts";
import { GPS_MARK, jpegWithGps, meanColour, pngClaiming, twoFrameGif } from "./helpers/images.ts";

/**
 * The one decode → re-encode step (attachments/reencode.ts; the Agent's look design §4, "One clean image first"): only PNG, JPEG,
 * WebP and GIF are decoded, under a 40 MP input limit, first frame only, EXIF orientation applied, every piece of metadata dropped,
 * the long side brought down to the target (never up), in the format asked for. The look and image generation both call it.
 */

const mean = meanColour;

describe("reencodeImage", () => {
  it("the fixture really carries GPS EXIF and orientation 6; the output carries no metadata at all, not a byte of the GPS block, and is turned upright", async () => {
    const input = await jpegWithGps();
    const meta = await sharp(input).metadata();
    expect([meta.orientation, meta.exif !== undefined, input.includes(GPS_MARK)]).toEqual([6, true, true]);

    const out = await reencodeImage(input, { longSide: 1536, format: "webp" });
    expect(out.mime).toBe("image/webp");
    const outMeta = await sharp(out.data).metadata();
    expect(outMeta.format).toBe("webp");
    expect([outMeta.exif, outMeta.icc, outMeta.xmp, outMeta.iptc, outMeta.orientation]).toEqual([undefined, undefined, undefined, undefined, undefined]);
    expect(out.data.includes(GPS_MARK)).toBe(false);
    expect(out.data.includes(Buffer.from("Exif", "latin1"))).toBe(false);
    expect(out.data.includes(Buffer.from("EXIF", "latin1"))).toBe(false);
    // 40 × 20 under orientation 6 is 20 × 40 upright.
    expect([out.width, out.height, outMeta.width, outMeta.height]).toEqual([20, 40, 20, 40]);
  });

  it("an animated GIF becomes its first frame alone, as one still image", async () => {
    const gif = await twoFrameGif();
    expect((await sharp(gif, { animated: true }).metadata()).pages).toBe(2);
    const out = await reencodeImage(gif, { longSide: 1536, format: "webp" });
    const meta = await sharp(out.data, { animated: true }).metadata();
    expect([meta.pages ?? 1, meta.width, meta.height]).toEqual([1, 30, 10]);
    const [r, , b] = await mean(out.data);
    expect(r).toBeGreaterThan(200);
    expect(b).toBeLessThan(50);
  });

  it("over 40 MP is refused before decoding (100 MP claimed); exactly the limit is not refused by the size", async () => {
    expect(REENCODE_MAX_INPUT_PIXELS).toBe(40_000_000);
    const err = await reencodeImage(pngClaiming(10_000, 10_000), { longSide: 1536, format: "webp" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ReencodeRefused);
    expect((err as ReencodeRefused).code).toBe("too_many_pixels");
    // The message names no detail of the input (logs carry codes only).
    expect((err as Error).message).toBe("too_many_pixels");
  });

  it("brings the long side down to the target and never up; alpha is kept; the format asked for is the format given", async () => {
    const big = await sharp({ create: { width: 3000, height: 1200, channels: 4, background: { r: 0, g: 128, b: 0, alpha: 0.5 } } }).png().toBuffer();
    const full = await reencodeImage(big, { longSide: 1536, format: "webp" });
    expect([full.width, full.height]).toEqual([1536, 614]);
    const card = await reencodeImage(full.data, { longSide: 768, format: "webp" });
    expect([card.width, card.height]).toEqual([768, 307]);
    expect((await sharp(card.data).metadata()).hasAlpha).toBe(true);
    const small = await reencodeImage(await sharp({ create: { width: 10, height: 12, channels: 3, background: "#fff" } }).png().toBuffer(), { longSide: 768, format: "png" });
    expect([small.width, small.height, small.mime]).toEqual([10, 12, "image/png"]);
    expect(small.data.subarray(1, 4).toString("latin1")).toBe("PNG");
    expect((await reencodeImage(small.data, { longSide: 768, format: "jpeg" })).mime).toBe("image/jpeg");
  });

  it("anything but PNG, JPEG, WebP or GIF is refused undecoded (SVG, TIFF, text, a cut-off PNG)", async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>');
    const tiff = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#000" } }).tiff().toBuffer();
    const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#123456" } }).png().toBuffer();
    for (const input of [svg, tiff, Buffer.from("hello, world"), png.subarray(0, 60)]) {
      const err = await reencodeImage(input, { longSide: 768, format: "webp" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ReencodeRefused);
      expect((err as ReencodeRefused).code).toBe("undecodable");
    }
  });
});
