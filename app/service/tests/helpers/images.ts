import sharp from "sharp";
import { crc32 } from "node:zlib";

/** Image fixtures for the re-encode step and the Agent's look (tests/look-*.test.ts). */

/** Text inside the GPS fixture's EXIF (its ImageDescription): found in the input, never in anything stored. */
export const GPS_MARK = "GPS-SECRET-PLACE";

/** A little-endian TIFF/EXIF block: IFD0 with ImageDescription `GPS_MARK`, Orientation 6 (90° clockwise) and a GPS IFD. */
export function exifWithGps(): Buffer {
  const b = Buffer.alloc(200);
  b.write("II", 0, "latin1");
  b.writeUInt16LE(42, 2);
  b.writeUInt32LE(8, 4);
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
  const descAt = 8 + 2 + 3 * 12 + 4;
  const gpsAt = descAt + GPS_MARK.length + 1 + ((GPS_MARK.length + 1) % 2);
  entry(0x010e, 2, GPS_MARK.length + 1, (at) => b.writeUInt32LE(descAt, at)); // ImageDescription
  entry(0x0112, 3, 1, (at) => b.writeUInt16LE(6, at)); // Orientation
  entry(0x8825, 4, 1, (at) => b.writeUInt32LE(gpsAt, at)); // GPSInfo
  b.writeUInt32LE(0, o);
  b.write(`${GPS_MARK}\0`, descAt, "latin1");
  o = gpsAt;
  b.writeUInt16LE(2, o);
  o += 2;
  const rationalsAt = gpsAt + 2 + 2 * 12 + 4;
  entry(0x0001, 2, 2, (at) => b.write("N\0", at, "latin1")); // GPSLatitudeRef
  entry(0x0002, 5, 3, (at) => b.writeUInt32LE(rationalsAt, at)); // GPSLatitude
  b.writeUInt32LE(0, o);
  [35, 1, 41, 1, 2229, 100].forEach((n, i) => b.writeUInt32LE(n, rationalsAt + i * 4));
  return b.subarray(0, rationalsAt + 24);
}

/** A JPEG `width` × `height` (stored sideways: EXIF orientation 6), red, with the GPS EXIF in an APP1 segment right after SOI. */
export async function jpegWithGps(width = 40, height = 20): Promise<Buffer> {
  const plain = await sharp({ create: { width, height, channels: 3, background: "#ff0000" } }).jpeg().toBuffer();
  const payload = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), exifWithGps()]);
  const app1 = Buffer.alloc(4);
  app1.writeUInt16BE(0xffe1, 0);
  app1.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([plain.subarray(0, 2), app1, payload, plain.subarray(2)]);
}

/** A PNG whose header says `width` × `height` (its pixel data is a stub: a decoder that honours the limit never gets there). */
export function pngClaiming(width: number, height: number): Buffer {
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
  ihdr[8] = 8;
  ihdr[9] = 0;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", ihdr), chunk("IDAT", Buffer.from("789c030000000001", "hex")), chunk("IEND", Buffer.alloc(0))]);
}

/** A two-frame animated GIF, 30 × 10: the first frame red, the second blue. */
export async function twoFrameGif(): Promise<Buffer> {
  const frame = (colour: string) => sharp({ create: { width: 30, height: 10, channels: 3, background: colour } }).png().toBuffer();
  return sharp([await frame("#ff0000"), await frame("#0000ff")], { join: { animated: true } }).gif().toBuffer();
}

/** A plain PNG `width` × `height` of one colour. */
export function plainPng(width: number, height: number, colour = "#336699"): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: colour } }).png().toBuffer();
}

/** The mean of each colour channel, rounded. */
export async function meanColour(img: Buffer): Promise<number[]> {
  return (await sharp(img).stats()).channels.slice(0, 3).map((c) => Math.round(c.mean));
}
