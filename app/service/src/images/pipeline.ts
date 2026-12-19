import { createHmac } from "node:crypto";
import { siteDay } from "../accounts/store.ts";
import { RunNotRunning } from "../agents/runtime/port.ts";
import { SHUTDOWN_GRACE_MS } from "../agents/runtime/worker.ts";
import { blobsUntil, newBlobKey, type BlobStore } from "../attachments/blob.ts";
import { discardBlob, holdBlob, type BlobLog } from "../attachments/pending.ts";
import { ReencodeRefused, reencodeImage } from "../attachments/reencode.ts";
import { nameOriginal, OriginalUnheld, type AttachmentQuotas, type GeneratedOriginal } from "../attachments/store.ts";
import type { Config } from "../config.ts";
import type { Db, Tx } from "../db.ts";
import type { AttachmentRef } from "../messages/model.ts";
import { createBreaker, type Breaker } from "./breaker.ts";
import type { ImageEngine } from "./engine.ts";
import { closeRecord, dispatch, markStored, recordFor, recordInputs, REDRAWABLE, reserve, storeGenerated, type ClosedState, type PictureRecord } from "./records.ts";
import { siteNumber } from "../site-numbers.ts";
import { fuseMicroUsd, inputQuoteOf, quoteOf, quoteWith, type Quote } from "./settings.ts";

/**
 * The picture pipeline (pictures in chat, design 2026-12-07 §5, §8, §9): from a prompt to a `stored` picture, for one owner message.
 * In this order, each step's refusal ending it there:
 *
 *  1. the reply was not aborted, the site breaker is closed (`unavailable`), and the reply has time for a request (`not_made`) —
 *     nothing is written;
 *  2. under the run's locks: the message's record, if it has one, is the answer (`exists`: one picture per owner message, and nothing
 *     is ever sent twice); else the quote is reserved on the owner's pots, the site's fuse having room for it (records.ts `reserve`) —
 *     refused, nothing is written (`no_points`, `unavailable`), so the same message may be tried again;
 *  3. the breaker asked again (it may have opened while the reservation waited for its locks), then `dispatched` with the site's fuse
 *     taken on the day the request leaves (records.ts `dispatch`) — either refusing, the record ends `void` (`unavailable`: nothing
 *     sent); then the ONE request to the vendor (engine.ts), cut at the configured limit, at the worker's tool timer less the final
 *     words' margin, and at the reply's remaining time less that margin — whichever is shortest;
 *  4. refused → `refused` (its category kept); an error → `failed`; no answer, or the reply aborted meanwhile → `unknown`;
 *  5. the bytes are re-encoded by the shared step (attachments/reencode.ts: one clean still, the first frame only, upright, no
 *     metadata, long side at most `LONG_SIDE`, WebP; an input it refuses → `failed`, which the breaker hears as the vendor's error);
 *  6. the blob is written under the pending-blob journal (`holdBlob` → `put`) — and — under the run's locks, the run still running and
 *     not interrupted — the unlinked attachment row (uploader: the Agent, under its quota) and `stored` are written in one transaction,
 *     which releases the journal's record. If any of it fails the blob is discarded through the journal and the record closed
 *     (`unknown` when the run is gone or interrupted, `failed` otherwise). The write is cut at the tool's own deadline (the worker's
 *     tool timer, the reply's deadline) and STORE_AFTER_ABORT_MS after the reply's abort (H1; until then a stop keeps a picture whose
 *     bytes are in hand, IMG-2): not in the store by then, the record is `unknown` and the blob's
 *     hold is left to the pending-blob sweep (the write may still land); once the bytes are in the store, the transaction is the
 *     picture's whatever the reply does meanwhile;
 *  7. the vendor's bytes exactly as received (the ORIGINAL, kept for download: migration 094; its type the one the decoder read):
 *     held and written beside step 6, never in its way, waited for after `stored` no longer than the tool has left, then named on the
 *     picture's row in a transaction of its own (store.ts `nameOriginal`). Any failure of it — its hold, its write, its lateness, its
 *     naming — never fails the picture: the picture is kept without it (one WARN: the step and its class) and its file discarded, or
 *     left to the sweep under its hold.
 *
 * Every dispatch tells the breaker how it went — a picture as made only once it decoded (an abort of the reply's own tells it
 * nothing). Logged: counts, outcome classes, times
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
  /**
   * The engine that takes pictures with the prompt (design 2026-12-09: `IMAGES.edit.engine`), or null while there is none — then
   * `generate_image` is offered without `images`, exactly as before. Drawing from words never goes through it.
   */
  edit: ImageEngine | null;
  /** What each picture sent adds to a drawing's quote (settings.ts `inputQuoteOf`): set whenever `edit` is. */
  inputQuote: { pointsMicro: bigint; costMicroUsd: bigint } | null;
  breaker: Breaker;
  /**
   * One picture's quote as the deployment sets it (`IMAGES.model`), at start. Its PRICE is read through `pictureQuote`, which knows the
   * back office's (每日额度, src/site-numbers.ts) and the price a reply was admitted at.
   */
  quote: Quote;
  /** The site's money fuse a day, in micro-USD. */
  fuseMicroUsd: bigint;
  config: Pick<Config, "images" | "freeDailyMicro" | "siteTimezone" | "agentRunTimeoutMs" | "authSecret"> & AttachmentQuotas & Partial<Pick<Config, "siteNumbers">>;
  log: PictureLog;
  now: () => Date;
}

/**
 * The pipeline for `config`, or null when pictures cannot be drawn under it (images/settings.ts `notReady`: the switch off, or the
 * price of one picture, its estimated cost or the fuse not set — the feature then refuses to draw: no reply is offered the tool).
 */
export function picturesOf(
  config: Pictures["config"],
  deps: { db: Db; blobs: BlobStore; engine: ImageEngine; edit?: ImageEngine | null; log: PictureLog; now?: () => Date; breaker?: Breaker },
): Pictures | null {
  const quote = quoteOf(config.images);
  const fuse = fuseMicroUsd(config.images);
  if (quote === null || fuse === null) return null;
  return {
    db: deps.db,
    blobs: deps.blobs,
    engine: deps.engine,
    // (No engine for pictures while what one sent costs is not set: nothing is ever sent unpriced.)
    edit: inputQuoteOf(config.images) === null ? null : (deps.edit ?? null),
    inputQuote: inputQuoteOf(config.images),
    breaker: deps.breaker ?? createBreaker(config.images.breaker),
    quote,
    fuseMicroUsd: fuse,
    config,
    log: deps.log,
    now: deps.now ?? (() => new Date()),
  };
}

/**
 * What one picture is quoted at: the deployment's quote (`Pictures.quote`) at the price `admitted` — a reply's, the price it was admitted
 * at (`agent_runs.picture_price_micro`, migration 147) — or, without one, the price in effect now (`siteNumber` `picturePrice`: the back
 * office's, else the deployment's). A price that is not the deployment's is named in the record as the back office's
 * (`image_generations.price_version`).
 */
export function pictureQuote(p: Pick<Pictures, "quote" | "config">, admitted: bigint | null = null): Quote {
  const points = admitted ?? siteNumber(p.config, "picturePrice") ?? p.quote.pointsMicro;
  return points === p.quote.pointsMicro ? p.quote : { ...p.quote, pointsMicro: points, priceVersion: `back-office:${points}` };
}

/** The price of a picture run `runId` was admitted at (`agent_runs.picture_price_micro`); null: none (admitted before 147, or unpriced). */
export async function admittedPictureMicro(q: Pick<Db, "query"> | Tx, runId: string): Promise<bigint | null> {
  const { rows } = await q.query<{ price: string | null }>("select picture_price_micro::text as price from agent_runs where id = $1", [runId]);
  const price = rows[0]?.price ?? null;
  return price === null ? null : BigInt(price);
}

/** One request for a picture, as the tool makes it for its run. */
export interface DrawRequest {
  run: { id: string; ownerId: string; agentId: string; conversationId: string };
  /** The owner's message the picture is for: the record's key. */
  triggerSeq: number;
  /**
   * The owner asked for it again (重新生成: the run's `redraw_seq`, docs/design/2026-12-08-picture-retry.md): when the message's latest
   * record is another run's and ended without a picture that may be tried again (`REDRAWABLE`), the next attempt is reserved — as a
   * first one is — instead of that record being the answer.
   */
  redraw?: boolean;
  /** What a later reply's context calls the picture: the start of the owner's message (cut to 30 characters when stored). */
  subject: string;
  /** What is sent to the vendor: already checked against the owner's vault (the tool's guard). Never stored, never logged. */
  prompt: string;
  /**
   * The pictures the prompt is about, in the order the Agent listed them (design 2026-12-09): each already checked and read by the tool.
   * With any, the request goes to the engine that takes pictures (`Pictures.edit`, which the tool saw is there); with none, to the
   * engine of words, as before. Their bytes are never stored again and never logged.
   */
  inputs?: ReadonlyArray<{ attachmentId: string; bytes: Buffer; mime: string }>;
  /** When the reply's tools must be done (epoch ms: the worker's deadline); null: not known — only the configured limits apply. */
  until: number | null;
  /** The reply's own abort: its owner's stop, the service closing, the worker's tool timer. */
  signal: AbortSignal;
  /**
   * Where how far the vendor is goes, for an engine that reports it (`ImageEngine.generate` `onProgress`): a number in 0..1, rising,
   * never 1 (the picture is not stored yet) — the run's live drawing signal (port-impl.ts `activity`), never written anywhere.
   */
  progress?: (progress: number) => void;
  /**
   * One transaction under the run's locks in the project's order — the run's conversation row, its Agent's row, its own (port-impl.ts
   * `lockRun`) — the run `running` (it rejects with `RunNotRunning` otherwise), with the run's `interrupted` mark as read under them.
   */
  locked<T>(fn: (t: Tx, state: { interrupted: string | null }) => Promise<T>): Promise<T>;
  /** A first portrait must still be wanted. Checked once under the run's locks, with its reservation, never on the vendor call. */
  authorize?(t: Tx): Promise<boolean>;
}

/** How a request for a picture ended, for the tool to answer its model and tell its owner. */
export type Drawn =
  | { kind: "made"; recordId: string; attachment: AttachmentRef }
  /** The message already has a record (an earlier call, an earlier run): its state is the answer. */
  | { kind: "exists"; record: PictureRecord }
  /** Nothing is left to reserve it on: with the quote it was refused at (`quoteMicro`, what the owner is told it costs). */
  | { kind: "no_points"; freeLeftMicro: bigint; balanceMicro: bigint; quoteMicro: bigint }
  | { kind: "refused"; category: string }
  /** The breaker, the fuse, or the vendor answered with an error or nothing usable. */
  | { kind: "unavailable" }
  /** No time left for a request, no answer in time, or the outcome is not known. */
  | { kind: "not_made" };

/** An opaque stand-in for the human who asked, for the vendor's abuse handling: an HMAC of the owner's id under the service's secret. */
const safetyIdOf = (secret: string, ownerId: string): string => createHmac("sha256", secret).update(`image-safety:${ownerId}`).digest("hex").slice(0, 32);

/** The store step refused the picture: the run is interrupted, or its record is no longer `dispatched`. */
class NotStorable extends Error {}

/**
 * How long the picture's write (and its re-encode before it) may still take after the reply's abort (its owner's stop, the service
 * closing — IMG-2: a picture whose bytes are in hand is kept): half the grace the worker gives a call it abandoned (`SHUTDOWN_GRACE_MS`,
 * waited from just after the same abort). Half, so that a store that does not answer is given up INSIDE that wait with room for the
 * call's own ending — its record closed `unknown`, the owner's note written — and the stopped reply shows the failed card; a store that
 * answers in time is the picture's, stored and carried by the stopped reply. Not the tool's own deadline alone: at a stop it may be
 * minutes away, far past the worker's wait. Whichever of the two comes first cuts the write.
 */
export const STORE_AFTER_ABORT_MS = SHUTDOWN_GRACE_MS / 2;

/** A signal that aborts `ms` after `signal` does (at once by `ms` if it already has). */
function abortedAfter(signal: AbortSignal, ms: number): AbortSignal {
  const later = new AbortController();
  const start = () => {
    const timer = setTimeout(() => later.abort(signal.reason), ms);
    timer.unref?.();
  };
  if (signal.aborted) start();
  else signal.addEventListener("abort", start, { once: true });
  return later.signal;
}

/** The most a reported progress is said to be before the picture is stored. */
export const PROGRESS_CEILING = 0.99;

/** The least rise, and the least time after the last report said, for another to be said: each said is a push to the run's audience. */
export const PROGRESS_STEP = 0.01;
export const PROGRESS_EVERY_MS = 250;

/**
 * What an engine's reports become (`DrawRequest.progress`): finite numbers only, cut to 0..PROGRESS_CEILING, each at least
 * PROGRESS_STEP above the last said and PROGRESS_EVERY_MS after it (`now`: the pipeline's clock) — a late, lower or too early one is
 * dropped, and the last before the end need not be said — and none once the call has settled. Nothing when the request has nowhere to
 * send them.
 */
function progressOf(req: DrawRequest, now: () => Date): { options: { onProgress?: (progress: number) => void }; settle(): void } {
  const tell = req.progress;
  let said = -1;
  let saidAt = Number.NEGATIVE_INFINITY;
  let settled = false;
  const onProgress = (value: number) => {
    if (settled || typeof value !== "number" || !Number.isFinite(value) || req.signal.aborted) return;
    const p = Math.min(PROGRESS_CEILING, Math.max(0, value));
    // (The rise compared with a hair's room: 0.25 then 0.26 is a rise of 1 %, whatever the floating point makes of it.)
    if (p - said < PROGRESS_STEP - 1e-9) return;
    const at = now().getTime();
    if (at - saidAt < PROGRESS_EVERY_MS) return;
    said = p;
    saidAt = at;
    tell!(p);
  };
  return { options: tell ? { onProgress } : {}, settle: () => void (settled = true) };
}

export async function drawPicture(p: Pictures, req: DrawRequest): Promise<Drawn> {
  const { images } = p.config;
  const toolStarted = Date.now();
  /**
   * The time to the tool's own deadline at `now`: when the worker abandons the call (its tool timer, `agentRunTimeoutMs` from the call) or
   * the reply's tools must be done (`until`), whichever comes first.
   */
  const deadlineIn = (now = Date.now()) => Math.min(p.config.agentRunTimeoutMs - (now - toolStarted), req.until === null ? Number.POSITIVE_INFINITY : req.until - now);
  /** The time the tool has left at `now`: to its own deadline, less the final words' margin. */
  const timeLeft = (now = Date.now()) => deadlineIn(now) - images.finalWordsMs;
  if (req.signal.aborted) return { kind: "not_made" };
  // With pictures the request is the edit engine's; with none, the engine of words — untouched (design 2026-12-09).
  const inputs = req.inputs ?? [];
  const engine = inputs.length > 0 ? p.edit : p.engine;
  if (engine === null) return { kind: "unavailable" };
  // What this drawing is quoted at: one picture's at the price its reply was admitted at (`pictureQuote`, read under the run's locks
  // below), plus each picture sent (settings.ts `quoteWith`) — reserved, counted on the fuse and charged exactly as a drawing from words is.
  let quote = { ...quoteWith(pictureQuote(p), p.inputQuote, inputs.length), model: engine.model };
  // The message's record, read first without a lock (the common repeat: a second call in the same reply): its answer stands.
  const key = { agentId: req.run.agentId, conversationId: req.run.conversationId, triggerSeq: req.triggerSeq };
  const known = await recordFor(p.db, key);
  // (A redraw opens the next attempt after one that may be tried again; anything else of the message's record is the answer.)
  const again = req.redraw === true && known !== null && known.runId !== req.run.id && REDRAWABLE.has(known.state);
  if (known !== null && !again) return { kind: "exists", record: known };
  if (!p.breaker.allows()) {
    p.log.info({ metric: "image_refused", by: "breaker" }, "pictures: not drawn, the site breaker is open");
    return { kind: "unavailable" };
  }
  // The time one request may take: the configured limit, under the time the tool has left (`timeLeft`: the worker's tool timer and
  // the reply's remaining time, each less what the final words — and the storing — need).
  const limit = Math.min(images.timeoutMs, timeLeft(toolStarted));
  if (limit < images.minTimeMs) {
    p.log.info({ metric: "image_refused", by: "time" }, "pictures: not drawn, the reply has too little time left for a request");
    return { kind: "not_made" };
  }

  let reserved: Awaited<ReturnType<typeof reserve>> | { exists: PictureRecord };
  try {
    reserved = await req.locked(async (t) => {
      // Under the run's locks now: a record made meanwhile (another reply of the same message cannot run beside this one, but be sure).
      const meanwhile = await recordFor(t, key);
      if (meanwhile !== null && (!again || meanwhile.id !== known!.id)) return { exists: meanwhile };
      if (req.authorize && !(await req.authorize(t))) throw new NotStorable();
      const n = again ? known!.n + 1 : 1;
      // Zero belongs only to a greeting explicitly authorised above. Every ordinary reservation, including redraws,
      // still has the ledger's positive-message check even if somebody supplies the wrong number.
      const greeting = req.triggerSeq === 0 && req.authorize !== undefined;
      // The price of a picture its reply was admitted at (每日额度: a change in the back office reaches only replies that start after it).
      const price = await admittedPictureMicro(t, req.run.id);
      if (price !== null) quote = { ...quoteWith(pictureQuote(p, price), p.inputQuote, inputs.length), model: engine.model };
      const made = await reserve(t, p.config, { ownerId: req.run.ownerId, agentId: req.run.agentId, conversationId: req.run.conversationId, runId: req.run.id, triggerSeq: req.triggerSeq, greeting, n, subject: req.subject, quote, fuseMicroUsd: p.fuseMicroUsd }, p.now());
      // The pictures it is made from, with the record (what a redraw sends again, what its card shows).
      if ("record" in made) await recordInputs(t, made.record.id, inputs.map((i) => i.attachmentId));
      return made;
    });
  } catch (err) {
    if (err instanceof RunNotRunning || err instanceof NotStorable) return { kind: "not_made" };
    throw err;
  }
  if ("exists" in reserved) return { kind: "exists", record: reserved.exists };
  if ("refused" in reserved) {
    p.log.info({ metric: "image_refused", by: reserved.refused }, "pictures: not drawn, nothing was reserved");
    return reserved.refused === "no_points" ? { kind: "no_points", freeLeftMicro: reserved.freeLeftMicro, balanceMicro: reserved.balanceMicro, quoteMicro: quote.pointsMicro } : { kind: "unavailable" };
  }
  const { record } = reserved;

  /** Closes the record and says how it ended (one line: the outcome class). */
  const end = async (to: ClosedState, said: Drawn, o: { refusalClass?: string } = {}): Promise<Drawn> => {
    await closeRecord(p.db, record.id, to, o);
    p.log.info({ metric: "image_generation", model: engine.model, outcome: to }, "pictures: a generation ended without a picture");
    return said;
  };

  if (req.signal.aborted) return end("void", { kind: "not_made" });
  // The breaker asked again: it may have opened while the reservation waited for its locks (IMG-11). Nothing is sent.
  if (!p.breaker.allows()) {
    p.log.info({ metric: "image_refused", by: "breaker" }, "pictures: not drawn, the site breaker is open");
    return end("void", { kind: "unavailable" });
  }
  // `dispatched`, and the site's money fuse taken for this request on the day it leaves (IMG-7).
  const sent = await dispatch(p.db, record.id, { day: siteDay(p.now(), p.config.siteTimezone), estimate: quote.costMicroUsd, fuse: p.fuseMicroUsd });
  if (sent === "gone") return end("void", { kind: "not_made" });
  if (sent === "fuse") {
    p.log.info({ metric: "image_refused", by: "site_fuse" }, "pictures: not drawn, the site's daily money for pictures is used up");
    return end("void", { kind: "unavailable" });
  }
  if (sent.at80) p.log.warn({ metric: "image_fuse_80", siteUsdPerDay: images.siteUsdPerDay }, "pictures: the site's daily money for pictures has reached 80 % of IMAGES.siteUsdPerDay");
  const started = Date.now();
  const reports = progressOf(req, p.now);
  const outcome = await engine.generate(req.prompt, { signal: req.signal, timeoutMs: limit, safetyId: safetyIdOf(p.config.authSecret, req.run.ownerId), ...reports.options, ...(inputs.length > 0 ? { inputs: inputs.map((i) => ({ bytes: i.bytes, mime: i.mime })) } : {}) }).finally(reports.settle);
  /** The breaker hears how the vendor did (never of the reply's own abort): a picture as made only once it decoded (IMG-11). */
  const heard = (how: "ok" | "refused" | "error"): void => {
    if (p.breaker.record(how)) p.log.warn({ metric: "image_breaker_open", openMs: images.breaker.openMs }, "pictures: the site breaker opened (the vendor is refusing or failing); drawing is off for everyone for a while");
  };
  if (outcome.kind === "refused") {
    heard("refused");
    return end("refused", { kind: "refused", category: outcome.category }, { refusalClass: outcome.category });
  }
  if (outcome.kind === "failed") {
    // (A picture of ours that could not be made to fit is not the vendor's failure: nothing was sent.)
    if (outcome.reason !== "bad_input") heard("error");
    return end("failed", { kind: "unavailable" });
  }
  if (outcome.kind === "unknown") {
    if (outcome.reason !== "aborted") heard("error");
    return end("unknown", { kind: "not_made" });
  }
  // (Made, but the reply was aborted meanwhile: not decoded, so the breaker hears nothing of it.)
  if (req.signal.aborted) return end("unknown", { kind: "not_made" });

  let still: Awaited<ReturnType<typeof reencodeImage>>;
  try {
    still = await reencodeImage(outcome.bytes, { longSide: LONG_SIDE, format: "webp" });
  } catch (err) {
    if (!(err instanceof ReencodeRefused)) p.log.error({ failure: err instanceof Error ? err.name : typeof err }, "pictures: the re-encode failed unexpectedly");
    // An answer that cannot be decoded is the vendor's failure (a ReencodeRefused); an unexpected error of ours is not the vendor's.
    if (err instanceof ReencodeRefused) heard("error");
    return end("failed", { kind: "unavailable" });
  }
  heard("ok");
  // (An abort while it was re-encoded does not end it: its bytes are in hand, and the write below is bounded after the abort — IMG-2.)

  /**
   * The storing step's clock (H1). `deadline`: the tool's own deadline (`deadlineIn`: the worker's tool timer and the reply's) — the
   * request was cut `finalWordsMs` before it exactly so that the storing fits, so a store that has not answered by then is not in time
   * for this reply. `storing`: that, or STORE_AFTER_ABORT_MS after the reply's own abort (its owner's stop, the service closing) — never
   * the abort itself, so a stop while the picture is written keeps a store that answers in time (IMG-2) — handed to each write of the
   * step, which the store cuts, and the picture's write is not waited for past it (`blobsUntil`). The step's clean-ups are bounded by
   * the deadline alone.
   */
  const deadline = AbortSignal.timeout(Math.max(0, deadlineIn()));
  const storing = AbortSignal.any([abortedAfter(req.signal, STORE_AFTER_ABORT_MS), deadline]);
  const cleanup = { db: p.db, blobs: blobsUntil(p.blobs, deadline) };
  const blobKey = newBlobKey("att");
  const blobLog: BlobLog = { error: ({ outcome }, msg) => p.log.error({ outcome }, msg) };
  const failureOf = (err: unknown) => (err instanceof Error ? err.name : typeof err);
  await holdBlob(p.db, blobKey);

  // The vendor's own file, kept for download (design "Original, kept for download"; migration 094): its bytes exactly as received —
  // decoded just above, so a real picture of the type the decoder read — under a key of its own. Held right before its own write and
  // written BESIDE the picture's, never in its way: nothing of it can throw into the picture's path (this promise never rejects), the
  // picture's step never waits on it, and it is named on the picture's row only afterwards, in a transaction of its own.
  const originalKey = newBlobKey("att");
  const vendorBytes = outcome.bytes;
  const originalWrite: Promise<{ ok: true } | { ok: false; step: "hold" | "write"; err: unknown }> = (async () => {
    try {
      await holdBlob(p.db, originalKey);
    } catch (err) {
      // Nothing written. (A hold whose answer was lost names a key with no file: the sweep drops it.)
      return { ok: false, step: "hold", err };
    }
    try {
      // (Handed the step's signal, which the store honours; its answer is waited for — nothing waits for it but `keepOriginal`, which
      // waits no longer than its own clock — so its file is discarded only once the store has said it failed.)
      await p.blobs.put(originalKey, vendorBytes, { signal: storing });
    } catch (err) {
      await discardBlob(cleanup, originalKey, blobLog);
      return { ok: false, step: "write", err };
    }
    return { ok: true };
  })();
  /**
   * An original nobody will name: discarded once its write returns (until then — or if the process dies first — its hold is the sweep's),
   * whenever that is: the store has just answered, and nothing waits for this.
   */
  const dropOriginal = () => void originalWrite.then((w) => (w.ok ? discardBlob(p, originalKey, blobLog) : undefined));
  /** The picture is kept without its original: one line, the step that failed and its class (never a key, a name or a byte). */
  const keptWithout = (step: "hold" | "write" | "late" | "unheld" | "name", err?: unknown) =>
    p.log.warn({ metric: "image_original_dropped", step, ...(err === undefined ? {} : { failure: failureOf(err) }) }, "pictures: the picture is kept without its original");

  try {
    await blobsUntil(p.blobs, storing).put(blobKey, still.data);
  } catch (err) {
    dropOriginal();
    if (storing.aborted) {
      // Not in the store in time — the reply ended, or the tool's deadline passed (a store that does not answer: H1). Its outcome is not
      // known (the write may still land), so nothing is deleted under it: its hold is the pending-blob sweep's. Not made, nothing charged;
      // the record `unknown`, which the owner may draw again (重新生成).
      p.log.warn({ metric: "image_store_late", by: req.signal.aborted ? "abort" : "deadline" }, "pictures: the picture was not in the blob store in time; it is not made");
      return end("unknown", { kind: "not_made" });
    }
    p.log.error({ failure: failureOf(err) }, "pictures: the picture could not be written to the blob store");
    await discardBlob(cleanup, blobKey, blobLog);
    return end("failed", { kind: "unavailable" });
  }
  let attachment: AttachmentRef | null = null;
  try {
    attachment = await req.locked(async (t, state) => {
      if (state.interrupted !== null) throw new NotStorable();
      const ref = await storeGenerated(t, { conversationId: req.run.conversationId, uploaderId: req.run.agentId, blobKey, name: PICTURE_NAME, size: still.data.length, mime: still.mime }, p.config);
      if (!(await markStored(t, record.id, ref.id, outcome.usage?.outputTokens ?? null))) throw new NotStorable();
      return ref;
    });
  } catch (err) {
    const gone = err instanceof RunNotRunning || err instanceof NotStorable;
    if (!gone) {
      // An error from the database may have come after its COMMIT (the answer lost with the connection): the record then names this
      // very file — `stored`, or already moved on by recovery (`captured`: posted and paid for) — which must not be deleted. Only this
      // transaction ever sets the record's attachment, so a record of ours naming one IS the commit. Asked once; not known, the file is
      // left to the pending-blob sweep, which never deletes a blob an attachment names.
      const after = await recordFor(p.db, key).catch(() => undefined);
      if (after != null && after.id === record.id && after.attachmentId !== null) {
        if (after.state !== "stored" && after.state !== "captured") {
          // Committed, then discarded meanwhile (its run ended): the discard retires its file; nothing here touches it.
          dropOriginal();
          return { kind: "not_made" };
        }
        attachment = { id: after.attachmentId, name: PICTURE_NAME, size: still.data.length, inline: true, mime: still.mime };
      } else {
        p.log.error({ failure: failureOf(err), code: (err as { code?: string }).code }, "pictures: the picture could not be stored");
        if (after === undefined) {
          dropOriginal(); // never named by the picture's step: no row can name it
          return { kind: "unavailable" };
        }
      }
    }
    if (attachment === null) {
      await discardBlob(cleanup, blobKey, blobLog);
      dropOriginal();
      return gone ? end("unknown", { kind: "not_made" }) : end("failed", { kind: "unavailable" });
    }
  }

  // The picture is stored. Its original is waited for no longer than the tool has left (`timeLeft`, the remaining time the request
  // was cut at, read again now), nor past the reply's abort; then named on the row in a transaction of its own.
  const originalBytes = await keepOriginal(attachment.id);
  p.log.info({ metric: "image_generation", model: engine.model, outcome: "stored", ms: Date.now() - started, bytes: still.data.length, width: still.width, height: still.height, originalBytes }, "pictures: a picture was made and stored");
  return { kind: "made", recordId: record.id, attachment };

  /** The original's size when the row names it, else 0 (its file discarded, or left held for the sweep). Never throws. */
  async function keepOriginal(attachmentId: string): Promise<number> {
    // The reply was aborted before this (a stop while the picture was stored): nothing waits for the original — a listener added now
    // would never hear an abort that already happened (H2).
    if (req.signal.aborted) {
      dropOriginal();
      keptWithout("late");
      return 0;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const written = await Promise.race([
      originalWrite,
      new Promise<"late">((resolve) => {
        timer = setTimeout(() => resolve("late"), Math.max(0, timeLeft()));
        onAbort = () => resolve("late");
        req.signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
    clearTimeout(timer);
    if (onAbort) req.signal.removeEventListener("abort", onAbort);
    if (written === "late" || req.signal.aborted) {
      dropOriginal();
      keptWithout("late");
      return 0;
    }
    if (!written.ok) {
      keptWithout(written.step, written.err);
      return 0;
    }
    const original: GeneratedOriginal = { key: originalKey, size: vendorBytes.length, mime: still.inputMime };
    try {
      await p.db.tx((t) => nameOriginal(t, attachmentId, original, p.config));
      return original.size;
    } catch (err) {
      // Its COMMIT's answer may be what was lost: the row is asked once. Naming it, it is kept. Not naming it, the file is discarded.
      // Not known, it is left: committed, the row names it (the sweep never deletes a named key); not, its hold stands (the sweep's).
      const names = await p.db.query<{ original_key: string | null }>("select original_key from attachments where id = $1", [attachmentId]).then(
        (r) => r.rows[0]?.original_key === originalKey,
        () => undefined,
      );
      if (names === true) return original.size;
      keptWithout(err instanceof OriginalUnheld ? "unheld" : "name", err);
      if (names === false) await discardBlob(cleanup, originalKey, blobLog);
      return 0;
    }
  }
}
