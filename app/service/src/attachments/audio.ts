/**
 * Uploads stream past the sniffer. The track clock and the final granule can be at the other end of
 * the file, so read them from the very bytes we would hand to the adapter, after the call's byte
 * check. No second download, no decoder and no search through a media payload for a likely header.
 * A bad length or a clock we don't recognise leaves the sender with the ordinary file label.
 */
export function audioSeconds(mime: string, b: Buffer): number | null {
  const seconds = mime === "audio/wav" ? wave(b) : mime === "audio/mp4" ? movie(b)
    : mime === "audio/mpeg" ? mp3(b) : mime === "audio/ogg" ? ogg(b) : null;
  return seconds !== null && seconds > 0 && Number.isFinite(seconds) ? seconds : null;
}

const tag = (b: Buffer, at: number, n = 4) => b.toString("latin1", at, at + n);

function wave(b: Buffer): number | null {
  if (tag(b, 0) !== "RIFF" || tag(b, 8) !== "WAVE") return null;
  const end = 8 + b.readUInt32LE(4);
  if (end > b.length) return null;
  let rate = 0;
  let align = 0;
  for (let p = 12, i = 0; p + 8 <= end && i < 256; i++) {
    const kind = tag(b, p);
    const n = b.readUInt32LE(p + 4);
    p += 8;
    if (p + n > end) return null;
    if (kind === "fmt ") {
      if (n < 16) return null;
      let codec = b.readUInt16LE(p);
      if (codec === 0xfffe && n >= 40) codec = b.readUInt16LE(p + 24);
      if (codec !== 1 && codec !== 3) return null;
      align = b.readUInt16LE(p + 12);
      if (!align || align !== b.readUInt16LE(p + 2) * Math.ceil(b.readUInt16LE(p + 14) / 8)) return null;
      rate = b.readUInt32LE(p + 4) * align;
      if (rate !== b.readUInt32LE(p + 8)) return null;
    }
    if (kind === "data") return rate && n % align === 0 ? n / rate : null;
    p += n + (n & 1);
  }
  return null;
}

/** Only direct children, bounded by their parent. A large mdat costs one header even when
 * the clock follows it, and bytes inside it can never stand in for a missing track. */
function* boxes(b: Buffer, kind: string): Generator<Buffer> {
  for (let p = 0, i = 0; p + 8 <= b.length && i < 256; i++) {
    const n = b.readUInt32BE(p);
    const start = p + (n === 1 ? 16 : 8);
    if (start > b.length) return;
    const next = n === 0 ? b.length : p + (n === 1 ? Number(b.readBigUInt64BE(p + 8)) : n);
    if (next < start || next > b.length) return;
    if (tag(b, p + 4) === kind) yield b.subarray(start, next);
    p = next;
  }
}

/** The M4A brand and the movie's own duration say nothing about whether there is sound.
 * Use the first sound track with a clock of its own. The handler and clock can come in
 * either order, but must describe the very same media, even in a movie with other tracks. */
function movie(b: Buffer): number | null {
  for (const moov of boxes(b, "moov")) for (const track of boxes(moov, "trak")) for (const media of boxes(track, "mdia")) {
    const [handler] = boxes(media, "hdlr");
    if (!handler || tag(handler, 8) !== "soun") continue;
    const [clock] = boxes(media, "mdhd");
    const v = clock?.[0];
    if (!clock || (v !== 0 && v !== 1) || clock.length < (v ? 32 : 20)) continue;
    const scale = clock.readUInt32BE(v ? 20 : 12);
    const ticks = v ? Number(clock.readBigUInt64BE(24)) : clock.readUInt32BE(16);
    if (scale && ticks > 0 && Number.isSafeInteger(ticks) && (v || ticks !== 0xffffffff)) return ticks / scale;
  }
  return null;
}

const MPEG1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MPEG2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

function mp3(b: Buffer): number | null {
  let p = 0;
  if (tag(b, 0, 3) === "ID3") {
    if (b.length < 10) return null;
    for (const byte of b.subarray(6, 10)) {
      if (byte >= 128) return null;
      p = p * 128 + byte;
    }
    p += 10 + (b[3] === 4 && (b[5]! & 16) ? 10 : 0);
  }
  const end = b.length >= 128 && tag(b, b.length - 128, 3) === "TAG" ? b.length - 128 : b.length;
  if (p + 4 > end || b[p] !== 255 || (b[p + 1]! & 0xe6) !== 0xe2) return null;
  const version = (b[p + 1]! >> 3) & 3;
  const rate = [44100, 48000, 32000][(b[p + 2]! >> 2) & 3];
  const kbps = (version === 3 ? MPEG1 : MPEG2)[b[p + 2]! >> 4];
  if (version === 1 || !rate || !kbps) return null;
  const samples = version === 3 ? 1152 : 576;
  const hz = rate / (version === 3 ? 1 : version === 2 ? 2 : 4);
  const size = Math.floor(samples * 125 * kbps / hz);
  if (p + size > end) return null;
  const mono = (b[p + 3]! >> 6) === 3;
  const x = p + 4 + (version === 3 ? (mono ? 17 : 32) : (mono ? 9 : 17));
  // Check the index against the smallest legal frame for this clock. A corrupt frame count
  // must not turn a few hundred bytes into hours, even on a model with a very large window.
  const indexed = (count: number) => {
    const least = Math.floor(samples * 125 * (version === 3 ? 32 : 8) / hz);
    return count * least <= end - p ? count * samples / hz : null;
  };
  if (tag(b, x) === "Xing" || tag(b, x) === "Info") {
    if (x + 12 > p + size || !(b.readUInt32BE(x + 4) & 1)) return null;
    return indexed(b.readUInt32BE(x + 8));
  }
  if (tag(b, p + 36) === "VBRI" && size >= 54) return indexed(b.readUInt32BE(p + 50));

  // Untagged variable bitrate must not be charged at the first frame's rate. Step between headers
  // including each frame's padding bit. Even the smallest legal frame advances by a positive
  // size, so the bytes already admitted bound the walk without cutting a low bitrate memo short.
  const header = b.readUInt16BE(p);
  const clock = b[p + 2]! & 0xfc;
  let frames = 0;
  while (p + 4 <= end) {
    if (b.readUInt16BE(p) !== header || (b[p + 2]! & 0xfc) !== clock) return null;
    p += size + ((b[p + 2]! >> 1) & 1);
    frames++;
  }
  return p === end && frames >= 2 ? frames * samples / hz : null;
}

/** A single logical stream. A page has at most 255 segments of 255 bytes each. Check that the
 * candidate end page actually ends at EOF, rather than trusting an OggS in the last packet. */
function ogg(b: Buffer): number | null {
  if (b.length < 28 || tag(b, 0) !== "OggS" || b[5] !== 2) return null;
  const first = 27 + b[26]!;
  if (first + 16 > b.length) return null;
  const opus = tag(b, first, 8) === "OpusHead";
  if (!opus && tag(b, first, 7) !== "\x01vorbis") return null;
  const rate = opus ? 48000 : b.readUInt32LE(first + 12);
  const skip = opus ? b.readUInt16LE(first + 10) : 0;
  const start = Math.max(first + 16, b.length - 65307);
  const offset = b.subarray(start).lastIndexOf("OggS");
  const p = start + offset;
  if (offset < 0 || p + 27 > b.length || !(b[p + 5]! & 4) || b.readUInt32LE(p + 14) !== b.readUInt32LE(14)) return null;
  const data = p + 27 + b[p + 26]!;
  let end = data;
  for (const n of b.subarray(p + 27, data)) end += n;
  if (end !== b.length) return null;
  const granule = Number(b.readBigUInt64LE(p + 6));
  return Number.isSafeInteger(granule) ? (granule - skip) / rate : null;
}
