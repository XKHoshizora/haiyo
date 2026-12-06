/**
 * Pictures by their first bytes alone: enough for the service's readers (attachments/sniff.ts, push/avatar-link.ts `imageSize`) to take
 * them for an image of that type and size. Nothing here decodes them.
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
