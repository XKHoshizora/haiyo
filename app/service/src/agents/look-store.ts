import { newBlobKey, isMissingBlob, type BlobStore } from "../attachments/blob.ts";
import { discardBlob, holdBlob, releaseBlob, type BlobLog } from "../attachments/pending.ts";
import { ReencodeRefused, reencodeImage } from "../attachments/reencode.ts";
import { sniff } from "../attachments/sniff.ts";
import type { Db, Queryable, Tx } from "../db.ts";
import { AppError } from "../errors.ts";
import { lookSeenSql } from "../social/reach.ts";

/**
 * The Agent's look (design docs/design/2026-12-07-agent-look.md; migration 089): one picture and one current description per Agent, in
 * `agent_looks`. This module is its storage: the upload made into two clean files, the swap and the drop under the Agent's lock with the
 * old files held for the sweep in the same transaction, the owner's view of the row, and which file a viewer may load. Logs carry ids
 * and outcome codes only: never the description, never anything decoded from a picture.
 */

/** The most bytes an upload may have. */
export const LOOK_MAX_BYTES = 8 * 1024 * 1024;
/** The long side of each stored size, at most (never enlarged). */
export const LOOK_SIZES = { full: 1536, card: 768 } as const;
export type LookSize = keyof typeof LOOK_SIZES;
// The far limit of a description is the persona's (agents/persona.ts PERSONA_MAX; owner's ruling 2026-12-07: no fixed short cap, text
// over it refused at save with the persona's message, nothing cut). Migration 089's check says the same number
// (tests/migration-089-agent-looks.test.ts holds the two together); the save (`PATCH /api/agents/:id` `lookDescription`) validates with
// the persona's own schema.
/**
 * The upload's types, from its bytes (never the declared type). An animated PNG is a PNG: the sniff names it `image/apng` only when its
 * animation chunk lies within the bytes it reads, so it is admitted either way and, as a GIF is, stored as one still (review LOOK-H3).
 */
const LOOK_MIMES = new Set(["image/png", "image/apng", "image/jpeg", "image/webp", "image/gif"]);
const SNIFF_BYTES = 4100;
/** The type every stored file has: the re-encode writes WebP. */
export const LOOK_MIME = "image/webp";

export type LookState = "none" | "private" | "shown";
export type LookJob = "idle" | "queued" | "running" | "failed" | "no_model" | "no_budget";

export interface LookRow {
  agent_id: string;
  revision: number;
  state: LookState;
  full_key: string | null;
  card_key: string | null;
  description: string;
  description_source: "owner" | "writer" | null;
  job: LookJob;
  held: boolean;
}

/** What the owner's `agentView.look` says: null while there is no picture and no takedown hold. */
export interface LookView {
  revision: number;
  state: LookState;
  description: string;
  source: "owner" | "writer" | null;
  job: LookJob;
  held: boolean;
}

export const lookViewOf = (r: LookRow | null | undefined): LookView | null =>
  !r || (r.state === "none" && !r.held)
    ? null
    : { revision: r.revision, state: r.state, description: r.description, source: r.description_source, job: r.job, held: r.held };

const COLUMNS = "agent_id, revision, state, full_key, card_key, description, description_source, job, held";

/** The owner's view of each Agent's look, by Agent id (an Agent without one is missing from the map). */
export async function lookViewsOf(q: Queryable, agentIds: string[]): Promise<Map<string, LookView>> {
  if (agentIds.length === 0) return new Map();
  const { rows } = await q.query<LookRow>(`select ${COLUMNS} from agent_looks where agent_id = any($1::uuid[])`, [agentIds]);
  const out = new Map<string, LookView>();
  for (const r of rows) {
    const v = lookViewOf(r);
    if (v) out.set(r.agent_id, v);
  }
  return out;
}

/** The two files an upload becomes. */
export interface LookFiles {
  full: Buffer;
  card: Buffer;
}

/**
 * Makes the upload into the two files (attachments/reencode.ts: the shared step): `full` from the upload, `card` from `full` (already
 * clean). 400 `invalid_request` unless the bytes are PNG, JPEG, WebP or GIF that decode; 400 `image_too_large` over the pixel limit.
 */
export async function lookFilesOf(body: Buffer): Promise<LookFiles> {
  const { mime } = await sniff(body.subarray(0, SNIFF_BYTES));
  if (!LOOK_MIMES.has(mime)) throw new AppError(400, "invalid_request");
  try {
    const full = await reencodeImage(body, { longSide: LOOK_SIZES.full, format: "webp" });
    const card = await reencodeImage(full.data, { longSide: LOOK_SIZES.card, format: "webp" });
    return { full: full.data, card: card.data };
  } catch (err) {
    if (err instanceof ReencodeRefused) throw new AppError(400, err.code === "too_many_pixels" ? "image_too_large" : "invalid_request");
    throw err;
  }
}

/** The row of `agentId`, locked (none: null). */
async function lockLook(t: Tx, agentId: string): Promise<LookRow | null> {
  const { rows } = await t.query<LookRow>(`select ${COLUMNS} from agent_looks where agent_id = $1 for update`, [agentId]);
  return rows[0] ?? null;
}

/** Holds the keys of `row`'s files in `pending_blobs`, in the caller's transaction; returns them. */
async function holdFilesOf(t: Tx, row: LookRow | null): Promise<string[]> {
  const keys = [row?.full_key, row?.card_key].filter((k): k is string => typeof k === "string");
  for (const key of keys) await holdBlob(t, key);
  return keys;
}

/**
 * In the transaction that commits a new picture (the Agent locked by the caller): the next revision, the new files, `shown` (`private`
 * while `held`), the description cleared (nothing superseded is kept) and the writer's job set to `job`. The previous files are held
 * in `pending_blobs` in this transaction; their keys are returned, to be discarded after commit.
 */
export async function swapLook(t: Tx, agentId: string, keys: { full: string; card: string }, job: LookJob = "idle"): Promise<{ row: LookRow; previous: string[] }> {
  const current = await lockLook(t, agentId);
  const previous = await holdFilesOf(t, current);
  const { rows } = await t.query<LookRow>(
    `insert into agent_looks (agent_id, revision, state, full_key, card_key, description, description_source, job, job_lease_until, held, updated_at)
     values ($1, 1, 'shown', $2, $3, '', null, $4, null, false, now())
     on conflict (agent_id) do update set
       revision = agent_looks.revision + 1,
       state = case when agent_looks.held then 'private' else 'shown' end,
       full_key = excluded.full_key, card_key = excluded.card_key,
       description = '', description_source = null, job = excluded.job, job_lease_until = null, updated_at = now()
     returning ${COLUMNS}`,
    [agentId, keys.full, keys.card, job],
  );
  return { row: rows[0]!, previous };
}

/**
 * Drops the look of `agentId` in the caller's transaction (the Agent locked by the caller): `none`, the next revision, no files, no
 * text, the writer idle (a late result finds a stale revision). The files are held in `pending_blobs` in this transaction; their keys
 * are returned, to be discarded after commit. Nothing to drop (no row, or `none` already): null, and nothing changes. The one way a
 * look goes: removal by its owner, the Agent's deletion (`setAgentState`), and any future account erasure. `revision`: the one the
 * owner's removal was shown, compared under the look's lock — another picture is current (replaced elsewhere since): 409 `look_changed`,
 * and nothing changes.
 */
export async function dropLook(t: Tx, agentId: string, revision?: number): Promise<string[] | null> {
  const current = await lockLook(t, agentId);
  if (!current || current.state === "none") return null;
  if (revision !== undefined && current.revision !== revision) throw new AppError(409, "look_changed");
  const previous = await holdFilesOf(t, current);
  await t.query(
    `update agent_looks set revision = revision + 1, state = 'none', full_key = null, card_key = null, description = '', description_source = null,
            job = 'idle', job_lease_until = null, updated_at = now()
      where agent_id = $1`,
    [agentId],
  );
  return previous;
}

/**
 * An operator's takedown of revision `revision` of the look of `agentId` (task L6, `look:hide`; the Agent locked by the caller): when
 * that revision is still the current picture, it goes as a removal goes (`dropLook`: the next revision, no files, no text, the writer
 * idle) and the Agent is `held`, so later uploads stay `private` until `releaseLook`. The files are held in `pending_blobs` in this
 * transaction; their keys are returned, to be discarded after commit, with the state it had (`was`). When the revision is no longer the
 * current picture (replaced or removed since) nothing changes — a replacement survives — and the answer says which revision is current.
 */
export async function takeDownLook(t: Tx, agentId: string, revision: number): Promise<{ taken: string[]; was: LookState } | { current: number }> {
  const current = await lockLook(t, agentId);
  if (!current || current.state === "none" || current.revision !== revision) return { current: current?.revision ?? 0 };
  const taken = await holdFilesOf(t, current);
  await t.query(
    `update agent_looks set revision = revision + 1, state = 'none', full_key = null, card_key = null, description = '', description_source = null,
            job = 'idle', job_lease_until = null, held = true, updated_at = now()
      where agent_id = $1`,
    [agentId],
  );
  return { taken, was: current.state };
}

/**
 * Lifts an operator's hold on the look of `agentId` (task L6, `look:release`; the Agent locked by the caller): later uploads are shown
 * again, and a `private` picture uploaded while held is shown now (its revision unchanged: others never had it). `revision`: the one
 * the operator reviewed (`look:list --held`, `look:save --held`), compared under the look's lock — another one current now (uploaded
 * since): `{ changed }` with it, and nothing changes ("LOOK-4 rest": nothing unseen is shown). `wasHeld` false: there was no hold, and
 * nothing changed. `shown`: a picture became visible to others. `was`: the look's state and revision before.
 */
export async function releaseHeldLook(
  t: Tx,
  agentId: string,
  revision: number,
): Promise<{ wasHeld: false; shown: false } | { changed: number } | { wasHeld: true; shown: boolean; was: { state: LookState; revision: number } }> {
  const current = await lockLook(t, agentId);
  if (!current?.held) return { wasHeld: false, shown: false };
  if (current.revision !== revision) return { changed: current.revision };
  await t.query(
    `update agent_looks set held = false, state = case when state = 'private' then 'shown' else state end, updated_at = now() where agent_id = $1`,
    [agentId],
  );
  return { wasHeld: true, shown: current.state === "private", was: { state: current.state, revision: current.revision } };
}

/**
 * The owner's text for revision `revision` of the look of `agentId` (the Agent locked by the caller; `text` already checked with the
 * persona's rule, agents/persona.ts `agentPersona`): written as given, the source `owner` (none for an empty text), and a writer's job
 * still queued or out dropped (`idle`: the owner's text wins, a late result finds no running job). False — nothing written — when the
 * picture changed since (another revision) or there is none: the route answers 409 `look_changed`.
 */
export async function saveLookDescription(t: Tx, agentId: string, revision: number, text: string): Promise<boolean> {
  const { rowCount } = await t.query(
    `update agent_looks set description = $3, description_source = case when $3 = '' then null else 'owner' end,
            job = case when job in ('queued', 'running') then 'idle' else job end,
            job_lease_until = case when job in ('queued', 'running') then null else job_lease_until end, updated_at = now()
      where agent_id = $1 and revision = $2 and state <> 'none'`,
    [agentId, revision, text],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * A file store's failure as it may travel on — to the error log, to the command line: its code alone (`EACCES`, an S3 error's name).
 * The store's own error names the file's place (a file system error's message and `path`), which no log carries (review LOOK-18).
 */
function storageFailure(err: unknown): Error {
  const e = err as { code?: unknown; name?: unknown } | null;
  const given = typeof e?.code === "string" ? e.code : typeof e?.name === "string" ? e.name : "";
  const code = /^[A-Za-z0-9_]{1,64}$/.test(given) ? given : "unknown";
  return Object.assign(new Error(`the look's file store failed (${code})`), { code });
}

/** Deletes held files nothing references any more (after the transaction that dropped them committed). Never throws. */
export async function discardLookFiles(deps: { db: Queryable; blobs: BlobStore }, keys: readonly string[], log: BlobLog): Promise<void> {
  for (const key of keys) await discardBlob(deps, key, log);
}

/**
 * Stores `files` as the new look of an Agent: both written under holds committed first, then `swap` (in one transaction: it locks the
 * Agent and refuses as it must, then `swapLook`) commits them and releases their holds, and the previous files are discarded after
 * commit. A failure before the transaction's work was done (a write, a refusal of `swap`) discards the new files. Returns the row as
 * committed.
 */
export async function storeLookFiles(
  deps: { db: Db; blobs: BlobStore },
  log: BlobLog,
  files: LookFiles,
  swap: (t: Tx, keys: { full: string; card: string }) => Promise<{ row: LookRow; previous: string[] }>,
): Promise<LookRow> {
  const keys = { full: newBlobKey("look"), card: newBlobKey("look") };
  await holdBlob(deps.db, keys.full);
  await holdBlob(deps.db, keys.card);
  /** The transaction's own statements all ran: an error now came at (or after) its COMMIT. */
  let swapped = false;
  let done: { row: LookRow; previous: string[] };
  try {
    await deps.blobs.put(keys.full, files.full).catch((err: unknown) => Promise.reject(storageFailure(err)));
    await deps.blobs.put(keys.card, files.card).catch((err: unknown) => Promise.reject(storageFailure(err)));
    done = await deps.db.tx(async (t) => {
      const out = await swap(t, keys);
      await releaseBlob(t, keys.full);
      await releaseBlob(t, keys.card);
      swapped = true;
      return out;
    });
  } catch (err) {
    if (swapped) {
      // The COMMIT's answer may be what was lost (the connection dropped): the row then names these very files, which must not be
      // deleted. Only this transaction ever names these fresh keys, so a row naming them IS the commit. Asked once, as the pictures in
      // chat are (images/pipeline.ts): naming them, the upload stands (the previous files, held in that transaction, are the sweep's);
      // not naming them, they are discarded; not known, they are left — committed, a row names them and the sweep never deletes a named
      // key; not, their holds stand and the sweep deletes them.
      const named = await deps.db.query<LookRow>(`select ${COLUMNS} from agent_looks where full_key = $1 and card_key = $2`, [keys.full, keys.card]).then(
        (r) => r.rows[0] ?? null,
        () => undefined,
      );
      if (named) return named;
      if (named === undefined) throw err;
    }
    await discardLookFiles(deps, [keys.full, keys.card], log);
    throw err;
  }
  await discardLookFiles(deps, done.previous, log);
  return done.row;
}

/**
 * The key of the `size` file of Agent `agentId`'s look at revision `revision`, when `viewerId` may see it (`lookSeenSql`); null for
 * every other case alike (no such Agent or look, another revision, not theirs to see).
 */
export async function lookFileFor(q: Queryable, o: { agentId: string; viewerId: string; size: LookSize; revision: number; socialOn: string }): Promise<string | null> {
  const { rows } = await q.query<{ key: string }>(
    `select case when $3::text = 'full' then lk.full_key else lk.card_key end as key
       from agent_looks lk
      where lk.agent_id = $1::uuid and lk.revision = $4::int and ${lookSeenSql({ look: "lk", viewer: "$2::uuid", socialOn: o.socialOn })}`,
    [o.agentId, o.viewerId, o.size, o.revision],
  );
  return rows[0]?.key ?? null;
}

/**
 * The bytes of a stored look file — or of the drawn picture 设为形象 takes (agents/routes.ts) — or null when it is gone (dropped
 * meanwhile). Any other failure is thrown by its code alone.
 */
export async function readLookFile(blobs: BlobStore, key: string): Promise<Buffer | null> {
  try {
    const chunks: Buffer[] = [];
    for await (const c of (await blobs.get(key)) as AsyncIterable<Buffer>) chunks.push(c);
    return Buffer.concat(chunks);
  } catch (err) {
    if (!isMissingBlob(err)) throw storageFailure(err);
    return null;
  }
}
