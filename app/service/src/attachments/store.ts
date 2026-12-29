import { randomUUID } from "node:crypto";
import type { Config } from "../config.ts";
import { assertCanUpload, lockForWrite, VISIBLE_JOIN } from "../conversations/store.ts";
import type { Db, Queryable, Tx } from "../db.ts";
import { AppError, type AttachmentState } from "../errors.ts";
import type { AttachmentRef } from "../messages/model.ts";
import { socialPlaceSql } from "../social/place.ts";
import type { BlobStore } from "./blob.ts";
import { discardBlob, holdBlob, releaseBlob, type BlobOutcome } from "./pending.ts";
import { detailsLine } from "../log-errors.ts";

export type AttachmentQuotas = Pick<Config, "attachmentQuotaBytes" | "attachmentSiteQuotaBytes">;

export interface NewAttachment {
  conversationId: string;
  uploaderId: string;
  blobKey: string;
  /** Already sanitised for display. */
  name: string;
  size: number;
  /** Decided by the server from the bytes. */
  mime: string;
  inline: boolean;
  preview?: AttachmentRef["preview"] | null;
}

/**
 * Sent and unsent together, in one scan, each stored file once however many rows name it. Downloadable originals take site space but do
 * not use the Agent's allowance.
 */
export async function usedBytes(q: Queryable, uploaderId: string | null = null): Promise<{ site: number; uploader: number }> {
  const { rows } = await q.query<{ site: string; uploader: string }>(
    `select coalesce(sum(size + originals), 0) as site, coalesce(sum(size) filter (where theirs), 0) as uploader
       from (select max(size) as size, coalesce(sum(original_size), 0) as originals, bool_or(uploader_id = $1) as theirs
               from attachments group by blob_key) f`,
    [uploaderId],
  );
  return { site: Number(rows[0]!.site), uploader: Number(rows[0]!.uploader) };
}

/**
 * Before streaming we only know to ask whether one more byte fits. At commit we know the exact stored size. `toSite`: how many of them
 * the site does not store yet. Where nothing is added there is always room.
 */
export async function assertAttachmentSpace(q: Queryable, config: AttachmentQuotas, uploaderId: string | null, bytes = 1, toSite = bytes): Promise<void> {
  const used = await usedBytes(q, uploaderId);
  const full = (taken: number, more: number, quota: number): boolean => more > 0 && taken + more > quota;
  if (full(used.site, toSite, config.attachmentSiteQuotaBytes) || (uploaderId !== null && full(used.uploader, bytes, config.attachmentQuotaBytes))) {
    throw new AppError(413, "too_large", { reason: "quota" });
  }
}

/**
 * A single transaction lock covers every increase, including simultaneous writes by different uploaders.
 * Count in a separate statement after the wait so READ COMMITTED sees the preceding writer's commit.
 * The two-key lock has its own namespace, separate from conversation pair locks.
 */
async function lockSpace(t: Tx): Promise<void> {
  await t.query("select pg_advisory_xact_lock($1::int, 0)", [0x617474]); // "att"
}

/**
 * The last step of an upload, once its bytes are in the blob store. Takes the locks a send takes (pair
 * lock for a direct chat, then the conversation row) and re-checks, as a send would, that the uploader is
 * still a current member (404 `not_found`) who may send (403 `cannot_send` with the reason; not that the other blocked them, which
 * the message says). Then, under
 * the site lock so concurrent uploads are counted one after another, both quotas (413 `too_large`
 * `{reason: "quota"}`), and inserts the row, releasing the blob's pending record in the same
 * transaction (see pending.ts). The caller discards the blob if this throws.
 */
export async function insertAttachment(t: Tx, a: NewAttachment, config: Pick<Config, "social"> & AttachmentQuotas): Promise<AttachmentRef> {
  const lock = await lockForWrite(t, a.conversationId, a.uploaderId);
  await assertCanUpload(t, lock, config);
  return storeAttachment(t, a, config);
}

async function storeAttachment(t: Tx, a: NewAttachment, config: AttachmentQuotas): Promise<AttachmentRef> {
  await lockSpace(t);
  await assertAttachmentSpace(t, config, a.uploaderId, a.size);
  await releaseBlob(t, a.blobKey);
  const { rows } = await t.query<{ id: string }>(
    `insert into attachments (conversation_id, uploader_id, blob_key, name, size, mime, inline, preview)
     values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb) returning id`,
    [a.conversationId, a.uploaderId, a.blobKey, a.name, a.size, a.mime, a.inline, a.preview ?? null],
  );
  return { id: rows[0]!.id, name: a.name, size: a.size, inline: a.inline };
}

export interface Downloadable {
  blobKey: string;
  name: string;
  size: number;
  mime: string;
  inline: boolean;
  /** Only when asked (`withOriginal`): a picture's original (migration 094), or null when it has none. */
  original?: { key: string; size: number; mime: string } | null;
}

/** Who may read a file, as `from`: the attachments whose message, in their own conversation, is visible to `$1` now. */
const READABLE = `attachments a
       join messages m on m.id = a.message_id and m.conversation_id = a.conversation_id
       ${VISIBLE_JOIN}`;

/**
 * The attachment, if and only if the message that carries it (in the attachment's own conversation) is
 * visible to `readerId` right now under the visibility rule. One statement: lookup and permission come
 * from the same snapshot. Null for every other case alike — unknown id, never sent (the uploader's own: `findUnsent`), another conversation, a late joiner's pre-join message, a member who left or was removed. `within`: also
 * only when its message is in that conversation, after seq `after` and at most `upTo` (what a group reply's file tool may
 * read: agents/tools/file.ts). `notSocial`: and never one in a social conversation (`agent_social`) unless `within` names that
 * conversation: what an Agent's tool may read in its own conversation (the same one statement, so the tool has no access rule of its own).
 * `withOriginal`: the same statement also reads the picture's original (migration 094) — what `GET /api/pictures/:id/original` asks, so
 * the original is fetched by exactly the picture's own rule; nothing else asks for it (an Agent's tools never do), and without it the
 * statement is the one it was.
 */
export async function findDownloadable(
  q: Queryable,
  readerId: string,
  attachmentId: string,
  within: { conversationId: string; after: number; upTo: number } | null = null,
  notSocial = false,
  withOriginal = false,
): Promise<Downloadable | null> {
  const { rows } = await q.query<{ blob_key: string; name: string; size: string; mime: string; inline: boolean; original_key?: string | null; original_size?: string | null; original_mime?: string | null }>(
    `select a.blob_key, a.name, a.size, a.mime, a.inline${withOriginal ? ", a.original_key, a.original_size, a.original_mime" : ""}
       from ${READABLE}
      where a.id = $2
        and ($3::uuid is null or (a.conversation_id = $3::uuid and m.seq > $4::bigint and m.seq <= $5::bigint))
        and (not $6::boolean or $3::uuid is not null or not exists (select 1 from conversations sc where sc.id = a.conversation_id and ${socialPlaceSql("sc")}))`,
    [readerId, attachmentId, within?.conversationId ?? null, within?.after ?? 0, within?.upTo ?? 0, notSocial],
  );
  const r = rows[0];
  if (!r) return null;
  const found: Downloadable = { blobKey: r.blob_key, name: r.name, size: Number(r.size), mime: r.mime, inline: r.inline };
  if (withOriginal) found.original = r.original_key && r.original_mime ? { key: r.original_key, size: Number(r.original_size), mime: r.original_mime } : null;
  return found;
}

/**
 * Files passed on to another chat (design 2026-12-29 "Files are shared, not copied"): for each of `ids` a new attachment in
 * `conversationId`, `readerId` its uploader, that names the same blob under the same name, type and preview. No message carries it yet:
 * the send claims and links it as any upload of theirs. A picture's original and what a document was made from (`made`) stay with the
 * chat they came from. In the order of `ids`; null, and nothing made, when one of them is not `readerId`'s to read now, by the rule of
 * `findDownloadable`, or gone. The caller's transaction holds the target conversation's locks and has asked the right to write there.
 *
 * The rows shared from stay locked until it ends: a removal of one waits, and then finds the new row (pending.ts `dropHeld`), or it came
 * first and there is nothing to share. Only what `readerId` holds no row of yet is new to their allowance (413 as for an upload), and
 * nothing is to the site's. The site lock comes before the rows, as `nameOriginal` takes the two.
 */
export async function shareAttachments(t: Tx, readerId: string, ids: readonly string[], conversationId: string, config: AttachmentQuotas): Promise<AttachmentRef[] | null> {
  if (ids.length === 0) return [];
  await lockSpace(t);
  const { rows } = await t.query<{ id: string; name: string; size: string; inline: boolean; mime: string }>(
    `select a.id, a.name, a.size, a.inline, a.mime from ${READABLE}
      where a.id = any($2::uuid[])
      order by a.id
      for share of a`,
    [readerId, ids],
  );
  const sources = new Map(rows.map((r) => [r.id, r]));
  const shared: AttachmentRef[] = [];
  for (const id of ids) {
    const r = sources.get(id);
    if (!r) return null;
    shared.push({ id: randomUUID(), name: r.name, size: Number(r.size), inline: r.inline, mime: r.mime });
  }
  const fresh = await t.query<{ bytes: string }>(
    `select coalesce(sum(size), 0) as bytes
       from (select distinct a.blob_key, a.size from attachments a
              where a.id = any($1::uuid[]) and not exists (select 1 from attachments o where o.blob_key = a.blob_key and o.uploader_id = $2)) f`,
    [ids, readerId],
  );
  await assertAttachmentSpace(t, config, readerId, Number(fresh.rows[0]!.bytes), 0);
  await t.query(
    `insert into attachments (id, conversation_id, uploader_id, blob_key, name, size, mime, inline, preview)
     select x.id, $3, $4, a.blob_key, a.name, a.size, a.mime, a.inline, a.preview
       from unnest($1::uuid[], $2::uuid[]) as x (id, source) join attachments a on a.id = x.source`,
    [shared.map((s) => s.id), ids, conversationId, readerId],
  );
  return shared;
}

/** The person's own upload that no message carries yet, until the sweep takes it: what their composer shows of it. Null to everybody else. */
export async function findUnsent(q: Queryable, uploaderId: string, attachmentId: string): Promise<Downloadable | null> {
  const { rows } = await q.query<{ blob_key: string; name: string; size: string; mime: string; inline: boolean }>(
    "select blob_key, name, size, mime, inline from attachments where id = $1 and uploader_id = $2 and message_id is null",
    [attachmentId, uploaderId],
  );
  const r = rows[0];
  return r ? { blobKey: r.blob_key, name: r.name, size: Number(r.size), mime: r.mime, inline: r.inline } : null;
}

/**
 * For a send (inside its transaction, under the conversation lock): the sender's own attachment in this
 * conversation that no message carries yet, row-locked until commit. Null otherwise.
 */
export async function claimAttachment(
  t: Tx,
  attachmentId: string,
  conversationId: string,
  senderId: string,
): Promise<AttachmentRef | null> {
  const { rows } = await t.query<{ id: string; name: string; size: string; inline: boolean; mime: string }>(
    `select id, name, size, inline, mime from attachments
      where id = $1 and conversation_id = $2 and uploader_id = $3 and message_id is null
      for update`,
    [attachmentId, conversationId, senderId],
  );
  const r = rows[0];
  return r ? { id: r.id, name: r.name, size: Number(r.size), inline: r.inline, mime: r.mime } : null;
}

/** Links a claimed attachment to its message. False if it was linked already (the send must fail). */
export async function linkAttachment(t: Tx, attachmentId: string, messageId: string): Promise<boolean> {
  const res = await t.query("update attachments set message_id = $2 where id = $1 and message_id is null", [
    attachmentId,
    messageId,
  ]);
  return res.rowCount === 1;
}

/**
 * For an album's send (design 2026-12-01 §4.2; inside its transaction, under the conversation lock): the sender's own unsent
 * attachments in this conversation among `ids`, row-locked until commit IN ID ORDER (two sends of the same files never wait in a
 * circle), returned in `ids`' order — the picker's — with each id present at most once. Ids that are not claimable are simply
 * absent: the caller compares the count and asks `unclaimableStates` why. A row the sweep is retiring is waited for and, once
 * the sweep commits, is gone (never claimed without its bytes).
 */
export async function claimAttachments(t: Tx, ids: readonly string[], conversationId: string, senderId: string): Promise<AttachmentRef[]> {
  const { rows } = await t.query<{ id: string; name: string; size: string; inline: boolean; mime: string }>(
    `select id, name, size, inline, mime from attachments
      where id = any($1::uuid[]) and conversation_id = $2 and uploader_id = $3 and message_id is null
      order by id
      for update`,
    [ids, conversationId, senderId],
  );
  const byId = new Map(rows.map((r) => [r.id, { id: r.id, name: r.name, size: Number(r.size), inline: r.inline, mime: r.mime }]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}

/**
 * Why each of `ids` could not be claimed, in `ids`' order, decided as §4.2 says: `sent` (the sender's upload here, already in a
 * message), `expired` (the sweep's tombstone of the sender's upload here), else `not_yours` — unknown, someone else's, another
 * conversation's, one answer, so nothing about others' rows is told. One statement, in the send's transaction.
 */
export async function unclaimableStates(
  t: Tx,
  ids: readonly string[],
  conversationId: string,
  senderId: string,
): Promise<Array<{ id: string; state: AttachmentState }>> {
  const { rows } = await t.query<{ id: string; state: AttachmentState }>(
    `select x.id::text as id,
            case when exists (select 1 from attachments a
                               where a.id = x.id and a.conversation_id = $2 and a.uploader_id = $3 and a.message_id is not null) then 'sent'
                 when exists (select 1 from attachment_expiries e
                               where e.attachment_id = x.id and e.conversation_id = $2 and e.uploader_id = $3) then 'expired'
                 else 'not_yours' end as state
       from unnest($1::uuid[]) with ordinality as x(id, n)
      order by x.n`,
    [ids, conversationId, senderId],
  );
  return rows;
}

/** Links an album's claimed attachments to its message: how many were linked (anything but all of them: the send must fail). */
export async function linkAttachments(t: Tx, ids: readonly string[], messageId: string): Promise<number> {
  const res = await t.query("update attachments set message_id = $2 where id = any($1::uuid[]) and message_id is null", [ids, messageId]);
  return res.rowCount ?? 0;
}

/** How long the sweep keeps the tombstone of an upload it retired (`attachment_expiries`): the `expired` answer of an album's send. */
export const EXPIRY_TOMBSTONE_DAYS = 7;

export interface SweepLog {
  /** `outcome`: a blob's failed deletion, as `BlobLog` says it (never the storage error); `err`: a database error. */
  error(details: { err?: unknown; outcome?: BlobOutcome; attachmentId: string }, msg: string): void;
}

/**
 * Retires ONE attachment no message carries — crash-safe (design 2026-12-01 §4.2): one transaction locks it (`skip locked`: a row a
 * send holds is passed over), records its blob as possibly unreferenced (`holdBlob`, pending.ts), writes the `attachment_expiries`
 * tombstone, deletes the row and COMMITS; only then is the blob deleted (`discardBlob`). A crash or a failing delete after the commit
 * leaves a held blob, which `sweepPendingBlobs` deletes after the upload deadline; a failure before it leaves the row and its bytes as
 * they were. A picture's original (migration 094) is held and deleted with it, the same way. Whether it was retired; throws when the
 * transaction fails (nothing changed).
 */
export async function retireOrphan(deps: { db: Db; blobs: BlobStore }, id: string, log: SweepLog): Promise<boolean> {
  const of = (await deps.db.query<{ conversation_id: string; uploader_id: string }>("select conversation_id, uploader_id from attachments where id = $1 and message_id is null", [id])).rows[0];
  if (!of) return false;
  return retire(deps, { id, conversationId: of.conversation_id, uploaderId: of.uploader_id }, log, {}, true);
}

/**
 * `wait`: whether a conversation or uploader row another transaction holds is waited for (`retireOrphan`: this one row, now) or the
 * row is passed over, unretired, for the next sweep (`sweepOrphans`: one send's lock must not hold up the cleanup of every other row).
 */
async function retire(
  deps: { db: Db; blobs: BlobStore },
  { id, conversationId, uploaderId }: { id: string; conversationId: string; uploaderId: string },
  log: SweepLog,
  o: { keepStoredPictures?: boolean },
  wait: boolean,
): Promise<boolean> {
  const key = await deps.db.tx(async (t) => {
    // Never beside a send in that conversation, which may be claiming this very row. Its conversation FIRST, in a send's order (its
    // conversation, then its attachments): holding the attachment row while waiting for the conversation a send holds
    // — the send itself waiting for that attachment — would be a deadlock. The uploader's row as the tombstone's foreign key takes it.
    const held = wait ? "" : " skip locked";
    const conversation = await t.query(`select 1 from conversations where id = $1 for share${held}`, [conversationId]);
    const uploader = await t.query(`select 1 from principals where id = $1 for key share${held}`, [uploaderId]);
    if (conversation.rowCount === 0 || uploader.rowCount === 0) return undefined; // held by a send (or gone): the next sweep's
    const found = await t.query<{ blob_key: string; original_key: string | null }>(
      o.keepStoredPictures
        ? `select a.blob_key, a.original_key from attachments a
            where a.id = $1 and a.message_id is null
              and not exists (select 1 from image_generations g where g.attachment_id = a.id and g.state = 'stored')
              for update of a skip locked`
        : "select blob_key, original_key from attachments where id = $1 and message_id is null for update skip locked",
      [id],
    );
    const row = found.rows[0];
    if (!row) return undefined; // just sent, being sent, already swept — or a stored picture's
    // A picture's original (migration 094) lives and dies with its row: both keys are held, both files deleted after the commit.
    const keys = row.original_key === null ? [row.blob_key] : [row.blob_key, row.original_key];
    for (const k of keys) await holdBlob(t, k);
    await t.query(
      `insert into attachment_expiries (attachment_id, conversation_id, uploader_id) values ($1, $2, $3)
       on conflict (attachment_id) do nothing`,
      [id, conversationId, uploaderId],
    );
    await t.query("delete from attachments where id = $1", [id]);
    return keys;
  });
  if (key === undefined) return false;
  for (const k of key) await discardBlob(deps, k, { error: ({ outcome }, msg) => log.error({ outcome, attachmentId: id }, msg) });
  return true;
}

/**
 * Retires attachments no message carries that are older than `olderThanMinutes`, each as `retireOrphan` retires one (its own
 * transaction, then its blob) — except that a row whose conversation or uploader another transaction holds (a send's lock) is passed
 * over, never waited for: the next sweep takes it. So a claimable row never points at missing bytes. Then tombstones older than `EXPIRY_TOMBSTONE_DAYS`
 * are deleted. Failures are logged (by attachment id) and do not stop the sweep. `o.keepStoredPictures`: a picture a `stored` record
 * still holds is not swept, however old (only while pictures in chat are on: the statement is otherwise the one it was). Returns how
 * many rows were retired.
 */
export async function sweepOrphans(
  deps: { db: Db; blobs: BlobStore },
  olderThanMinutes: number,
  log: SweepLog = { error: (details, msg) => console.error(msg, detailsLine(details)) },
  o: { keepStoredPictures?: boolean } = {},
): Promise<number> {
  const { rows } = await deps.db.query<{ id: string; conversation_id: string; uploader_id: string }>(
    // A file written by send_file is held only by its running reply until the post. Its last call may outlive the sweep's
    // hour. Pass over just the documents this reply could have stored, from its start on: older orphans of the same Agent
    // still go, as do this run's on the next sweep if it dies. An explicit retirement by the worker need never wait for that.
    `select a.id, a.conversation_id, a.uploader_id from attachments a
      where a.message_id is null and a.created_at < now() - $1::double precision * interval '1 minute'
        and (a.inline or not exists (
          select 1 from agent_runs r where r.agent_id = a.uploader_id and r.conversation_id = a.conversation_id
            and r.purpose = 'reply' and r.status = 'running' and r.started_at <= a.created_at
        ))
      order by a.created_at`,
    [olderThanMinutes],
  );
  let swept = 0;
  for (const { id, conversation_id: conversationId, uploader_id: uploaderId } of rows) {
    try {
      if (await retire(deps, { id, conversationId, uploaderId }, log, o, false)) swept++;
    } catch (err) {
      log.error({ err, attachmentId: id }, "attachment sweep: could not retire; it stays and is retried next time");
    }
  }
  try {
    await deps.db.query("delete from attachment_expiries where expired_at < now() - make_interval(days => $1)", [EXPIRY_TOMBSTONE_DAYS]);
  } catch (err) {
    log.error({ err, attachmentId: "" }, "attachment sweep: could not delete old expiry tombstones; retried next time");
  }
  return swept;
}

/**
 * The last step of storing a picture the service itself made (pictures in chat, design 2026-12-07 §8): its bytes are in the blob store
 * under a held key (pending.ts `holdBlob`), and the caller's transaction holds the run's locks (its conversation row, its Agent's,
 * its own: so the Agent is where the run left it, and nothing of a person's write rule is asked — the reply's post asks its own).
 * Under the site lock the quotas are checked for the site and the Agent (413 `too_large` `{reason: "quota"}`) — then the row
 * is inserted, unlinked, an inline still, and the blob's pending record released in the same transaction. The caller discards the
 * blob if this throws. The picture's original is not named here (`nameOriginal`, in a transaction of its own afterwards): nothing
 * of the original can abort the picture's step.
 * `inline` false: a text file the Agent wrote (`send_file`, agents/tools/send-file.ts; design 2026-12-10) — the same step, the same
 * uploader and quota, a document instead of a still (a download, never shown in the page).
 */
export async function storeGenerated(t: Tx, a: Omit<NewAttachment, "inline">, config: AttachmentQuotas, inline = true): Promise<AttachmentRef> {
  const ref = await storeAttachment(t, { ...a, inline }, config);
  return { ...ref, mime: a.mime };
}

/** `nameOriginal` found the original's journal record gone (the sweep took it after its deadline): the row must not name it. */
export class OriginalUnheld extends Error {}

/**
 * Names a stored picture's original (design 2026-12-07 "Original, kept for download"; migration 094): the vendor's own file, written
 * under a held key of its own, AFTER the picture's own transaction committed. In the caller's transaction (its own, small): the
 * picture's row `attachmentId` — still there, naming no original yet — gets `original_key`, `original_size`, `original_mime`, and the
 * original's journal record is released. Throws, changing nothing, when the row is gone or already names one (`Error`) or the record
 * is gone (`OriginalUnheld`), or the site is full. The caller discards the extra file and keeps the picture.
 */
export async function nameOriginal(t: Tx, attachmentId: string, original: GeneratedOriginal, config: AttachmentQuotas): Promise<void> {
  await lockSpace(t);
  await assertAttachmentSpace(t, config, null, original.size);
  const named = await t.query(
    "update attachments set original_key = $2, original_size = $3, original_mime = $4 where id = $1 and original_key is null",
    [attachmentId, original.key, original.size, original.mime],
  );
  if (named.rowCount !== 1) throw new Error(`attachment ${attachmentId} is gone, or already names an original`);
  const released = await t.query("delete from pending_blobs where key = $1", [original.key]);
  if (released.rowCount !== 1) throw new OriginalUnheld(`blob ${original.key} is no longer held; it was swept after its deadline`);
}

/** A picture's original as its storing step names it: its held key, its size, and its type as the decoder read it. */
export interface GeneratedOriginal {
  key: string;
  size: number;
  mime: string;
}
