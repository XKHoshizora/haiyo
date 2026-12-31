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

/** `jpeg` with a second picture behind it that tells a screen how much brighter to show each part (a phone's HDR photo), and what names it. */
export async function jpegWithGainMap(jpeg: Buffer): Promise<Buffer> {
  const segment = (marker: number, payload: Buffer) => {
    const head = Buffer.alloc(4);
    head.writeUInt16BE(0xff00 | marker, 0);
    head.writeUInt16BE(payload.length + 2, 2);
    return Buffer.concat([head, payload]);
  };
  const xmp = (description: string) =>
    segment(0xe1, Buffer.from(`http://ns.adobe.com/xap/1.0/\0<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" hdrgm:Version="1.0" ${description}</rdf:Description></rdf:RDF></x:xmpmeta>`, "latin1"));
  const grey = await sharp({ create: { width: 64, height: 48, channels: 3, background: "#404040" } }).greyscale().jpeg().toBuffer();
  const map = Buffer.concat([grey.subarray(0, 2), xmp('hdrgm:GainMapMax="2" hdrgm:HDRCapacityMax="2">'), grey.subarray(2)]);
  const item = (what: string) => `<rdf:li rdf:parseType="Resource"><Container:Item Item:Mime="image/jpeg" ${what}/></rdf:li>`;
  const listed = xmp(
    'xmlns:Container="http://ns.google.com/photos/1.0/container/" xmlns:Item="http://ns.google.com/photos/1.0/container/item/"><Container:Directory><rdf:Seq>' +
      `${item('Item:Semantic="Primary"')}${item(`Item:Semantic="GainMap" Item:Length="${map.length}"`)}</rdf:Seq></Container:Directory>`,
  );
  // The multi-picture index: a TIFF block of three entries (version, how many, where the list of both pictures is), then that list.
  const index = Buffer.alloc(4 + 82);
  index.write("MPF\0MM\0*", 0, "latin1");
  index.writeUInt32BE(8, 8);
  index.writeUInt16BE(3, 12);
  [[0xb000, 7, 4, 0x30313030], [0xb001, 4, 1, 2], [0xb002, 7, 32, 50]].forEach(([tag, type, count, value], i) => {
    index.writeUInt16BE(tag!, 14 + i * 12);
    index.writeUInt16BE(type!, 16 + i * 12);
    index.writeUInt32BE(count!, 18 + i * 12);
    index.writeUInt32BE(value!, 22 + i * 12);
  });
  const first = jpeg.length + listed.length + index.length + 4;
  [0x030000, first, 0, 0, 0, map.length, first - (2 + listed.length + 8), 0].forEach((n, i) => index.writeUInt32BE(n, 54 + i * 4));
  return Buffer.concat([jpeg.subarray(0, 2), listed, segment(0xe2, index), jpeg.subarray(2), map]);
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

// ---------- header-only pictures of a claimed size (NOTIF-AV's tests: the avatar link's contract checks) ----------
/**
 * Pictures by their first bytes alone: enough for attachments/sniff.ts (an avatar's upload) to take them for an image of that type and
 * size. Nothing decodes them: since NOTIF-AV2 they are the pictures the avatar link cannot serve.
 */

/** A PNG: the signature, an IHDR of `w` × `h`, an IEND. */
export function pngOf(w: number, h: number): Buffer {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write("IHDR", 4, "latin1");
  ihdr.writeUInt32BE(w, 8);
  ihdr.writeUInt32BE(h, 12);
  ihdr[16] = 8;
  ihdr[17] = 6;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), ihdr, Buffer.from("0000000049454e44ae426082", "hex")]);
}

/** A JPEG: SOI, a JFIF APP0, a baseline frame header of `w` × `h`, EOI. */
export function jpegOf(w: number, h: number): Buffer {
  const sof = Buffer.from("ffc0000b08000000000101" + "1100", "hex");
  sof.writeUInt16BE(h, 5);
  sof.writeUInt16BE(w, 7);
  return Buffer.concat([Buffer.from("ffd8ffe000104a46494600010100000100010000", "hex"), sof, Buffer.from("ffd9", "hex")]);
}

/** A lossy WebP (`VP8 `) of `w` × `h`. */
export function webpOf(w: number, h: number): Buffer {
  const b = Buffer.alloc(40);
  b.write("RIFF", 0, "latin1");
  b.writeUInt32LE(32, 4);
  b.write("WEBPVP8 ", 8, "latin1");
  b.writeUInt32LE(20, 16);
  b[23] = 0x9d;
  b[24] = 0x01;
  b[25] = 0x2a;
  b.writeUInt16LE(w, 26);
  b.writeUInt16LE(h, 28);
  return b;
}
