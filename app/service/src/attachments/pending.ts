import type { Db, Queryable, Tx } from "../db.ts";
import { blobsUntil, type BlobStore } from "./blob.ts";
import { detailsLine } from "../log-errors.ts";

/**
 * Blobs that may exist with nothing referencing them (`pending_blobs`). Every blob write is bracketed:
 *
 *   holdBlob(db, key)        committed before the first byte is written
 *   blobs.put(key, …)
 *   releaseBlob(t, key)      in the transaction that makes a row reference the blob, or
 *   discardBlob(…, key)      when it is not wanted: deletes the blob, unless a row names it, then the record
 *
 * Whatever is still held past the upload deadline — the delete failed, the upload was cut off, the
 * process died between `put` and the row — is deleted by `sweepPendingBlobs`.
 *
 * Several rows may name one blob: a file passed on to another chat is not copied (store.ts `shareAttachments`). Whoever deletes a row, or
 * takes a key out of one, holds the blob in the same transaction and discards it after the commit, and need not ask who else names it:
 * `dropHeld` does, for all of them.
 *
 * A blob a row references is written again in its place when it is locked (words/job.ts). That job holds the blob's record and keeps the
 * record's row lock until it is done, and whoever deletes a blob takes that lock before the file: so the two never cross.
 */

/** How long past the upload deadline a held blob is left alone: its request may still be committing. */
export const PENDING_BLOB_GRACE_MS = 60_000;

/** A held blob older than this belongs to no live request any more. */
export function abandonedAfterMs(config: { uploadTotalTimeoutMs: number }): number {
  return config.uploadTotalTimeoutMs + PENDING_BLOB_GRACE_MS;
}

/** How long the store has to delete one blob: a transaction waits for it, and a store that never answers must not keep its connection. */
const DELETE_MS = 10_000;

/**
 * What happened to a held blob that did not go as planned, as a fixed code: the only thing logged besides the key. Never the error
 * itself — a storage error's message and stack can carry the store's path (L1 fix round, finding 6).
 */
export type BlobOutcome = "blob_delete_failed" | "blob_sweep_failed";

export interface BlobLog {
  error(details: { key: string; outcome: BlobOutcome }, msg: string): void;
}

/** Whether any row references the blob `key` (an SQL expression): an attachment, as its file or a picture's original; an avatar; a look. */
export const referenced = (key: string): string => `(exists (select 1 from attachments where blob_key = ${key})
               or exists (select 1 from attachments where original_key = ${key})
               or exists (select 1 from principals where avatar_key = ${key})
               or exists (select 1 from conversations where avatar_key = ${key})
               or exists (select 1 from agent_looks where full_key = ${key})
               or exists (select 1 from agent_looks where card_key = ${key}))`;

/**
 * Records `key` as possibly unreferenced. Call (outside a transaction, or inside one that commits) before writing it. A record that is
 * there already is taken, row lock and all: whoever has it locked may be about to delete it, and then this one is written after that.
 */
export async function holdBlob(q: Queryable, key: string): Promise<void> {
  await q.query("insert into pending_blobs (key) values ($1) on conflict (key) do update set key = excluded.key", [key]);
}

/**
 * In the transaction that makes a row reference `key`. Throws if the record is gone, i.e. the sweep
 * already took the blob after the deadline: the row must then not be written.
 */
export async function releaseBlob(t: Tx, key: string): Promise<void> {
  const res = await t.query("delete from pending_blobs where key = $1", [key]);
  if (res.rowCount !== 1) throw new Error(`blob ${key} is no longer held; it was swept after its deadline`);
}

/**
 * The one way a blob is deleted: in a transaction that has its record's row lock, when no row names it any more. The record goes either
 * way. Who names it is asked here, in a statement of its own after the lock: one that both waited and asked would answer from before the
 * wait, and of two removals at the same moment the last to look would still see the other's row, and the blob would stay for good. No row
 * can come to name it after that: whoever shares a file holds a row that names it until the new one is committed. Whether it was deleted.
 */
async function dropHeld(t: Tx, blobs: BlobStore, key: string): Promise<boolean> {
  const { rows } = await t.query<{ named: boolean }>(`select ${referenced("$1::text")} as named`, [key]);
  const unused = !rows[0]!.named;
  if (unused) await blobsUntil(blobs, AbortSignal.timeout(DELETE_MS)).delete(key);
  await t.query("delete from pending_blobs where key = $1", [key]);
  return unused;
}

/**
 * Once the transaction that held `key` and took it out of a row has committed, or when the row it was written for never came: deletes the
 * blob, unless another row names it, and its record. When it cannot, the record stays and the sweep tries again. Never throws; a failure
 * is logged. `db`: the service's `Db`, for a transaction of its own. (The type lets in what says no more than that it can ask; without
 * `tx` the blob is left to the sweep.)
 */
export async function discardBlob(deps: { db: Queryable & Partial<Pick<Db, "tx">>; blobs: BlobStore }, key: string, log: BlobLog): Promise<void> {
  try {
    if (!deps.db.tx) throw new Error("a blob is deleted in a transaction of its own");
    await deps.db.tx(async (t) => {
      await holdBlob(t, key); // (its lock; the record itself may be gone, swept before a late write came in)
      await dropHeld(t, deps.blobs, key);
    });
  } catch {
    log.error({ key, outcome: "blob_delete_failed" }, "could not delete an unused blob and its record; the sweep will retry it");
  }
}

/**
 * Discards every blob held for longer than `olderThanMs` (with any partial file), each in its own transaction (`dropHeld`): one that a row
 * names is kept, and only its record goes. (That is nothing odd: an erasure holds every file it takes a row from, and another chat may
 * have the file too.) If the delete fails the transaction rolls back and the record stays for the next sweep. One that somebody is
 * working on is passed over. Returns how many blobs were deleted.
 */
export async function sweepPendingBlobs(
  deps: { db: Db; blobs: BlobStore },
  olderThanMs: number,
  log: BlobLog = { error: (details, msg) => console.error(msg, detailsLine(details)) },
): Promise<number> {
  const { rows } = await deps.db.query<{ key: string }>(
    `select key from pending_blobs
      where created_at < now() - $1::double precision * interval '1 millisecond'
      order by created_at`,
    [olderThanMs],
  );
  let swept = 0;
  for (const { key } of rows) {
    try {
      const deleted = await deps.db.tx(async (t) => {
        const held = await t.query("select 1 from pending_blobs where key = $1 for update skip locked", [key]);
        return held.rowCount === 1 && (await dropHeld(t, deps.blobs, key));
      });
      if (deleted) swept++;
    } catch {
      log.error({ key, outcome: "blob_sweep_failed" }, "blob sweep: could not delete; it stays held and is retried next time");
    }
  }
  return swept;
}
