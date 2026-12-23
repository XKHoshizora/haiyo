// Sealing the file store: a wrapper with the store's own three calls (src/attachments/blob.ts `BlobStore`), around the folder store. From
// app/service: node ../../scripts/spikes/sealed/files.mjs [a folder to work in, instead of the system's own for temporary files]
// A file is sealed in pieces of 64 KiB, each with its own tag, so a range opens only the pieces it touches and nothing is ever handed on
// that has not been checked. Every file has a random key of its own (it would lie, wrapped, in the file's row), so a piece's number can be
// its nonce: piece i is AES-256-GCM(key, nonce = i, the piece), 16 bytes longer than it was. No header: the sealed place of any byte is
// known without reading, and a range stays one request to the store. A file cut short shows as fewer bytes than its row says.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pathToFileURL } from "node:url";
import { random, round } from "./lib.mjs";

const { fsBlobStore } = await import(pathToFileURL(path.join(process.cwd(), "src/attachments/blob.ts")).href);
const PIECE = 64 * 1024, TAG = 16, SEALED = PIECE + TAG;

function nonceOf(i) {
  const n = Buffer.alloc(12);
  n.writeUInt32BE(i, 8);
  return n;
}

/** Cuts what flows through into pieces of `size` bytes (the last may be shorter) and passes on `make(piece, its number)`. */
function pieces(size, first, make) {
  let held = [], bytes = 0, i = first;
  const flush = (out, all) => {
    if (bytes < size && !(all && bytes > 0)) return;
    let joined = Buffer.concat(held, bytes);
    while (joined.length >= size || (all && joined.length > 0)) {
      out.push(make(joined.subarray(0, size), i++));
      joined = joined.subarray(size);
    }
    held = joined.length ? [joined] : [];
    bytes = joined.length;
  };
  return new Transform({
    transform(chunk, _e, done) {
      held.push(chunk);
      bytes += chunk.length;
      try { flush(this, false); done(); } catch (err) { done(err); }
    },
    flush(done) { try { flush(this, true); done(); } catch (err) { done(err); } },
  });
}
const sealing = (key) => pieces(PIECE, 0, (plain, i) => {
  const c = createCipheriv("aes-256-gcm", key, nonceOf(i), { authTagLength: TAG });
  return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
});
const opening = (key, first) => pieces(SEALED, first, (sealed, i) => {
  const d = createDecipheriv("aes-256-gcm", key, nonceOf(i), { authTagLength: TAG });
  d.setAuthTag(sealed.subarray(sealed.length - TAG));
  return Buffer.concat([d.update(sealed.subarray(0, sealed.length - TAG)), d.final()]);
});
/** Drops `skip` bytes and passes on the next `take`. */
const cut = (skip, take) => new Transform({
  transform(chunk, _e, done) {
    const from = Math.min(skip, chunk.length);
    skip -= from;
    const part = chunk.subarray(from, from + take);
    take -= part.length;
    if (part.length) this.push(part);
    done();
  },
});
const joined = (...streams) => streams.reduce((a, b) => (a.on("error", (err) => b.destroy(err)), a.pipe(b)));

/** `inner`, sealed: the rest of the service calls it as it calls the store today. */
export function sealedStore(inner, keyOf) {
  return {
    async put(key, body, call) {
      let size = 0;
      const source = Buffer.isBuffer(body) ? Readable.from([body]) : body;
      source.on("data", (c) => (size += c.length));
      await inner.put(key, joined(source, sealing(keyOf(key))), call);
      return { size };
    },
    async get(key, range) {
      if (!range) return joined(await inner.get(key), opening(keyOf(key), 0));
      const first = Math.floor(range.start / PIECE), last = Math.floor(range.end / PIECE);
      // (Past the end of a file the store gives what there is, as it does today for a range that ends beyond it.)
      const sealed = await inner.get(key, { start: first * SEALED, end: (last + 1) * SEALED - 1 });
      return joined(sealed, opening(keyOf(key), first), cut(range.start - first * PIECE, range.end - range.start + 1));
    },
    delete: (key, call) => inner.delete(key, call),
  };
}

const read = async (stream) => { const h = createHash("sha256"); let n = 0; for await (const c of stream) { h.update(c); n += c.length; } return { n, sum: h.digest("hex") }; };
const drain = async (stream) => { let n = 0; for await (const c of stream) n += c.length; return n; };
const sum = (b) => createHash("sha256").update(b).digest("hex");
/** Median wall and processor milliseconds of `fn` for both stores in turn. */
async function both(label, stores, times, fn) {
  const wall = stores.map(() => []), cpu = stores.map(() => []);
  for (let i = -1; i < times; i++) for (const [k, s] of stores.entries()) {
    const from = performance.now(), used = process.cpuUsage();
    await fn(s, i, k);
    const u = process.cpuUsage(used);
    if (i >= 0) { wall[k].push(performance.now() - from); cpu[k].push((u.user + u.system) / 1000); }
  }
  const mid = (l) => round(l.sort((a, b) => a - b)[Math.floor(l.length / 2)]);
  console.log(`${label.padEnd(40)} plain ${String(mid(wall[0])).padStart(7)} ms (cpu ${mid(cpu[0])})   sealed ${String(mid(wall[1])).padStart(7)} ms (cpu ${mid(cpu[1])})`);
}

/** As an upload arrives: 64 KB at a time. (Handed over whole, the plain store wrote 100 MB in one go and the sealed one in 1,601.) */
const arriving = (bytes) => Readable.from((function* () { for (let i = 0; i < bytes.length; i += 65_536) yield bytes.subarray(i, i + 65_536); })());

const dir = await mkdtemp(path.join(process.argv[2] ?? os.tmpdir(), "haiyo-sealed-"));
try {
  const plain = fsBlobStore(path.join(dir, "plain")), under = fsBlobStore(path.join(dir, "sealed"));
  const keys = new Map();
  const sealed = sealedStore(under, (k) => keys.get(k) ?? keys.set(k, randomBytes(32)).get(k));
  const big = randomBytes(100 * 1024 * 1024 + 12345), small = randomBytes(300 * 1024);
  for (const s of [plain, sealed]) { await s.put("big", big); await s.put("small", small); await s.put("empty", Buffer.alloc(0)); await s.put("exact", big.subarray(0, PIECE * 2)); }

  // Right before fast: whole files, the edges of pieces and 400 ranges anywhere, byte for byte.
  let right = 0, wrong = 0;
  const same = async (stream, bytes) => { const got = await read(stream); if (got.n === bytes.length && got.sum === sum(bytes)) right++; else wrong++; };
  await same(await sealed.get("big"), big);
  await same(await sealed.get("small"), small);
  await same(await sealed.get("empty"), Buffer.alloc(0));
  await same(await sealed.get("exact"), big.subarray(0, PIECE * 2));
  const r = random(7);
  const ranges = [[0, 0], [PIECE - 1, PIECE], [PIECE, PIECE * 2 - 1], [big.length - 1, big.length - 1], [big.length - PIECE, big.length - 1], ...Array.from({ length: 400 }, () => { const a = Math.floor(r() * big.length); return [a, Math.min(big.length - 1, a + Math.floor(r() * 300_000))]; })];
  for (const [start, end] of ranges) await same(await sealed.get("big", { start, end }), big.subarray(start, end + 1));
  console.log(`read back and compared: ${right} right, ${wrong} wrong`);
  // One changed byte on the disk: the read fails, it does not hand on another file.
  const bytes = []; for await (const ch of await under.get("small")) bytes.push(ch);
  const touched = Buffer.concat(bytes); touched[70_000] ^= 1;
  await under.put("touched", touched); keys.set("touched", keys.get("small"));
  console.log(`one byte changed in the store: ${await drain(await sealed.get("touched")).then(() => "NOT noticed", (e) => `refused (${e.code ?? e.message})`)}`);
  const a = (await stat(path.join(dir, "plain", "big"))).size, b = (await stat(path.join(dir, "sealed", "big"))).size;
  console.log(`size: ${a} bytes, sealed ${b} (+${b - a}, ${round((100 * (b - a)) / a)}%); a 300 KB picture +${(await stat(path.join(dir, "sealed", "small"))).size - small.length}`);

  const stores = [plain, sealed];
  await both("put 100 MB", stores, 5, async (s, i) => { await s.put(`w${i}`, arriving(big)); await s.delete(`w${i}`); });
  await both("get 100 MB", stores, 5, async (s) => drain(await s.get("big")));
  await both("put a 300 KB picture", stores, 60, async (s, i) => { await s.put(`p${i}`, arriving(small)); await s.delete(`p${i}`); });
  await both("get a 300 KB picture", stores, 60, async (s) => drain(await s.get("small")));
  await both("a video's seek: 1 MB from anywhere", stores, 100, async (s, i) => { const at = ((i + 2) * 999_983) % (big.length - 2 ** 20); await drain(await s.get("big", { start: at, end: at + 2 ** 20 - 1 })); });
  await both("2 bytes (a player's first question)", stores, 100, async (s, i) => { const at = ((i + 2) * 999_983) % (big.length - 2); await drain(await s.get("big", { start: at, end: at + 1 })); });
} finally {
  await rm(dir, { recursive: true, force: true });
}
