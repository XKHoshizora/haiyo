import { isUtf8 } from "node:buffer";
import { readPrefix } from "../../agents/context.ts";
import { CALL_ATTACHMENT_MAX_BYTES, fileText, startsLikeText, UTF8_MAX_BYTES_PER_CHAR } from "../../agents/runtime/context.ts";
import type { BlobStore } from "../blob.ts";
import type { Downloadable } from "../store.ts";
import { readingLauncher } from "./gate.ts";
import { extract, extractBytes, TABLE_OUTPUT_MAX_BYTES, takeSlot, type Extracted, type Launcher, type ReadFailure, type Slot } from "./launch.ts";

/** Characters of a file the tool reads into at most (`from` may not go past them). */
export const FILE_READ_MAX_CHARS = 1_000_000;

/** A zip's first bytes (every .docx, .xlsx and .pptx), and an old Office file's (.doc, .xls, .ppt). */
const ZIP_START = [0x50, 0x4b, 0x03, 0x04];
const OLE_START = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
/** UTF-16's byte-order marks: such a text is full of NULs, and saved again as UTF-8 it is read (text.ts). */
const UTF16_STARTS = [[0xff, 0xfe], [0xfe, 0xff]];
const startsWith = (bytes: Uint8Array, start: readonly number[]) => start.every((b, i) => bytes[i] === b);

/** The stream an encrypted Word, Excel or PowerPoint file keeps its package in (MS-OFFCRYPTO), as an old container's directory names it. */
const ENCRYPTED_PACKAGE = Buffer.from("EncryptedPackage\0", "utf16le");
/** The names of a modern Office file: one in the old container is, as Office writes them, encrypted. */
const MODERN_OFFICE_NAME = /\.(docx|docm|xlsx|xlsm|pptx|pptm)$/i;

/** What the sniffer calls such a file when its first bytes say so (attachments/sniff.ts). */
const MODERN_OFFICE_MIME = /^application\/vnd\.openxmlformats-officedocument\./;

/**
 * Whether `readPage` has something to say of a file whose bytes are not UTF-8 text, from its first bytes (`head`) alone and with no
 * child: a modern Office file, an old or an encrypted one or UTF-16 text (not read, but the answer says what its sender can do about it),
 * or bytes with no NUL, which may be text in an old encoding. Anything else — an archive, a program — is no document, and nothing but
 * UTF-8 text is read while reading is off.
 */
export function mayBeDocument(head: Uint8Array, file: Pick<Downloadable, "name" | "mime">): boolean {
  if (readingLauncher() === null) return false;
  if (startsWith(head, ZIP_START)) return MODERN_OFFICE_NAME.test(file.name) || MODERN_OFFICE_MIME.test(file.mime);
  return startsWith(head, OLE_START) || UTF16_STARTS.some((bom) => startsWith(head, bom)) || !head.includes(0);
}

/**
 * Whether an old Office container (`OLE_START`) is an encrypted modern Office file: a directory entry of the bytes read so far — 128
 * bytes each, from the first sector (byte 512) on — names the stream `EncryptedPackage` (its name's length in bytes after it, a stream
 * by type); or else its name is a modern Office file's.
 */
function encryptedOffice(head: Uint8Array, name: string): boolean {
  const bytes = Buffer.from(head.buffer, head.byteOffset, head.byteLength);
  for (let at = 512; at + 128 <= bytes.length; at += 128) {
    if (bytes.readUInt16LE(at + 64) === ENCRYPTED_PACKAGE.length && bytes[at + 66] === 2 && bytes.subarray(at, at + ENCRYPTED_PACKAGE.length).equals(ENCRYPTED_PACKAGE)) return true;
  }
  return MODERN_OFFICE_NAME.test(name);
}

export type PageFailure = ReadFailure | "missing" | "off" | "old" | "encrypted" | "busy" | "not_seen";
export type Page = Extracted | { ok: false; code: PageFailure };
/** A table somebody sent, whole: a workbook's cells as xlsx.ts writes them for our own code, or a delimited text, in UTF-8. */
export type TableBytes = { ok: true; kind: "xlsx" | "text"; bytes: Uint8Array } | { ok: false; code: PageFailure };

type AgentReader = { recheck: () => Promise<Downloadable | null>; onChild: (code: ReadFailure | "ok" | "untrusted", ms: number) => void };
type Reader =
  // An upload's preview and a person's view take their disposable slot only for a child too (a UTF-8 text never needs one), in their
  // own way (launch.ts `takePreviewSlot`): null means busy. A view's right to read may have gone while it waited, or since the try that
  // an Agent's read stopped (`again`: this one starts over): `recheck`; an upload's preview is its own uploader's. No launcher: reading is
  // off here, and only UTF-8 text is read.
  | { launcher: Launcher | null; take: () => Promise<Slot | null>; recheck?: () => Promise<Downloadable | null>; again?: boolean }
  // An Agent takes a slot only for a child. Its right to read may have gone while it waited.
  | AgentReader;

/**
 * One page [from, chars) for read_file, an upload or a person's view. The first bytes decide whether UTF-8 alone will do.
 * Only a zip needs the whole file. The old encodings need the same head for every page to keep their positions.
 * `view`: a Word document as Markdown, for a person's eyes (docx-view.ts); never set for an Agent.
 */
export async function readPage(
  blobs: BlobStore,
  found: Pick<Downloadable, "blobKey" | "name" | "size">,
  { from, chars, signal, view = false }: { from: number; chars: number; signal: AbortSignal; view?: boolean },
  reader: Reader,
): Promise<Page> {
  const got = await readPrefix(blobs, found.blobKey, Math.min(found.size, chars * UTF8_MAX_BYTES_PER_CHAR), { probe: startsLikeText, signal });
  if (got === null) return { ok: false, code: "missing" };
  const text = fileText(got.data, got.complete, chars);
  if (text !== null) {
    // Only the file's own characters belong on the page. fileText adds its mark after them when it cut the text.
    const shown = Array.from(text.text);
    return { ok: true, kind: "text", text: shown.slice(from, text.chars).join(""), end: shown.length === text.chars };
  }
  return inChild(blobs, found, got.data, FILE_READ_MAX_CHARS * UTF8_MAX_BYTES_PER_CHAR, signal, reader, async (launcher, office, bytes) => {
    const out = await extract(launcher, office ? { kind: "office", from, chars, ...(view ? { view } : {}) } : { kind: "text", from, chars, complete: bytes.complete }, bytes.data, signal);
    const trusted = out.ok && (out.text === "" || fileText(Buffer.from(out.text, "utf8"), true, Number.MAX_SAFE_INTEGER)?.text === out.text) && Array.from(out.text).length <= chars - from;
    return out.ok && !trusted ? "untrusted" : out;
  });
}

/** How many of a text's first bytes say that it is one (the rest is only asked to be UTF-8). */
const HEAD_BYTES = 4096;

/**
 * A whole table somebody sent, for the making worker (making/sent.ts): decided by the first bytes and by who may read as `readPage` decides
 * it, read by the same child, and handed on as bytes. Nothing of it is made into words here, on the service's own thread. A file that
 * cannot be had whole is too big: half a table has wrong sums.
 */
export async function readTable(blobs: BlobStore, found: Pick<Downloadable, "blobKey" | "name" | "size">, signal: AbortSignal, reader: AgentReader): Promise<TableBytes> {
  if (found.size > CALL_ATTACHMENT_MAX_BYTES) return { ok: false, code: "too_big" };
  const got = await readPrefix(blobs, found.blobKey, found.size, { probe: startsLikeText, signal });
  if (got === null) return { ok: false, code: "missing" };
  if (got.complete && startsLikeText(got.data.subarray(0, HEAD_BYTES)) && isUtf8(got.data)) return { ok: true, kind: "text", bytes: got.data };
  return inChild(blobs, found, got.data, found.size, signal, reader, async (launcher, office, bytes) => {
    const page = { from: 0, chars: TABLE_OUTPUT_MAX_BYTES, raw: true } as const;
    const out = await extractBytes(launcher, office ? { kind: "office", ...page } : { kind: "text", ...page, complete: bytes.complete }, bytes.data, signal);
    if (!out.ok) return out;
    if (!out.end) return { ok: false, code: "too_big" };
    return out.kind === "xlsx" || out.kind === "text" ? { ok: true, kind: out.kind, bytes: out.body } : "untrusted";
  });
}

/**
 * What is no UTF-8 text, read by a child: an Office file whole, or the first `most` bytes of a text in an old encoding. `head`, the file's
 * first bytes, says which, or that it is neither; `run` starts the child and says what came of it (`untrusted`: nothing to go on).
 */
async function inChild<T extends { ok: true }>(
  blobs: BlobStore,
  found: Pick<Downloadable, "blobKey" | "name" | "size">,
  head: Uint8Array,
  most: number,
  signal: AbortSignal,
  reader: Reader,
  run: (launcher: Launcher, office: boolean, bytes: { data: Buffer; complete: boolean }) => Promise<T | { ok: false; code: ReadFailure } | "untrusted">,
): Promise<T | { ok: false; code: PageFailure }> {
  const office = startsWith(head, ZIP_START);
  const old = startsWith(head, OLE_START);
  const launcher = "launcher" in reader ? reader.launcher : readingLauncher();
  if (launcher === null) return { ok: false, code: office || old ? "off" : "not_document" };
  if (old) return { ok: false, code: encryptedOffice(head, found.name) ? "encrypted" : "old" };
  if (office && found.size > CALL_ATTACHMENT_MAX_BYTES) return { ok: false, code: "too_big" };

  const slot = "take" in reader ? await reader.take() : await takeSlot(signal);
  if (slot === null) return { ok: false, code: "busy" };
  try {
    const since = slot.waited || ("again" in reader && reader.again === true);
    if (since && reader.recheck && (await reader.recheck()) === null) return { ok: false, code: "not_seen" };
    let bytes: { data: Buffer; complete: boolean } | null;
    try {
      bytes = await readPrefix(blobs, found.blobKey, office ? found.size : Math.min(found.size, most), { signal });
    } catch (err) {
      if (signal.aborted) throw err;
      return { ok: false, code: "failed" };
    }
    if (bytes === null) return { ok: false, code: "missing" };
    // A stored Office file longer than its record says is none of the file's doing.
    if (office && !bytes.complete) return { ok: false, code: "failed" };
    const started = Date.now();
    const out = await run(launcher, office, bytes);
    if ("onChild" in reader) reader.onChild(out === "untrusted" ? out : out.ok ? "ok" : out.code, Date.now() - started);
    return out === "untrusted" ? { ok: false, code: "failed" } : out;
  } finally {
    slot.release();
  }
}
