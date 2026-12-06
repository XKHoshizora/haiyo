import { createHmac } from "node:crypto";
import { RunNotRunning } from "../agents/runtime/port.ts";
import { newBlobKey, type BlobStore } from "../attachments/blob.ts";
import { discardBlob, holdBlob } from "../attachments/pending.ts";
import { ReencodeRefused, reencodeImage } from "../attachments/reencode.ts";
import type { GeneratedOriginal } from "../attachments/store.ts";
import type { Config } from "../config.ts";
import type { Db, Tx } from "../db.ts";
import type { AttachmentRef } from "../messages/model.ts";
import { createBreaker, type Breaker } from "./breaker.ts";
import type { ImageEngine } from "./engine.ts";
import { closeRecord, markDispatched, markStored, recordFor, reserve, storeGenerated, type ClosedState, type PictureRecord } from "./records.ts";
import { fuseMicroUsd, quoteOf, type Quote } from "./settings.ts";

/**
 * The picture pipeline (pictures in chat, design 2026-12-07 §5, §8, §9): from a prompt to a `stored` picture, for one owner message.
 * In this order, each step's refusal ending it there:
 *
 *  1. the reply was not aborted, the site breaker is closed (`unavailable`), and the reply has time for a request (`not_made`) —
 *     nothing is written;
 *  2. under the run's locks: the message's record, if it has one, is the answer (`exists`: one picture per owner message, and nothing
 *     is ever sent twice); else the quote is reserved on the owner's pots and on the site's fuse (records.ts `reserve`) — refused,
 *     nothing is written (`no_points`, `unavailable`), so the same message may be tried again;
 *  3. `dispatched`, then the ONE request to the vendor (engine.ts), cut at the configured limit, at the worker's tool timer less the
 *     final words' margin, and at the reply's remaining time less that margin — whichever is shortest;
 *  4. refused → `refused` (its category kept); an error → `failed`; no answer, or the reply aborted meanwhile → `unknown`;
 *  5. the bytes are re-encoded by the shared step (attachments/reencode.ts: one clean still, the first frame only, upright, no
 *     metadata, long side at most `LONG_SIDE`, WebP; an input it refuses → `failed`);
 *  6. the blob is written under the pending-blob journal (`holdBlob` → `put`), and beside it the vendor's bytes exactly as received
 *     (the ORIGINAL, kept for download: migration 094; its type the one the decoder read), held and written the same way — and — under
 *     the run's locks, the run still running and not interrupted — the unlinked attachment row (uploader: the Agent, under its quota;
 *     naming the original) and `stored` are written in one transaction, which releases the journal's records. If any of it fails the
 *     blobs are discarded through the journal and the record closed (`unknown` when the run is gone or interrupted, `failed`
 *     otherwise). The original failing (its write, or its journal record gone) never fails the picture: it is discarded and the
 *     picture stored without it.
 *
 * Every dispatch tells the breaker how it went (an abort of the reply's own tells it nothing). Logged: counts, outcome classes, times
 * and the model's id — never the prompt, the subject, a name or a byte.
 */

/** What the stored picture is called (its download name; search matches a file's name as any attachment's). */
export const PICTURE_NAME = "图片.webp";
/** The stored picture's long side at most, in pixels (design §8; the look's full size is the same). */
export const LONG_SIDE = 1536;

export interface PictureLog {
  info(details: Record<string, unknown>, msg: string): void;
  warn(details: Record<string, unknown>, msg: string): void;
  error(details: Record<string, unknown>, msg: string): void;
}

/** What the pipeline runs on: built once at start when pictures can be drawn (`picturesOf`), else there is none. */
export interface Pictures {
  db: Db;
  blobs: BlobStore;
  engine: ImageEngine;
  breaker: Breaker;
  quote: Quote;
  /** The site's money fuse a day, in micro-USD. */
  fuseMicroUsd: bigint;
  config: Pick<Config, "images" | "freeDailyMicro" | "siteTimezone" | "agentRunTimeoutMs" | "attachmentQuotaBytes" | "authSecret">;
  log: PictureLog;
  now: () => Date;
}

/**
 * The pipeline for `config`, or null when pictures cannot be drawn under it (images/settings.ts `notReady`: the switch off, or the
 * price of one picture, its estimated cost or the fuse not set — the feature then refuses to draw: no reply is offered the tool).
 */
export function picturesOf(
  config: Pictures["config"],
  deps: { db: Db; blobs: BlobStore; engine: ImageEngine; log: PictureLog; now?: () => Date; breaker?: Breaker },
): Pictures | null {
  const quote = quoteOf(config.images);
  const fuse = fuseMicroUsd(config.images);
  if (quote === null || fuse === null) return null;
  return {
    db: deps.db,
    blobs: deps.blobs,
    engine: deps.engine,
    breaker: deps.breaker ?? createBreaker(config.images.breaker),
    quote,
    fuseMicroUsd: fuse,
    config,
    log: deps.log,
    now: deps.now ?? (() => new Date()),
  };
}

/** One request for a picture, as the tool makes it for its run. */
export interface DrawRequest {
  run: { id: string; ownerId: string; agentId: string; conversationId: string };
  /** The owner's message the picture is for: the record's key. */
  triggerSeq: number;
  /** What a later reply's context calls the picture: the start of the owner's message (cut to 30 characters when stored). */
  subject: string;
  /** What is sent to the vendor: already checked against the owner's vault (the tool's guard). Never stored, never logged. */
  prompt: string;
  /** When the reply's tools must be done (epoch ms: the worker's deadline); null: not known — only the configured limits apply. */
  until: number | null;
  /** The reply's own abort: its owner's stop, the service closing, the worker's tool timer. */
  signal: AbortSignal;
  /**
   * One transaction under the run's locks in the project's order — the run's conversation row, its Agent's row, its own (port-impl.ts
   * `lockRun`) — the run `running` (it rejects with `RunNotRunning` otherwise), with the run's `interrupted` mark as read under them.
   */
  locked<T>(fn: (t: Tx, state: { interrupted: string | null }) => Promise<T>): Promise<T>;
}

/** How a request for a picture ended, for the tool to answer its model and tell its owner. */
export type Drawn =
  | { kind: "made"; recordId: string; attachment: AttachmentRef }
  /** The message already has a record (an earlier call, an earlier run): its state is the answer. */
  | { kind: "exists"; record: PictureRecord }
  | { kind: "no_points"; freeLeftMicro: bigint; balanceMicro: bigint }
  | { kind: "refused"; category: string }
  /** The breaker, the fuse, or the vendor answered with an error or nothing usable. */
  | { kind: "unavailable" }
  /** No time left for a request, no answer in time, or the outcome is not known. */
  | { kind: "not_made" };

/** An opaque stand-in for the human who asked, for the vendor's abuse handling: an HMAC of the owner's id under the service's secret. */
const safetyIdOf = (secret: string, ownerId: string): string => createHmac("sha256", secret).update(`image-safety:${ownerId}`).digest("hex").slice(0, 32);

/** The store step refused the picture: the run is interrupted, or its record is no longer `dispatched`. */
class NotStorable extends Error {}

export async function drawPicture(p: Pictures, req: DrawRequest): Promise<Drawn> {
  const { images } = p.config;
  if (req.signal.aborted) return { kind: "not_made" };
  // The message's record, read first without a lock (the common repeat: a second call in the same reply): its answer stands.
  const key = { agentId: req.run.agentId, conversationId: req.run.conversationId, triggerSeq: req.triggerSeq };
  const known = await recordFor(p.db, key);
  if (known !== null) return { kind: "exists", record: known };
  if (!p.breaker.allows()) {
    p.log.info({ metric: "image_refused", by: "breaker" }, "pictures: not drawn, the site breaker is open");
    return { kind: "unavailable" };
  }
  // The time one request may take: the configured limit, under the worker's tool timer and within the reply's remaining time, each
  // less what the final words (and the storing) need.
  const limit = Math.min(images.timeoutMs, p.config.agentRunTimeoutMs - images.finalWordsMs, req.until === null ? Number.POSITIVE_INFINITY : req.until - Date.now() - images.finalWordsMs);
  if (limit < images.minTimeMs) {
    p.log.info({ metric: "image_refused", by: "time" }, "pictures: not drawn, the reply has too little time left for a request");
    return { kind: "not_made" };
  }

  let reserved: Awaited<ReturnType<typeof reserve>> | { exists: PictureRecord };
  try {
    reserved = await req.locked(async (t) => {
      // Under the run's locks now: a record made meanwhile (another reply of the same message cannot run beside this one, but be sure).
      const meanwhile = await recordFor(t, key);
      if (meanwhile !== null) return { exists: meanwhile };
      return reserve(t, p.config, { ownerId: req.run.ownerId, agentId: req.run.agentId, conversationId: req.run.conversationId, runId: req.run.id, triggerSeq: req.triggerSeq, subject: req.subject, quote: p.quote, fuseMicroUsd: p.fuseMicroUsd }, p.now());
    });
  } catch (err) {
    if (err instanceof RunNotRunning) return { kind: "not_made" };
    throw err;
  }
  if ("exists" in reserved) return { kind: "exists", record: reserved.exists };
  if ("refused" in reserved) {
    p.log.info({ metric: "image_refused", by: reserved.refused }, "pictures: not drawn, nothing was reserved");
    return reserved.refused === "no_points" ? { kind: "no_points", freeLeftMicro: reserved.freeLeftMicro, balanceMicro: reserved.balanceMicro } : { kind: "unavailable" };
  }
  const { record } = reserved;
  if (reserved.at80) p.log.warn({ metric: "image_fuse_80", siteUsdPerDay: images.siteUsdPerDay }, "pictures: the site's daily money for pictures has reached 80 % of IMAGES.siteUsdPerDay");

  /** Closes the record and says how it ended (one line: the outcome class). */
  const end = async (to: ClosedState, said: Drawn, o: { refusalClass?: string } = {}): Promise<Drawn> => {
    await closeRecord(p.db, record.id, to, o);
    p.log.info({ metric: "image_generation", model: p.quote.model, outcome: to }, "pictures: a generation ended without a picture");
    return said;
  };

  if (req.signal.aborted || !(await markDispatched(p.db, record.id))) return end("void", { kind: "not_made" });
  const started = Date.now();
  const outcome = await p.engine.generate(req.prompt, { signal: req.signal, timeoutMs: limit, safetyId: safetyIdOf(p.config.authSecret, req.run.ownerId) });
  // The breaker hears how the vendor did — not of the reply's own abort.
  if (!(outcome.kind === "unknown" && outcome.reason === "aborted")) {
    const opened = p.breaker.record(outcome.kind === "made" ? "ok" : outcome.kind === "refused" ? "refused" : "error");
    if (opened) p.log.warn({ metric: "image_breaker_open", openMs: images.breaker.openMs }, "pictures: the site breaker opened (the vendor is refusing or failing); drawing is off for everyone for a while");
  }
  if (outcome.kind === "refused") return end("refused", { kind: "refused", category: outcome.category }, { refusalClass: outcome.category });
  if (outcome.kind === "failed") return end("failed", { kind: "unavailable" });
  if (outcome.kind === "unknown" || req.signal.aborted) return end("unknown", { kind: "not_made" });

  let still: Awaited<ReturnType<typeof reencodeImage>>;
  try {
    still = await reencodeImage(outcome.bytes, { longSide: LONG_SIDE, format: "webp" });
  } catch (err) {
    if (!(err instanceof ReencodeRefused)) p.log.error({ failure: err instanceof Error ? err.name : typeof err }, "pictures: the re-encode failed unexpectedly");
    return end("failed", { kind: "unavailable" });
  }

  const blobKey = newBlobKey("att");
  // The vendor's own file, kept for download (design "Original, kept for download"; migration 094): its bytes exactly as received —
  // decoded just above, so a real picture of the type the decoder read — under a key of its own, held as the picture's is.
  const originalKey = newBlobKey("att");
  const blobLog = { error: ({ err }: { err: unknown; key: string }, msg: string) => p.log.error({ failure: err instanceof Error ? err.name : typeof err }, msg) };
  await holdBlob(p.db, blobKey);
  await holdBlob(p.db, originalKey);
  try {
    await p.blobs.put(blobKey, still.data);
  } catch (err) {
    p.log.error({ failure: err instanceof Error ? err.name : typeof err }, "pictures: the picture could not be written to the blob store");
    await discardBlob(p, blobKey, blobLog);
    await discardBlob(p, originalKey, blobLog);
    return end("failed", { kind: "unavailable" });
  }
  // The picture never fails because of its original: written or not, the picture goes on (without it, nobody is told).
  let original: GeneratedOriginal | null = { key: originalKey, size: outcome.bytes.length, mime: still.inputMime };
  try {
    await p.blobs.put(originalKey, outcome.bytes);
  } catch (err) {
    p.log.warn({ failure: err instanceof Error ? err.name : typeof err }, "pictures: the picture's original could not be written to the blob store; the picture is kept without it");
    await discardBlob(p, originalKey, blobLog);
    original = null;
  }
  let attachment: AttachmentRef;
  let originalKept = false;
  try {
    attachment = await req.locked(async (t, state) => {
      if (state.interrupted !== null) throw new NotStorable();
      const { originalKept: kept, ...ref } = await storeGenerated(t, { conversationId: req.run.conversationId, uploaderId: req.run.agentId, blobKey, name: PICTURE_NAME, size: still.data.length, mime: still.mime }, p.config.attachmentQuotaBytes, original);
      if (!(await markStored(t, record.id, ref.id, outcome.usage?.outputTokens ?? null))) throw new NotStorable();
      originalKept = kept === true;
      return ref;
    });
  } catch (err) {
    const gone = err instanceof RunNotRunning || err instanceof NotStorable;
    if (!gone) {
      // An error from the database may have come after its COMMIT (the answer lost with the connection): the record is then `stored`
      // under this very file, which must not be deleted — a later post or recovery charges for it. Asked once; not known, the file is
      // left to the pending-blob sweep, which never deletes a blob an attachment names. (The original likewise: named by the row, or
      // still held, so the sweep takes it.)
      const after = await recordFor(p.db, key).catch(() => undefined);
      if (after?.state === "stored" && after.attachmentId !== null && after.id === record.id) {
        return { kind: "made", recordId: record.id, attachment: { id: after.attachmentId, name: PICTURE_NAME, size: still.data.length, inline: true, mime: still.mime } };
      }
      p.log.error({ failure: err instanceof Error ? err.name : typeof err, code: (err as { code?: string }).code }, "pictures: the picture could not be stored");
      if (after === undefined) return { kind: "unavailable" };
    }
    await discardBlob(p, blobKey, blobLog);
    if (original !== null) await discardBlob(p, originalKey, blobLog);
    return gone ? end("unknown", { kind: "not_made" }) : end("failed", { kind: "unavailable" });
  }
  // An original the row could not name (its journal record was gone): discarded, the picture kept.
  if (original !== null && !originalKept) await discardBlob(p, originalKey, blobLog);
  p.log.info({ metric: "image_generation", model: p.quote.model, outcome: "stored", ms: Date.now() - started, bytes: still.data.length, width: still.width, height: still.height, originalBytes: originalKept ? outcome.bytes.length : 0 }, "pictures: a picture was made and stored");
  return { kind: "made", recordId: record.id, attachment };
}
