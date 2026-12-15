/** Silent mono PCM. Vary the sample rate independently of the duration so a byte estimate cannot pass. */
export function wave(seconds: number, rate = 8000): Buffer {
  const bytes = seconds * rate;
  const b = Buffer.alloc(44 + bytes);
  b.write("RIFF");
  b.writeUInt32LE(b.length - 8, 4);
  b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate, 28);
  b.writeUInt16LE(1, 32);
  b.writeUInt16LE(8, 34);
  b.write("data", 36);
  b.writeUInt32LE(bytes, 40);
  return b;
}

function box(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length + 8);
  head.write(type, 4);
  return Buffer.concat([head, data]);
}

/** The movie lasts fifteen minutes regardless of the recording. A reader taking its
 * duration from the movie or from a neighbouring video track must get the wrong answer. */
export function memo(seconds: number, version = 0, handlers = ["soun"]): Buffer {
  function clock(duration: number, scale: number) {
    const b = Buffer.alloc(112);
    b[0] = version;
    b.writeUInt32BE(scale, version ? 20 : 12);
    b.writeUInt32BE(duration * scale, version ? 28 : 16);
    return b;
  }
  const tracks = handlers.map((kind) => {
    const handler = Buffer.alloc(24);
    handler.write(kind, 8);
    const media = box("mdhd", clock(kind === "soun" ? seconds : 900, 48000));
    return box("trak", box("mdia", Buffer.concat([media, box("hdlr", handler)])));
  });
  const movie = box("moov", Buffer.concat([box("mvhd", clock(900, 1000)), ...tracks]));
  return Buffer.concat([box("ftyp", Buffer.from("M4A     M4A ")), box("mdat", Buffer.alloc(100_000)), movie]);
}
