import multipart, { type Multipart, type MultipartFile } from "@fastify/multipart";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import type { Socket } from "node:net";
import { Readable } from "node:stream";
import { z } from "zod";
import { canSend, uploadVerdict } from "../conversations/store.ts";
import { liftBodyDeadline } from "../body-deadline.ts";
import type { Queryable } from "../db.ts";
import { AppError, notFound } from "../errors.ts";
import { perPrincipalLimit } from "../limits.ts";
import { uuidParam } from "../schemas.ts";
import { requirePrincipal } from "../session.ts";
import { whileConnected } from "../while-connected.ts";
import { isMissingBlob, newBlobKey, type BlobStore, type ByteRange } from "./blob.ts";
import { sanitizeFileName, withoutText } from "./names.ts";
import { sniff, type Sniffed } from "./sniff.ts";
import { viewedContent } from "./making/document.ts";
import { madeOf } from "./making/store.ts";
import { discardBlob, holdBlob } from "./pending.ts";
import { readingLauncher } from "./reading/gate.ts";
import { takePreviewSlot, type Launcher, type ReadKind } from "./reading/launch.ts";
import { readPage, type Page, type PageFailure } from "./reading/page.ts";
import { PREVIEW_CHARS, previewFromText } from "./reading/preview.ts";
import type { UploadSlots } from "./slots.ts";
import { createSmallPictures, SMALL_PER_ADDRESS_PER_MINUTE, SMALL_PER_PERSON_PER_MINUTE, SMALL_SIDE } from "./small.ts";
import { assertAttachmentSpace, findDownloadable, findUnsent, insertAttachment, type Downloadable } from "./store.ts";
import { withoutMetadata } from "./strip.ts";

/**
 * Uploads per principal per hour, times `RATE_LIMIT_SCALE` (design 2026-12-01 §9: 200, was 60 — an album is up to ten uploads).
 * Counted once the request holds one of its principal's slots (at most 3 at once: `slots.ts`), so an upload refused `busy` is
 * not counted.
 */
export const UPLOADS_PER_HOUR = 200;
/** The one multipart part an upload consists of. */
export const FILE_FIELD = "file";

/** Enough for every format `sniff` recognises. */
const SNIFF_BYTES = 4100;
const OPAQUE = "application/octet-stream";

/**
 * What a `Range` request header asks of a file of `size` bytes: one range (an inclusive byte range), `unsatisfiable` (416), or null — no range
 * this server answers, so the whole file is sent (a malformed header, another unit, several ranges: all allowed to be ignored). Suffix (`-n`) and
 * open-ended (`n-`) forms; an end past the file's end is clipped.
 */
export function parseRange(header: string | undefined, size: number): ByteRange | "unsatisfiable" | null {
  const m = typeof header === "string" ? /^bytes=([0-9]*)-([0-9]*)$/.exec(header.trim()) : null;
  const first = m?.[1] ?? "";
  const last = m?.[2] ?? "";
  if (!m || (first === "" && last === "")) return null;
  // (BigInt: a number of any length compares exactly; past what a number holds it is no different from any other start past the end.)
  const length = BigInt(size);
  if (first === "") {
    const n = BigInt(last);
    if (n === 0n) return "unsatisfiable";
    if (size === 0) return null; // a suffix of an empty file is the whole (empty) file
    return { start: n >= length ? 0 : size - Number(n), end: size - 1 };
  }
  const start = BigInt(first);
  if (last !== "" && BigInt(last) < start) return null;
  if (start >= length) return "unsatisfiable";
  const end = last === "" ? length - 1n : BigInt(last) < length - 1n ? BigInt(last) : length - 1n;
  return { start: Number(start), end: Number(end) };
}

/** Whatever a file holds, a browser takes it for what it is sent as and runs nothing of it. */
const INERT = {
  "x-content-type-options": "nosniff",
  "content-security-policy": "sandbox; default-src 'none'",
} as const;

const DOWNLOAD_HEADERS = {
  ...INERT,
  "cache-control": "private, no-store",
  // A browser plays and seeks a video or an audio file only through byte ranges.
  "accept-ranges": "bytes",
} as const;

// --- names ------------------------------------------------------------------------------------

// (`sanitizeFileName`, `FILE_NAME_MAX_CHARS`: names.ts — the one cleaning of a file's name, an upload's and a file an Agent writes.)

/**
 * `inline` or `attachment` with the name twice: a printable-ASCII fallback (anything else, quotes,
 * backslashes and percent signs become `_`) and the exact name as RFC 5987 `filename*=UTF-8''…`.
 * Nothing in the name can end the header or the parameter.
 */
export function contentDisposition(name: string, inline: boolean): string {
  // The ASCII name for a client that does not read `filename*`: the name with what is unsafe replaced; when nothing of it is a letter or
  // a digit (a Chinese name would be "___.png") it is `file` with the real extension.
  const extension = /\.[A-Za-z0-9]{1,10}$/.exec(name)?.[0] ?? "";
  const stem = name.slice(0, name.length - extension.length).replace(/[^\x20-\x7e]|["\\%]/gu, "_");
  const fallback = /[A-Za-z0-9]/.test(stem) ? `${stem}${extension}` : `file${extension}`;
  const encoded = encodeURIComponent(name.replace(/\p{Cs}/gu, "\uFFFD")).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${inline ? "inline" : "attachment"}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

// --- receiving an upload ----------------------------------------------------------------------

/** Markup and script stay opaque even when recognised (an SVG with an XML prolog sniffs as application/xml). */
const MARKUP = /^text\/|xml|html|svg|script/i;

/** What the server serves the bytes as, decided from their first bytes only. */
async function decideType(head: Buffer): Promise<Sniffed> {
  const found = await sniff(head);
  if (found.inline) return found;
  return { mime: MARKUP.test(found.mime) ? OPAQUE : found.mime, inline: false };
}

class TooLarge extends Error {}
/** The request body ended early or was malformed while the file streamed. */
class BrokenUpload extends Error {}

/**
 * Passes the file through unchanged, counting it and keeping its first bytes for sniffing. Stops (and
 * so tears down the source) the moment it passes `maxBytes` — nothing waits for the rest of the body.
 */
function metered(file: MultipartFile["file"], maxBytes: number): { stream: Readable; size: () => number; head: () => Buffer } {
  let size = 0;
  let head = Buffer.alloc(0);
  async function* pass() {
    try {
      for await (const chunk of file as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > maxBytes) throw new TooLarge();
        if (head.length < SNIFF_BYTES) head = Buffer.concat([head, chunk.subarray(0, SNIFF_BYTES - head.length)]);
        yield chunk;
      }
    } catch (err) {
      throw err instanceof TooLarge ? err : new BrokenUpload("upload stream failed", { cause: err });
    }
  }
  return { stream: Readable.from(pass()), size: () => size, head: () => head };
}

const invalid = () => new AppError(400, "invalid_request");

/** The next multipart part, or null at the end. Any parser error — malformed body, a part beyond the one allowed — is 400. */
async function nextPart(parts: AsyncIterableIterator<Multipart>): Promise<Multipart | null> {
  try {
    const r = await parts.next();
    return r.done ? null : r.value;
  } catch {
    throw invalid();
  }
}

export interface UploadDeadlines {
  /** No body bytes for this long: cut off. */
  idleMs: number;
  /** Still receiving the body after this long: cut off. */
  totalMs: number;
}

interface Deadline {
  /** Rejects (with `BrokenUpload`) when a deadline passes; never resolves. */
  expired: Promise<never>;
  disarm(): void;
}

/**
 * Cuts off a client that stalls while sending the body: idle for `idleMs`, or still sending after
 * `totalMs`. On expiry it destroys the request (for an unfinished request that destroys the socket),
 * destroys the file stream being stored (`onExpire`), and rejects `expired`, so whatever the receiving
 * code awaits settles even if the parser never hears of the destroyed request. Disarms itself once the
 * body is complete. Arm it only once the body is being consumed (a 'data' listener on a request nobody
 * reads would set it flowing into the void).
 */
function armDeadlines(req: FastifyRequest, { idleMs, totalMs }: UploadDeadlines, onExpire: (err: Error) => void): Deadline {
  let fail!: (err: Error) => void;
  const expired = new Promise<never>((_, reject) => (fail = reject));
  expired.catch(() => {}); // observed through the races below; never an unhandled rejection
  const cutOff = (why: string) => () => {
    req.log.info({ why }, "upload cut off");
    const err = new BrokenUpload(`upload cut off: ${why}`);
    req.raw.destroy();
    onExpire(err);
    fail(err);
  };
  const idle = setTimeout(cutOff("idle"), idleMs);
  const total = setTimeout(cutOff("too slow"), totalMs);
  const onData = () => void idle.refresh();
  const disarm = () => {
    clearTimeout(idle);
    clearTimeout(total);
    req.raw.off("data", onData);
    req.raw.off("end", disarm);
  };
  req.raw.on("data", onData);
  req.raw.once("end", disarm);
  return { expired, disarm };
}

/** `p`, unless the deadline passes first (then 400, like any broken upload). */
async function beforeDeadline<T>(p: Promise<T>, deadline: Deadline): Promise<T> {
  try {
    return await Promise.race([p, deadline.expired]);
  } catch (err) {
    if (err instanceof BrokenUpload) throw invalid();
    throw err;
  }
}

/**
 * Streams the upload's single file part into the blob store under `key`, enforcing the cap while it
 * streams and the deadlines while the body arrives. 400 for any other shape (a field, a second part,
 * no part, another part name, a broken or cut-off body, a client already gone), 413 `too_large` past
 * the cap. The caller discards the blob if this throws.
 */
async function receiveFile(
  req: FastifyRequest,
  blobs: BlobStore,
  key: string,
  deadlines: UploadDeadlines,
  maxBytes: number,
): Promise<{ name: string; size: number; head: Buffer }> {
  // A client that left while the pre-check ran will never produce another event on its request: the
  // parser, which only starts listening below, would wait for it forever.
  if (req.raw.destroyed) throw invalid();
  // `parts()` is a generator: nothing runs until the first `next()`, which (synchronously, in this same
  // turn, so no event can slip between the check above and it) attaches the parser's listeners and pipes
  // the body into it.
  const parts = req.parts();
  const first = nextPart(parts);
  let file: Readable | undefined;
  // The upload is let in: its own deadlines take over from the body deadline every request starts under.
  liftBodyDeadline(req);
  const deadline = armDeadlines(req, deadlines, (err) => file?.destroy(err));
  try {
    const part = await beforeDeadline(first, deadline);
    if (part?.type !== "file" || part.fieldname !== FILE_FIELD) throw invalid();
    file = part.file;
    const meter = metered(part.file, maxBytes);
    try {
      // Settles on expiry too: `onExpire` destroys the file stream it reads.
      await blobs.put(key, meter.stream);
    } catch (err) {
      if (err instanceof TooLarge) throw new AppError(413, "too_large");
      if (err instanceof BrokenUpload) throw invalid();
      throw err;
    }
    if (part.file.truncated) throw new AppError(413, "too_large"); // the parser's own cap, a backstop
    if (await beforeDeadline(nextPart(parts), deadline)) throw invalid();
    return { name: sanitizeFileName(part.filename), size: meter.size(), head: meter.head() };
  } finally {
    deadline.disarm();
  }
}

/**
 * This request's claim on its principal's upload slot, given back exactly once: by the handler when it
 * ends, or as soon as the client's connection closes, whichever is first — so a handler still waiting
 * on something after its client vanished does not keep the slot. The listener is attached before the
 * handler's first await; a client already gone gets no slot.
 */
function claimSlot(req: FastifyRequest, slots: UploadSlots) {
  const socket = req.raw.socket as Socket | undefined;
  let holder: string | null = null;
  let gone = false;
  const giveBack = () => {
    if (holder !== null) slots.release(holder);
    holder = null;
  };
  const onClose = () => {
    gone = true;
    giveBack();
  };
  socket?.once("close", onClose);
  return {
    take(principalId: string): void {
      if (gone || socket?.destroyed || req.raw.destroyed) throw invalid(); // nobody is left to answer
      // Every slot of the person's in use (by any of their tabs): `busy`, apart from the hourly limit's plain 429 — a client
      // waits for one of its own uploads to end and tries again; nothing was counted.
      if (slots.take(principalId) !== "taken") throw new AppError(429, "rate_limited", { reason: "busy" });
      holder = principalId;
    },
    done(): void {
      giveBack();
      socket?.off("close", onClose);
    },
  };
}

/** After a refusal in mid-body: detach the parser and let the rest drain unread, so the answer goes out now. */
function stopReading(req: FastifyRequest): void {
  req.raw.unpipe();
  req.raw.resume();
}

// --- routes -----------------------------------------------------------------------------------

const attachmentView = z.object({ id: z.string(), name: z.string(), size: z.number(), inline: z.boolean() });

export const PREVIEW_WAIT_MS = 2_000;

/** How long a person's view of a file may take, the wait for the reader included, and the most of the file it shows (code points). */
export const VIEW_WAIT_MS = 10_000;
export const VIEW_CHARS = 16_000;

/**
 * The file's first `chars` characters by a read that gives way: it waits behind other such reads — a person's view behind an Agent's too,
 * an upload's preview never —, and an Agent's stops it (`busy`). One deadline of `waitMs` covers the wait for the slot, both reads of
 * the blob and the child (`timeout`), and a client that left ends it too: the child stops and the slot goes to the next file. The answer
 * can go out as soon as the read is given up; the slot is released by `readPage` itself only once its child is gone.
 */
async function readGivingWay(
  req: FastifyRequest,
  blobs: BlobStore,
  file: Downloadable,
  { waitMs, chars, launcher, recheck, again, view }: { waitMs: number; chars: number; launcher: Launcher | null; recheck?: () => Promise<Downloadable | null>; again?: boolean; view?: boolean },
): Promise<Page> {
  const controller = new AbortController();
  const { signal } = controller;
  const stopped = new Promise<Page>((resolve) => {
    signal.addEventListener("abort", () => resolve({ ok: false, code: signal.reason === "busy" ? "busy" : "timeout" }), { once: true });
  });
  const timer = setTimeout(() => controller.abort("slow"), waitMs);
  const gone = () => controller.abort("gone");
  req.raw.once("close", gone);
  // (Who left before the line above makes no other event.)
  if (req.raw.socket?.destroyed) gone();
  try {
    const take = () => takePreviewSlot(signal, () => controller.abort("busy"), recheck !== undefined);
    const page = await Promise.race([readPage(blobs, file, { from: 0, chars, signal, view }, { launcher, take, recheck, again }), stopped]);
    return signal.aborted ? await stopped : page;
  } finally {
    clearTimeout(timer);
    req.raw.off("close", gone);
  }
}

/** An upload gets one chance at the reader. */
async function uploadPreview(req: FastifyRequest, blobs: BlobStore, file: Downloadable) {
  if (withoutText(file)) return null;
  let kind: ReadKind | "unknown" = "unknown";
  let outcome: "made" | "none" | "busy" | "off" | "slow" | "failed" = "failed";
  try {
    const launcher = readingLauncher();
    if (!launcher) {
      outcome = "off";
      return null;
    }
    const page = await readGivingWay(req, blobs, file, { waitMs: PREVIEW_WAIT_MS, chars: PREVIEW_CHARS, launcher });
    if (!page.ok) {
      outcome = page.code === "busy" ? "busy" : page.code === "failed" || page.code === "missing" ? "failed" : page.code === "timeout" ? "slow" : "none";
      return null;
    }
    kind = page.kind;
    const preview = previewFromText(kind, page.text, page.end);
    outcome = preview ? "made" : "none";
    return preview;
  } finally {
    req.log.info({ metric: "file_preview", outcome, kind });
  }
}

const fileTextView = z.object({ kind: z.enum(["xlsx", "docx", "pptx", "text", "markdown"]), text: z.string(), end: z.boolean(), pictures: z.literal(true).optional() });

/** What a view or a small picture that cannot be given is answered with, by the reader's code: the file itself cannot be read (413, 422), or not now (503). */
const VIEW_REFUSED: Readonly<Record<PageFailure, number>> = {
  missing: 404,
  not_seen: 404,
  too_big: 413,
  damaged: 422,
  not_document: 422,
  encoding: 422,
  old: 422,
  encrypted: 422,
  busy: 503,
  timeout: 503,
  failed: 503,
  off: 503,
};

/**
 * The beginning of the Word document `id` an Agent made here, as the Markdown it was written from: nothing has to be read. Null for any other file.
 */
async function madeText(db: Queryable, id: string): Promise<z.infer<typeof fileTextView> | null> {
  const made = await madeOf(db, id);
  if (made?.kind !== "docx") return null;
  const chars = Array.from(viewedContent(made));
  return { kind: "markdown", text: chars.slice(0, VIEW_CHARS).join(""), end: chars.length <= VIEW_CHARS, ...(made.pictures.length > 0 ? { pictures: true } : {}) };
}

/**
 * The beginning of `file` as text, for the person who opened it: a Word document as its plain lines, or as Markdown (`markdown`). `recheck`
 * asks again whether they may, once the read has waited or starts over.
 */
async function viewText(req: FastifyRequest, blobs: BlobStore, file: Downloadable, markdown: boolean, recheck: () => Promise<Downloadable | null>): Promise<z.infer<typeof fileTextView>> {
  if (withoutText(file)) throw new AppError(422, "not_document");
  let kind: ReadKind | "unknown" = "unknown";
  let outcome: "shown" | PageFailure = "failed";
  try {
    // (What a store or a parser says when it fails may hold a path or the file's own words: only the code leaves here.)
    const until = Date.now() + VIEW_WAIT_MS;
    const read = (again: boolean) => readGivingWay(req, blobs, file, { waitMs: until - Date.now(), chars: VIEW_CHARS, launcher: readingLauncher(), recheck, again, view: markdown }).catch((): Page => ({ ok: false, code: "failed" }));
    let page = await read(false);
    // Stopped for an Agent's read or an upload's preview: the person still waits, so it starts again behind them. Every try waits for its
    // turn, and all of them together have the one deadline.
    while (!page.ok && page.code === "busy") page = await read(true);
    if (!page.ok) {
      outcome = page.code;
      if (page.code === "not_seen") throw notFound();
      throw new AppError(VIEW_REFUSED[page.code], page.code);
    }
    outcome = "shown";
    kind = page.kind;
    return { kind, text: page.text, end: page.end, ...(page.pictures ? { pictures: true } : {}) };
  } finally {
    req.log.info({ metric: "file_view", outcome, kind });
  }
}

export function registerAttachmentRoutes(app: FastifyInstance): void {
  const { db, config, blobs, uploads } = app.deps;

  const uploadLimit = perPrincipalLimit(app, UPLOADS_PER_HOUR, "1 hour");

  const deadlines: UploadDeadlines = { idleMs: config.uploadIdleTimeoutMs, totalMs: config.uploadTotalTimeoutMs };

  /** After the cheap checks: hold a key, stream the file, then re-check and insert under the send locks. */
  async function acceptUpload(req: FastifyRequest, reply: FastifyReply, conversationId: string, uploaderId: string) {
    // Refuse what is obviously refused before reading a byte of the body: the answers a send gets.
    const sending = await canSend(db, conversationId, uploaderId, config);
    if (!sending) throw notFound();
    const verdict = uploadVerdict(sending);
    if (!verdict.ok) throw new AppError(403, "cannot_send", { reason: verdict.reason });
    await assertAttachmentSpace(db, config, uploaderId);

    // Recorded before the first byte is written, so no blob ever exists unaccounted for (pending.ts).
    const key = newBlobKey("att");
    await holdBlob(db, key);
    let file: { name: string; size: number; head: Buffer };
    try {
      file = await receiveFile(req, blobs, key, deadlines, config.attachmentMaxBytes);
    } catch (err) {
      stopReading(req);
      await discardBlob({ db, blobs }, key, req.log);
      throw err;
    }

    // The blob the row will name: the one received, or its copy without metadata (`withoutMetadata` has then discarded the received one).
    let blobKey = key;
    try {
      const { mime, inline } = await decideType(file.head);
      // A picture shown in chat (the four `inline` types: how the service alone tells a picture from a document — there is no "send as a
      // file") loses what its file says of where, when and with what it was taken before anyone can fetch it (strip.ts; security review
      // S3-2). Every other file is the person's document, kept as sent.
      const kept = inline ? await withoutMetadata({ db, blobs }, key, file.size, req.log) : { key, size: file.size };
      blobKey = kept.key;
      const storedFile = { blobKey, name: file.name, size: kept.size, mime, inline };
      // Even a failure logging the attempt must stay out of the cleanup that discards a failed upload's bytes.
      const preview = await uploadPreview(req, blobs, storedFile).catch(() => null);
      // The right to send may have gone while the bytes streamed: re-checked under the send locks.
      const stored = await db.tx((t) => insertAttachment(t, { conversationId, uploaderId, ...storedFile, preview }, config));
      return reply.code(201).send(stored);
    } catch (err) {
      await discardBlob({ db, blobs }, blobKey, req.log);
      throw err;
    }
  }

  // Multipart parsing exists only in this scope. Its parser reads nothing: the handler streams the body.
  void app.register(async (scope) => {
    await scope.register(multipart, {
      // The cap itself is enforced while streaming (`metered`); the parser's limits shape the request.
      limits: { fileSize: config.attachmentMaxBytes + 1, files: 1, fields: 0, parts: 1, headerPairs: 20 },
    });

    scope.withTypeProvider<ZodTypeProvider>().post(
      "/api/conversations/:id/attachments",
      {
        // Only multipart/form-data gets here (`preValidation`), and its parser reads nothing, so there is no
        // parsed body (Fastify validates an absent body as null). The body's shape — exactly one file part
        // named "file" — is checked as it streams, with 400 before anything is kept.
        schema: {
          params: z.object({ id: uuidParam }),
          querystring: z.object({}),
          body: z.null(),
          response: { 201: attachmentView },
        },
        preValidation: async (req) => {
          if (!req.isMultipart()) throw invalid();
        },
      },
      async (req, reply) => {
        const slot = claimSlot(req, uploads); // before the first await
        try {
          const me = await requirePrincipal(req);
          // The slot first, then the hour (design 2026-12-01 §4.4): a `busy` refusal costs nothing of the hourly budget.
          slot.take(me.id);
          await uploadLimit(req, me.id);
          return await acceptUpload(req, reply, req.params.id, me.id);
        } finally {
          slot.done();
        }
      },
    );
  });

  const downloadSchema = { params: z.object({ id: uuidParam }), querystring: z.object({}) };

  /** The attachment the caller may download now (the same 404 for everything else). */
  async function downloadable(req: FastifyRequest<{ Params: { id: string } }>): Promise<Downloadable> {
    const me = await requirePrincipal(req);
    const found = (await findDownloadable(db, me.id, req.params.id)) ?? (await findUnsent(db, me.id, req.params.id));
    if (!found) throw notFound();
    return found;
  }
  const downloadHeaders = (found: Downloadable) => ({
    ...DOWNLOAD_HEADERS,
    "content-type": found.mime,
    "content-length": String(found.size),
    "content-disposition": contentDisposition(found.name, found.inline),
  });

  // Declared before the GET, so Fastify does not derive a HEAD from it (that one would open and drain the
  // whole blob). The same decision and headers; the blob is not touched.
  // `/:name` is only a name for the address (a browser titles a tab and names a saved file from the last part of it):
  // it is read by nothing, and who may fetch is decided by the id alone.
  for (const url of ["/api/attachments/:id", "/api/attachments/:id/:name"]) {
    const schema = url.endsWith(":name") ? { ...downloadSchema, params: downloadSchema.params.extend({ name: z.string().min(1).max(512) }) } : downloadSchema;
    app.withTypeProvider<ZodTypeProvider>().head(url, { schema }, async (req, reply) => {
      const found = await downloadable(req);
      return reply.headers(downloadHeaders(found)).send();
    });

    app.withTypeProvider<ZodTypeProvider>().get(url, { schema }, async (req, reply) => serve(req, reply, await downloadable(req)));
  }

  // A path of its own beside the downloads: under theirs it would be one of the names `/:name` takes. `?view=markdown`: a Word document
  // somebody sent comes as Markdown. Only a page that knows what to do when it cannot draw that asks for it; without it, it is its lines.
  const viewSchema = { ...downloadSchema, querystring: z.object({ view: z.literal("markdown").optional() }), response: { 200: fileTextView } };
  app.withTypeProvider<ZodTypeProvider>().get("/api/attachment-text/:id", { schema: viewSchema }, async (req) => {
    const me = await requirePrincipal(req);
    const allowed = () => findDownloadable(db, me.id, req.params.id);
    const found = await allowed();
    if (!found) throw notFound();
    const made = await madeText(db, req.params.id);
    if (made === null) return viewText(req, blobs, found, req.query.view === "markdown", allowed);
    req.log.info({ metric: "file_view", outcome: "shown", kind: made.kind });
    return made;
  });

  /** The answer where the row of a sent file is there and its bytes are not. */
  function missing(req: FastifyRequest<{ Params: { id: string } }>): AppError {
    req.log.error({ attachmentId: req.params.id }, "the blob of a sent attachment is missing");
    return notFound();
  }

  /** The file `found` (its whole bytes, or the one range asked), with the download headers. */
  async function serve(req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply, found: Downloadable) {
    // A range is honoured only when the request carries no validator it would have to match (`If-Range`: this server keeps none).
    const asked = req.headers["if-range"] === undefined ? parseRange(req.headers.range, found.size) : null;
    if (asked === "unsatisfiable") {
      return reply
        .code(416)
        .headers({ ...DOWNLOAD_HEADERS, "content-range": `bytes */${found.size}`, "content-length": "0" })
        .send();
    }
    let body: Readable;
    try {
      body = await blobs.get(found.blobKey, asked ?? undefined);
    } catch (err) {
      if (!isMissingBlob(err)) throw err;
      throw missing(req);
    }
    if (asked) {
      return reply
        .code(206)
        .headers({ ...downloadHeaders(found), "content-length": String(asked.end - asked.start + 1), "content-range": `bytes ${asked.start}-${asked.end}/${found.size}` })
        .send(body);
    }
    return reply.headers(downloadHeaders(found)).send(body);
  }

  /**
   * A picture's original (design 2026-12-07 "Original, kept for download"; migration 094): `:id` is the picture's attachment id. Who
   * may fetch it is decided by the picture's own route's one statement (`findDownloadable`, asked `withOriginal`): the same 404 for
   * everyone else, and for a picture (or any file) that has no original. Served as a download (`attachment`), named 图片原图 with the
   * extension of the type the decoder read; the neighbouring routes' headers (nosniff, no-store, sandbox), ranges and HEAD; no rate
   * limit (they have none).
   */
  async function originalOf(req: FastifyRequest<{ Params: { id: string } }>): Promise<Downloadable> {
    const me = await requirePrincipal(req);
    const found = await findDownloadable(db, me.id, req.params.id, null, false, true);
    if (!found?.original) throw notFound();
    const { key, size, mime } = found.original;
    return { blobKey: key, name: `${ORIGINAL_NAME}.${ORIGINAL_EXTENSION[mime] ?? "bin"}`, size, mime, inline: false };
  }
  const originalUrl = "/api/pictures/:id/original";
  app.withTypeProvider<ZodTypeProvider>().head(originalUrl, { schema: downloadSchema }, async (req, reply) => reply.headers(downloadHeaders(await originalOf(req))).send());
  app.withTypeProvider<ZodTypeProvider>().get(originalUrl, { schema: downloadSchema }, async (req, reply) => serve(req, reply, await originalOf(req)));

  /**
   * The picture small (small.ts), for whoever may see it. The caller keeps it and asks each time whether it is still theirs to see: 304,
   * and nothing is read. A grid asks once a tile, so its limits are its own, apart from the ceiling of the address (app.ts): scrolling
   * through a large chat takes nothing from reading and sending. No HEAD: it would make the picture to send nothing.
   */
  const smallPicture = createSmallPictures(blobs);
  const smallLimit = perPrincipalLimit(app, SMALL_PER_PERSON_PER_MINUTE);
  const smallPerAddress = { max: Math.max(1, Math.round(SMALL_PER_ADDRESS_PER_MINUTE * app.deps.config.rateLimitScale)), timeWindow: "1 minute" };
  app.withTypeProvider<ZodTypeProvider>().get("/api/pictures/:id/small", { schema: downloadSchema, exposeHeadRoute: false, config: { rateLimit: smallPerAddress } }, async (req, reply) => {
    const me = await requirePrincipal(req);
    await smallLimit(req, me.id);
    const allowed = async () => {
      const found = await findDownloadable(db, me.id, req.params.id);
      return found?.inline ? found : null;
    };
    if ((await allowed()) === null) throw notFound();
    const etag = `"${req.params.id}-${SMALL_SIDE}"`;
    const headers = { ...INERT, "cache-control": "private, no-cache", etag };
    const kept = (req.headers["if-none-match"] ?? "").split(",").some((tag) => tag.trim().replace(/^W\//, "") === etag);
    if (kept) return reply.code(304).headers(headers).send();
    const made = await whileConnected(req, (signal) => smallPicture(me.id, allowed, signal));
    if (made === "missing") throw missing(req);
    if (made === "not_seen") throw notFound();
    if (typeof made === "string") throw new AppError(VIEW_REFUSED[made], made);
    return reply.headers({ ...headers, "content-type": "image/webp", "content-length": String(made.length) }).send(made);
  });
}

/** A picture's original's download name, before its extension. */
export const ORIGINAL_NAME = "图片原图";
/** The extension of each type an original can have (the four the re-encode decodes). */
const ORIGINAL_EXTENSION: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
