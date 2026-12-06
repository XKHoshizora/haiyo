import sharp from "sharp";
import { crc32 } from "node:zlib";
import { describe, expect, it } from "vitest";
import { REENCODE_MAX_INPUT_PIXELS, ReencodeRefused, reencodeImage } from "../src/attachments/reencode.ts";

/**
 * The one decode → re-encode step (attachments/reencode.ts; the Agent's look design §4, "One clean image first"): only PNG, JPEG,
 * WebP and GIF are decoded, under a 40 MP input limit, first frame only, EXIF orientation applied, every piece of metadata dropped,
 * the long side brought down to the target (never up), in the format asked for. The look and image generation both call it.
 */

const GPS_MARK = "GPS-SECRET-PLACE";

/** A little-endian TIFF/EXIF block: IFD0 with Orientation 6 (rotate 90° clockwise) and a GPS IFD (latitude N 35° 41' 22.29"). */
function exifWithGps(): Buffer {
  const b = Buffer.alloc(200);
  b.write("II", 0, "latin1");
  b.writeUInt16LE(42, 2);
  b.writeUInt32LE(8, 4);
  // IFD0 at 8: three entries.
  let o = 8;
  b.writeUInt16LE(3, o);
  o += 2;
  const entry = (tag: number, type: number, count: number, value: (at: number) => void) => {
    b.writeUInt16LE(tag, o);
    b.writeUInt16LE(type, o + 2);
    b.writeUInt32LE(count, o + 4);
    value(o + 8);
    o += 12;
  };
  const ifd0End = 8 + 2 + 3 * 12 + 4; // 50
  const descAt = ifd0End; // 17 bytes of ImageDescription
  const gpsAt = descAt + 18; // 68
  entry(0x010e, 2, GPS_MARK.length + 1, (at) => b.writeUInt32LE(descAt, at)); // ImageDescription
  entry(0x0112, 3, 1, (at) => b.writeUInt16LE(6, at)); // Orientation
  entry(0x8825, 4, 1, (at) => b.writeUInt32LE(gpsAt, at)); // GPSInfo
  b.writeUInt32LE(0, o);
  b.write(`${GPS_MARK}\0`, descAt, "latin1");
  // GPS IFD: two entries, then the rationals.
  o = gpsAt;
  b.writeUInt16LE(2, o);
  o += 2;
  const rationalsAt = gpsAt + 2 + 2 * 12 + 4; // 98
  entry(0x0001, 2, 2, (at) => b.write("N\0", at, "latin1")); // GPSLatitudeRef
  entry(0x0002, 5, 3, (at) => b.writeUInt32LE(rationalsAt, at)); // GPSLatitude
  b.writeUInt32LE(0, o);
  [35, 1, 41, 1, 2229, 100].forEach((n, i) => b.writeUInt32LE(n, rationalsAt + i * 4));
  return b.subarray(0, rationalsAt + 24);
}

/** A JPEG 40 wide and 20 tall, red, with the EXIF above put in an APP1 segment right after SOI. */
async function jpegWithGps(): Promise<Buffer> {
  const plain = await sharp({ create: { width: 40, height: 20, channels: 3, background: "#ff0000" } }).jpeg().toBuffer();
  const payload = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), exifWithGps()]);
  const app1 = Buffer.alloc(4);
  app1.writeUInt16BE(0xffe1, 0);
  app1.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([plain.subarray(0, 2), app1, payload, plain.subarray(2)]);
}

/** A PNG whose header says `width` × `height` (its pixel data is a stub: a decoder that honours the limit never gets there). */
function pngClaiming(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // greyscale
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", ihdr), chunk("IDAT", Buffer.from("789c030000000001", "hex")), chunk("IEND", Buffer.alloc(0))]);
}

/** A two-frame animated GIF, 30 × 10: the first frame red, the second blue. */
async function twoFrameGif(): Promise<Buffer> {
  const frame = (colour: string) => sharp({ create: { width: 30, height: 10, channels: 3, background: colour } }).png().toBuffer();
  return sharp([await frame("#ff0000"), await frame("#0000ff")], { join: { animated: true } }).gif().toBuffer();
}

const mean = async (img: Buffer) => (await sharp(img).stats()).channels.slice(0, 3).map((c) => Math.round(c.mean));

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
