import type { Queryable, Tx } from "../db.ts";
import { listAgentNotes, listOwnerNotes, NOTE_COLUMNS, toNote, WAITING, type Note, type NoteRow, type Rooms, type Sorted } from "./store.ts";

/**
 * Changing notes and hearsay: what the owner's routes need on top of the reads of store.ts. A room is the owner's
 * shared one or one Agent's own; every change to a room happens under `lockRoom`, so its limit holds when two requests
 * race. A note judged private, or put in the vault by its owner, never leaves it by itself: nothing here takes one out unless the caller
 * says so (`vault: false` in a patch, which only an owner-authenticated route sends). The one that may leave by itself was never judged:
 * it is in the vault only until it is (`waiting`; `settleWaiting`, which only waiting.ts calls).
 */

export type Room = { kind: "owner"; ownerId: string } | { kind: "self"; agentId: string };

const TABLE = { owner: "owner_notes", self: "agent_notes" } as const;
const COLUMN = { owner: "owner_id", self: "agent_id" } as const;
/** What `room` holds at most, in weight. */
export const roomLimit = (rooms: Rooms, kind: Room["kind"]): number => (kind === "owner" ? rooms.owner : rooms.self);

/** Whether `growth` more weight fits a room that holds `usedNow` of `limit` (a change that shrinks it always fits). */
export const fits = (usedNow: number, growth: number, limit: number): boolean => growth <= 0 || usedNow + growth <= limit;

const keyOf = (room: Room): string => (room.kind === "owner" ? room.ownerId : room.agentId);

/** The notes of `room`, oldest first. */
export const listRoom = (q: Queryable, room: Room): Promise<Note[]> => (room.kind === "owner" ? listOwnerNotes(q, room.ownerId) : listAgentNotes(q, room.agentId));

/**
 * A timestamp column as text in one explicit, session-independent format (UTC, microseconds): what a change records and
 * compares (a JS Date keeps milliseconds only, and the session's time zone must not matter). `$n::timestamptz` reads it back.
 */
export const exactTs = (column: string): string => `to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export interface ExactNote {
  note: Note;
  /** `created_at`, `updated_at` and `seen_at` as `exactTs` prints them. */
  createdAt: string;
  updatedAt: string;
  seenAt: string;
  /** `kept_at` the same way: when the owner last said that this note is not for others (permits.ts); null: never, and always of the Agent's own notes. */
  keptAt: string | null;
}

/** The notes of `room`, oldest first, with their exact timestamps from the same read. */
export async function listRoomExact(q: Queryable, room: Room): Promise<ExactNote[]> {
  const { rows } = await q.query<NoteRow & { created_x: string; updated_x: string; seen_x: string; kept_x: string | null }>(
    `select ${NOTE_COLUMNS}, ${exactTs("created_at")} as created_x, ${exactTs("updated_at")} as updated_x, ${exactTs("seen_at")} as seen_x,
            ${room.kind === "owner" ? exactTs("kept_at") : "null::text"} as kept_x
       from ${TABLE[room.kind]} where ${COLUMN[room.kind]} = $1 order by created_at, id`,
    [keyOf(room)],
  );
  return rows.map((r) => ({ note: toNote(room.kind, r), createdAt: r.created_x, updatedAt: r.updated_x, seenAt: r.seen_x, keptAt: r.kept_x }));
}

/**
 * The notes of `room`, oldest first, each with its version — its exact `updated_at` (`exactTs`) — from the same read: `listRoomExact`
 * without the two stamps a reply has no use for (what a reply in the owner's own conversation reads: memory/passage.ts `ownRoomNotes`).
 */
export async function listRoomVersioned(q: Queryable, room: Room): Promise<Array<{ note: Note; version: string }>> {
  const { rows } = await q.query<NoteRow & { version: string }>(
    `select ${NOTE_COLUMNS}, ${exactTs("updated_at")} as version from ${TABLE[room.kind]} where ${COLUMN[room.kind]} = $1 order by created_at, id`,
    [keyOf(room)],
  );
  return rows.map((r) => ({ note: toNote(room.kind, r), version: r.version }));
}

/**
 * `listRoomVersioned`, and in the same statement `value`: one more thing about whose room it is (`$1`), as SQL, with `params` from `$2` on.
 * It is there also when the room is empty.
 */
export async function listRoomWith(q: Queryable, room: Room, value: string, params: readonly unknown[] = []): Promise<{ notes: Array<{ note: Note; version: string }>; value: unknown }> {
  const { rows } = await q.query<{ value: unknown } & ((NoteRow & { version: string }) | { id: null })>(
    `select asked.value, n.* from (select ${value} as value) asked
       left join (select ${NOTE_COLUMNS}, ${exactTs("updated_at")} as version from ${TABLE[room.kind]} where ${COLUMN[room.kind]} = $1) n on true
      order by n.created_at, n.id`,
    [keyOf(room), ...params],
  );
  return { notes: rows.flatMap((r) => (r.id === null ? [] : [{ note: toNote(room.kind, r), version: r.version }])), value: rows[0]!.value };
}

/** What a write left of the notes `ids` of `room`, by id: the exact `updated_at` and `seen_at`, and the strength. */
export async function stampsOf(q: Queryable, room: Room, ids: ReadonlyArray<string>): Promise<Map<string, { updatedAt: string; seenAt: string; strength: number }>> {
  if (ids.length === 0) return new Map();
  const { rows } = await q.query<{ id: string; updated: string; seen: string; strength: number }>(
    `select id, ${exactTs("updated_at")} as updated, ${exactTs("seen_at")} as seen, strength from ${TABLE[room.kind]} where ${COLUMN[room.kind]} = $1 and id = any($2::uuid[])`,
    [keyOf(room), ids],
  );
  return new Map(rows.map((r) => [r.id, { updatedAt: r.updated, seenAt: r.seen, strength: r.strength }]));
}

/** One note of `room`, or null when it has none such. */
export async function readNote(q: Queryable, room: Room, id: string): Promise<Note | null> {
  const { rows } = await q.query<NoteRow>(`select ${NOTE_COLUMNS} from ${TABLE[room.kind]} where id = $1 and ${COLUMN[room.kind]} = $2`, [id, keyOf(room)]);
  return rows[0] ? toNote(room.kind, rows[0]) : null;
}

/** Holds `room` until the transaction ends: reading how much it holds and then adding are one step. */
export async function lockRoom(t: Tx, room: Room): Promise<void> {
  await t.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`memory-room:${room.kind}:${keyOf(room)}`]);
}

export interface NewNote {
  text: string;
  vault: boolean;
  vaultBy: "auto" | "owner";
  unsure: boolean;
  /** In the vault only because nobody could judge it: it is judged later (waiting.ts). */
  waiting?: boolean;
  origin: "review" | "owner" | "hearsay";
  originConversationId: string | null;
  /** A part split off another note keeps its strength, last-mentioned time and (`createdAt`, a microsecond later by `createdOffsetUs` each) the creation time; else 0, now, now. */
  strength?: number;
  seenAt?: string;
  createdAt?: string;
  createdOffsetUs?: number;
}

/** Adds a note to `room` (under `lockRoom`); returns its id. Notes added one after another list in that order (`clock_timestamp`, not the transaction's time). */
export async function insertNote(t: Tx, room: Room, n: NewNote): Promise<string> {
  const { rows } = await t.query<{ id: string }>(
    `insert into ${TABLE[room.kind]} (${COLUMN[room.kind]}, text, vault, vault_by, unsure, origin, origin_conversation_id, strength, seen_at, created_at, updated_at, sort_waiting_at)
     select $1, $2, $3, $4, $5, $6, $7, coalesce($8::int, 0), coalesce($9::timestamptz, c.ts), coalesce($10::timestamptz + $11::int * interval '1 microsecond', c.ts), c.ts, case when $12::boolean then c.ts end
       from (select clock_timestamp() as ts) c returning id`,
    [keyOf(room), n.text, n.vault, n.vaultBy, n.unsure, n.origin, n.originConversationId, n.strength ?? null, n.seenAt ?? null, n.createdAt ?? null, n.createdOffsetUs ?? 0, n.waiting === true],
  );
  return rows[0]!.id;
}

/** Puts back a note that was deleted (under `lockRoom`), as it was: same id, creation time and state. Its conversation may be gone by now: the column then goes null, as it would have. */
export async function restoreNote(
  t: Tx,
  room: Room,
  n: Pick<Note, "id" | "text" | "vault" | "vaultBy" | "unsure" | "origin" | "originConversationId"> & { createdAt: Date | string; updatedAt: Date | string; strength?: number; seenAt?: Date | string },
): Promise<void> {
  await t.query(
    `insert into ${TABLE[room.kind]} (${COLUMN[room.kind]}, id, text, vault, vault_by, unsure, origin, origin_conversation_id, created_at, updated_at, strength, seen_at)
     values ($1, $2, $3, $4, $5, $6, $7, (select id from conversations where id = $8), $9::timestamptz, $10::timestamptz, coalesce($11::int, 0), coalesce($12::timestamptz, now()))`,
    [keyOf(room), n.id, n.text, n.vault, n.vaultBy, n.unsure, n.origin, n.originConversationId, n.createdAt, n.updatedAt, n.strength ?? null, n.seenAt ?? null],
  );
}

export interface NotePatch {
  text?: string;
  vault?: boolean;
  vaultBy?: "auto" | "owner";
  unsure?: boolean;
  /** This write's text is in the vault only because nobody could judge it. Not given, the note waits for no judgement any more, whatever the write was: it stays where it is. */
  waiting?: boolean;
  /** Writes this exact `updated_at` (an undo putting a note back as it was) instead of a new clock value. */
  updatedAt?: string;
  /** Writes this exact strength / last-mentioned time (an undo, a merge), or `"now"` for the seen time (a review that wrote the note). Neither touches `updated_at`. */
  strength?: number;
  seenAt?: string;
  /**
   * An undo puts strength and last-mentioned time back as they were (`before`) without erasing what the owner mentioned since:
   * what the note gained over what the change left (`after`) stays on top of `before`, and a later seen time than the change left stays.
   */
  strengthBack?: { before: number; after: number };
  seenBack?: { before: string; after: string };
  /** The conversation the note began in: `null` clears it, left out keeps it (what to write is origin.ts's rule; an undo writes what was recorded). */
  originConversationId?: string | null;
  /** Whose words it holds from now on: the owner typed them anew (`owner`), or an Agent wrote over the owner's (`review`). Left out keeps it. */
  origin?: "owner" | "review";
}

/** Changes the fields given of a note of `room` (under `lockRoom`); false when `room` has no such note. Every call bumps `updated_at`, even when no value changes: it is how a change knows the owner touched a note since. */
export async function updateNote(t: Tx, room: Room, id: string, patch: NotePatch): Promise<boolean> {
  const { rowCount } = await t.query(
    `update ${TABLE[room.kind]}
        set text = coalesce($3, text), vault = coalesce($4, vault), vault_by = coalesce($5, vault_by),
            unsure = coalesce($6, unsure), updated_at = c.ts, sort_waiting_at = case when $16::boolean then c.ts end,
            strength = case when $8::int is not null then $8::int when $12::int is not null then greatest($12::int, $12::int + strength - $13::int) else strength end,
            seen_at = case when $9::text = 'now' then clock_timestamp() when $9::text is not null then $9::timestamptz
                           when $14::timestamptz is not null then (case when seen_at > $15::timestamptz then seen_at else $14::timestamptz end) else seen_at end,
            origin_conversation_id = case when $10::boolean then (select id from conversations where id = $11::uuid) else origin_conversation_id end,
            origin = coalesce($17, origin)
       from (select coalesce($7::timestamptz, clock_timestamp()) as ts) c
      where id = $1 and ${COLUMN[room.kind]} = $2`,
    [
      id,
      keyOf(room),
      patch.text ?? null,
      patch.vault ?? null,
      patch.vaultBy ?? null,
      patch.unsure ?? null,
      patch.updatedAt ?? null,
      patch.strength ?? null,
      patch.seenAt ?? null,
      patch.originConversationId !== undefined,
      patch.originConversationId ?? null,
      patch.strengthBack?.before ?? null,
      patch.strengthBack?.after ?? null,
      patch.seenBack?.before ?? null,
      patch.seenBack?.after ?? null,
      patch.waiting === true,
      patch.origin ?? null,
    ],
  );
  return rowCount === 1;
}

/** A note of `room` that still waits for its judgement: its text and exact version (`exactTs`). Null when there is no such note, or it waits no more. */
export async function waitingNote(q: Queryable, room: Room, id: string): Promise<{ text: string; version: string } | null> {
  const { rows } = await q.query<{ text: string; version: string }>(
    `select text, ${exactTs("updated_at")} as version from ${TABLE[room.kind]} where id = $1 and ${COLUMN[room.kind]} = $2 and ${WAITING}`,
    [id, keyOf(room)],
  );
  return rows[0] ?? null;
}

/**
 * What the late judgement of a waiting note came to (under `lockRoom`): it stays in the vault or leaves it, and waits no more. False, and
 * nothing written, when the note is not the version that was judged or waits no longer: whatever was written since has the last word.
 * `updated_at` stays, for the note says what it said: no undo, no card and no reply that was shown it has a changed note before it.
 */
export async function settleWaiting(t: Tx, room: Room, id: string, version: string, verdict: Sorted): Promise<boolean> {
  const { rowCount } = await t.query(
    `update ${TABLE[room.kind]} set vault = $4, unsure = $5, sort_waiting_at = null
      where id = $1 and ${COLUMN[room.kind]} = $2 and ${WAITING} and updated_at = $3::timestamptz`,
    [id, keyOf(room), version, verdict.vault, verdict.unsure],
  );
  return rowCount === 1;
}

/** This note is to stay in the vault — its owner would not take it out, or an answer locked it — (under `lockRoom`): it waits for no judgement any more. */
export async function keepInVault(t: Tx, room: Room, id: string): Promise<void> {
  await t.query(`update ${TABLE[room.kind]} set sort_waiting_at = null where id = $1 and ${COLUMN[room.kind]} = $2`, [id, keyOf(room)]);
}

/**
 * The owner said at `at` (a time, or one as `exactTs` prints it) that these notes of `room` are not for others (under `lockRoom`): no permission given before that reaches them
 * (permits.ts). Never earlier than what is there. `updated_at` is not touched: a note in the vault already says what it said. The Agent's
 * own notes are told to nobody by a permission, so there is nothing to write of them.
 */
export async function keepFromOthers(t: Tx, room: Room, ids: ReadonlyArray<string>, at: Date | string): Promise<void> {
  if (room.kind !== "owner" || ids.length === 0) return;
  await t.query("update owner_notes set kept_at = greatest(kept_at, coalesce($3::timestamptz, clock_timestamp())) where owner_id = $1 and id = any($2::uuid[])", [room.ownerId, ids, at === "now" ? null : at]);
}

/** Writes exactly this `kept_at` (as `exactTs` prints it): what a note made of others takes from them, and what an undo puts back. */
export async function putKept(t: Tx, room: Room, id: string, at: string | null): Promise<void> {
  if (room.kind === "owner") await t.query("update owner_notes set kept_at = $3::timestamptz where owner_id = $1 and id = $2", [room.ownerId, id, at]);
}

/**
 * The owner mentioned these notes of `room` again: each is one stronger and seen now. `updated_at` is not touched (this is
 * not a change anybody is told of, and it must never make an undo stale). Notes that are gone are skipped.
 */
export async function bumpNotes(q: Queryable, room: Room, ids: ReadonlyArray<string>): Promise<void> {
  if (ids.length === 0) return;
  await q.query(
    `update ${TABLE[room.kind]} set strength = strength + 1, seen_at = clock_timestamp() where ${COLUMN[room.kind]} = $1 and id = any($2::uuid[])`,
    [keyOf(room), ids],
  );
}

/** Deletes a note of `room`; false when `room` has no such note. */
export async function deleteNote(q: Queryable, room: Room, id: string): Promise<boolean> {
  const { rowCount } = await q.query(`delete from ${TABLE[room.kind]} where id = $1 and ${COLUMN[room.kind]} = $2`, [id, keyOf(room)]);
  return rowCount === 1;
}

/** One entry of the Agent's hearsay with its timestamps exactly as stored (`exactTs`: what a change records to put it back). */
export interface HearsayExact {
  id: string;
  conversationId: string;
  speakerId: string | null;
  speakerName: string;
  text: string;
  saidAt: string;
  createdAt: string;
}

/** Holds the Agent's hearsay room until the transaction ends (the account lock is taken first): reading how much it holds and changing it are one step. */
export async function lockHearsay(t: Tx, agentId: string): Promise<void> {
  await t.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`memory-hearsay:${agentId}`]);
}

/** Every hearsay entry of the Agent (all its groups), oldest first, with exact timestamps. */
export async function listHearsayExact(q: Queryable, agentId: string): Promise<HearsayExact[]> {
  const { rows } = await q.query<{ id: string; conversation_id: string; speaker_id: string | null; speaker_name: string; text: string; said: string; created: string }>(
    `select id, conversation_id, speaker_id, speaker_name, text, ${exactTs("said_at")} as said, ${exactTs("created_at")} as created
       from agent_hearsay where agent_id = $1 order by created_at, id`,
    [agentId],
  );
  return rows.map((r) => ({ id: r.id, conversationId: r.conversation_id, speakerId: r.speaker_id, speakerName: r.speaker_name, text: r.text, saidAt: r.said, createdAt: r.created }));
}

/** Adds an entry to the Agent's hearsay (under `lockHearsay`); returns its id. Entries added one after another list in that order. */
export async function insertHearsay(
  t: Tx,
  agentId: string,
  h: { conversationId: string; speakerId: string; speakerName: string; text: string; saidAt: Date },
): Promise<string> {
  const { rows } = await t.query<{ id: string }>(
    `insert into agent_hearsay (agent_id, conversation_id, speaker_id, speaker_name, text, said_at, created_at)
     select $1, $2, $3, $4, $5, $6, c.ts from (select clock_timestamp() as ts) c returning id`,
    [agentId, h.conversationId, h.speakerId, h.speakerName, h.text, h.saidAt],
  );
  return rows[0]!.id;
}

/** Puts back an entry that was deleted, as it was (same id and times). False when its group is gone (the entry went with it); a speaker who is gone leaves the entry with no speaker id. */
export async function restoreHearsay(t: Tx, agentId: string, h: HearsayExact): Promise<boolean> {
  const { rowCount } = await t.query(
    `insert into agent_hearsay (agent_id, id, conversation_id, speaker_id, speaker_name, text, said_at, created_at)
     select $1, $2, c.id, (select id from principals where id = $4), $5, $6, $7::timestamptz, $8::timestamptz from conversations c where c.id = $3`,
    [agentId, h.id, h.conversationId, h.speakerId, h.speakerName, h.text, h.saidAt, h.createdAt],
  );
  return rowCount === 1;
}

/** Deletes entries of the Agent's hearsay by id; the ids of those it really deleted. */
export async function deleteHearsay(q: Queryable, agentId: string, ids: ReadonlyArray<string>): Promise<string[]> {
  if (ids.length === 0) return [];
  const { rows } = await q.query<{ id: string }>("delete from agent_hearsay where agent_id = $1 and id = any($2::uuid[]) returning id", [agentId, ids]);
  return rows.map((r) => r.id);
}

/** Deletes one of the Agent's hearsay entries and returns it; null when the Agent has no such one. */
export async function takeHearsay(
  q: Queryable,
  agentId: string,
  id: string,
): Promise<{ text: string; conversationId: string } | null> {
  const { rows } = await q.query<{ text: string; conversation_id: string }>(
    "delete from agent_hearsay where id = $1 and agent_id = $2 returning text, conversation_id",
    [id, agentId],
  );
  return rows[0] ? { text: rows[0].text, conversationId: rows[0].conversation_id } : null;
}
