import type { AgentModel } from "../agents/store.ts";
import type { Config } from "../config.ts";
import type { Queryable } from "../db.ts";
import { isMemoryLanguage, type MemoryLanguage } from "./language.ts";
import { weight } from "./weight.ts";

/**
 * The notes of an Agent's memory as stored, and the one function that decides which of them a conversation may show
 * (`notesFor`). Three rooms: notes about the owner (`owner_notes`, shared by all their Agents), an Agent's own notes
 * (`agent_notes`), and what an Agent heard said in a group (`agent_hearsay`). A note is in the vault unless it was
 * sorted out; the vault is never shown in a group, except a note that began in that very group (and not even that to a
 * reply whose asker joined the group later than the Agent: `notesFor`).
 */

export type NoteKind = "owner" | "self";

export interface Note {
  id: string;
  kind: NoteKind;
  text: string;
  /** In the vault: a group never gets it (unless it began there). */
  vault: boolean;
  /** Who put it in or out of the vault: the sorting code ('auto') or the owner, whose choice is never re-sorted. */
  vaultBy: "auto" | "owner";
  /** The sorting was not sure: it went into the vault until the owner looks. */
  unsure: boolean;
  /** In the vault only because nobody could judge it (`Sorted.waiting`): still a note in the vault to everyone, until it is judged (waiting.ts). */
  waiting: boolean;
  /** The conversation it was learned in (null once that is gone, or when typed in the notes page). */
  originConversationId: string | null;
  origin: "review" | "owner" | "hearsay";
  createdAt: Date;
  updatedAt: Date;
  /** How many times the owner has mentioned it again (a review that found it repeated); never changes `updatedAt`. */
  strength: number;
  /** When it was last written or mentioned again. */
  seenAt: Date;
}

/**
 * Where a text belongs (sort.ts `sortNote`). `waiting`: in the vault because nobody could judge it — no judgement model, a day's limit, no
 * answer — and not because it was found private; it is judged once somebody can (waiting.ts).
 */
export interface Sorted {
  vault: boolean;
  unsure: boolean;
  waiting?: boolean;
}

export interface Hearsay {
  id: string;
  agentId: string;
  conversationId: string;
  speakerId: string | null;
  speakerName: string;
  text: string;
  saidAt: Date;
}

/** What each room holds at most, in weight (`MEMORY.roomOwner`, `roomSelf`, `roomHearsay`), and how many notes a room of notes holds (`roomNotes`; absent: no count limit). */
export interface Rooms {
  owner: number;
  self: number;
  hearsay: number;
  notes?: number;
}

export const roomOf = (config: Pick<Config, "memory">): Rooms => ({
  owner: config.memory.roomOwner,
  self: config.memory.roomSelf,
  hearsay: config.memory.roomHearsay,
  notes: config.memory.roomNotes,
});

/** What one hearsay entry costs its room, in weight: its text and the speaker's name, which every prompt that shows the entry carries. */
export const hearsayCost = (h: { speakerName: string; text: string }): number => weight(h.speakerName) + weight(h.text);

/** How much of the hearsay room `entries` fill: the one measure of it, in trimming, in undo and in the routes. */
export const hearsayUsed = (entries: ReadonlyArray<{ speakerName: string; text: string }>): number => entries.reduce((sum, h) => sum + hearsayCost(h), 0);

export interface NoteRow {
  id: string;
  text: string;
  vault: boolean;
  vault_by: "auto" | "owner";
  unsure: boolean;
  origin_conversation_id: string | null;
  origin: "review" | "owner" | "hearsay";
  created_at: Date;
  updated_at: Date;
  strength: number;
  seen_at: Date;
  waiting: boolean;
}

/**
 * SQL: the note is in the vault only until it is judged. The mark is the `updated_at` of the write that put it there, so that any write
 * since which did not say otherwise has ended it (migration 172).
 */
export const WAITING = "(vault and vault_by = 'auto' and sort_waiting_at is not null and sort_waiting_at = updated_at)";
export const NOTE_COLUMNS = `id, text, vault, vault_by, unsure, origin_conversation_id, origin, created_at, updated_at, strength, seen_at, ${WAITING} as waiting`;

export const toNote = (kind: NoteKind, r: NoteRow): Note => ({
  id: r.id,
  kind,
  text: r.text,
  vault: r.vault,
  vaultBy: r.vault_by,
  unsure: r.unsure,
  originConversationId: r.origin_conversation_id,
  origin: r.origin,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  strength: r.strength,
  seenAt: r.seen_at,
  waiting: r.waiting,
});

/** Every note about the owner, oldest first. */
export async function listOwnerNotes(q: Queryable, ownerId: string): Promise<Note[]> {
  const { rows } = await q.query<NoteRow>(`select ${NOTE_COLUMNS} from owner_notes where owner_id = $1 order by created_at, id`, [ownerId]);
  return rows.map((r) => toNote("owner", r));
}

/** Every note of the Agent's own, oldest first. */
export async function listAgentNotes(q: Queryable, agentId: string): Promise<Note[]> {
  const { rows } = await q.query<NoteRow>(`select ${NOTE_COLUMNS} from agent_notes where agent_id = $1 order by created_at, id`, [agentId]);
  return rows.map((r) => toNote("self", r));
}

/**
 * `listHearsay`'s predicate for `after` ($3): every message of the entry's group that can be the one it was written from — by its
 * speaker, created at its `said_at` as a JS Date held it — has a seq above the line, and there is one (an index read per entry:
 * `messages_sender_created_idx`). The message's microseconds were cut to the millisecond when the pass read them (pg's Date), and
 * the float step of that parse can cut one millisecond more: hence the two. 0 asks nothing.
 */
const AFTER_LINE = `
        and ($3::bigint = 0 or (select bool_and(m.seq > $3) from messages m
                                 where m.sender_id = agent_hearsay.speaker_id and m.conversation_id = agent_hearsay.conversation_id
                                   and m.created_at >= agent_hearsay.said_at and m.created_at < agent_hearsay.said_at + interval '2 milliseconds') is true)`;

/**
 * What the Agent heard, oldest first: in one group, or in all of them. With `after` (a seq of that one group, above 0: a reply's
 * asker's line, agents/context.ts `askerLine`) only what was written from a message after it: an entry is the message it was
 * written from (memory/hearsay.ts: its sender is the entry's speaker, its `created_at` the entry's `said_at`), and it is kept only
 * when every message of the group that can be that one has a seq above the line — none found (a speaker gone, a time that matches
 * nothing) or one at or before the line, and it is left out.
 */
export async function listHearsay(q: Queryable, agentId: string, conversationId?: string, after = 0): Promise<Hearsay[]> {
  const { rows } = await q.query<{
    id: string;
    agent_id: string;
    conversation_id: string;
    speaker_id: string | null;
    speaker_name: string;
    text: string;
    said_at: Date;
  }>(
    `select id, agent_id, conversation_id, speaker_id, speaker_name, text, said_at
       from agent_hearsay
      where agent_id = $1 and ($2::uuid is null or conversation_id = $2)${AFTER_LINE}
      order by created_at, id`,
    [agentId, conversationId ?? null, after],
  );
  return rows.map((r) => ({
    id: r.id,
    agentId: r.agent_id,
    conversationId: r.conversation_id,
    speakerId: r.speaker_id,
    speakerName: r.speaker_name,
    text: r.text,
    saidAt: r.said_at,
  }));
}

/**
 * The notes `agent` may be shown in a conversation: the usage rules, the only place they are written.
 * Nothing when its memory is off; no notes about the owner when it does not use the shared ones. In the owner's own
 * conversation with it everything is shown. In a group: the notes of either kind that are not in the vault, those that
 * began in that very group, and the hearsay of that group only; nothing else, ever.
 *
 * A group reply keeps to its asker's line (`line`: agents/context.ts `askerLine`, the product rule of 2026-11-20 — a reply
 * shows nothing of what was said in its group at or before it) here too: of the group's hearsay only what was written from a
 * message after it (`listHearsay` `after`). The vault's "began in that group" exception holds only for an asker who did not
 * join later than the Agent — their line at or before the Agent's current joining (`stay`, its membership now) — and then only
 * for a note made in that stay (`created_at` at or after its `joined_at`; an earlier stay's may hold words said before a
 * person seated between the two) that is not an owner-confirmed hearsay (made now from words of any time): the Agent reads
 * nothing of its stay that predates such an asker. A later asker, or a stay not given, is shown none of the vault — a note does
 * not record when in the group its words were said. A line of 0 (or none: the memory review's read, which shows no asker
 * anything) bounds nothing.
 */
export async function notesFor(
  q: Queryable,
  agent: { id: string; ownerId: string; memory: boolean; sharedNotes: boolean },
  where: { conversationId: string; group: boolean; line?: number; stay?: { joinedSeq: number; joinedAt: Date } },
): Promise<{ owner: Note[]; self: Note[]; hearsay: Hearsay[] }> {
  if (!agent.memory) return { owner: [], self: [], hearsay: [] };
  const line = where.group ? (where.line ?? 0) : 0;
  // In sequence: `q` may be one transaction client, which runs one query at a time.
  const owner = agent.sharedNotes ? await listOwnerNotes(q, agent.ownerId) : [];
  const self = await listAgentNotes(q, agent.id);
  const hearsay = await listHearsay(q, agent.id, where.group ? where.conversationId : undefined, line);
  if (!where.group) return { owner, self, hearsay };
  const stay = where.stay;
  const bornHere = (n: Note): boolean =>
    n.originConversationId === where.conversationId &&
    (line === 0 || (stay !== undefined && line <= stay.joinedSeq && n.origin !== "hearsay" && n.createdAt.getTime() >= stay.joinedAt.getTime()));
  const shown = (n: Note): boolean => !n.vault || bornHere(n);
  return { owner: owner.filter(shown), self: self.filter(shown), hearsay };
}

export type NewNotes = "auto" | "vault" | "open";

/** The owner's setting for what newly written notes do about the vault (`accounts.new_notes`); `auto` before they chose. */
export async function getNewNotes(q: Queryable, ownerId: string): Promise<NewNotes> {
  const { rows } = await q.query<{ new_notes: NewNotes }>("select new_notes from accounts where principal_id = $1", [ownerId]);
  return rows[0]?.new_notes ?? "auto";
}

/** Sets it, creating the owner's account as `ensureAccount` does. */
export async function setNewNotes(q: Queryable, ownerId: string, value: NewNotes): Promise<void> {
  await q.query(
    `insert into accounts (principal_id, new_notes) values ($1, $2)
     on conflict (principal_id) do update set new_notes = excluded.new_notes`,
    [ownerId, value],
  );
}

/**
 * Sets whether the owner's notes are consolidated while they are away (`accounts.dream`; on before they chose), creating the owner's
 * account as `setNewNotes` does.
 */
export async function setDream(q: Queryable, ownerId: string, value: boolean): Promise<void> {
  await q.query(
    `insert into accounts (principal_id, dream) values ($1, $2)
     on conflict (principal_id) do update set dream = excluded.dream`,
    [ownerId, value],
  );
}

/** A model the owner chose for the review calls (`accounts.memory_model`): what an Agent's model choice is. */
export type MemoryModelChoice = Exclude<AgentModel, null>;

/** The owner's choice of the model that tidies their memory; null (the default) is the site's memory model. */
export async function getMemoryModel(q: Queryable, ownerId: string): Promise<MemoryModelChoice | null> {
  const { rows } = await q.query<{ memory_model: MemoryModelChoice | null }>("select memory_model from accounts where principal_id = $1", [ownerId]);
  return rows[0]?.memory_model ?? null;
}

/** Sets it (null clears it), creating the owner's account as `setNewNotes` does. The caller has checked the choice. */
export async function setMemoryModel(q: Queryable, ownerId: string, choice: MemoryModelChoice | null): Promise<void> {
  await q.query(
    `insert into accounts (principal_id, memory_model) values ($1, $2::jsonb)
     on conflict (principal_id) do update set memory_model = excluded.memory_model`,
    [ownerId, choice === null ? null : JSON.stringify(choice)],
  );
}

/** The one language the owner's notes are written in (`accounts.memory_language`); null (the default) is automatic. */
export async function getMemoryLanguage(q: Queryable, ownerId: string): Promise<MemoryLanguage | null> {
  const { rows } = await q.query<{ memory_language: string | null }>("select memory_language from accounts where principal_id = $1", [ownerId]);
  const stored = rows[0]?.memory_language;
  return isMemoryLanguage(stored) ? stored : null;
}

export interface MemorySettings {
  newNotes: NewNotes;
  dream: boolean;
  memoryModel: MemoryModelChoice | null;
  memoryLanguage: MemoryLanguage | null;
}

/** All four of them, as `GET /api/me` tells them, in one statement: every client asks as it opens. */
export async function memorySettings(q: Queryable, ownerId: string): Promise<MemorySettings> {
  const { rows } = await q.query<{ new_notes: NewNotes; dream: boolean; memory_model: MemoryModelChoice | null; memory_language: string | null }>(
    "select new_notes, dream, memory_model, memory_language from accounts where principal_id = $1",
    [ownerId],
  );
  const r = rows[0];
  return {
    newNotes: r?.new_notes ?? "auto",
    dream: r?.dream ?? true,
    memoryModel: r?.memory_model ?? null,
    memoryLanguage: isMemoryLanguage(r?.memory_language) ? r.memory_language : null,
  };
}

/** Sets it (null clears it), creating the owner's account as `setNewNotes` does. The caller has checked the code. */
export async function setMemoryLanguage(q: Queryable, ownerId: string, language: MemoryLanguage | null): Promise<void> {
  await q.query(
    `insert into accounts (principal_id, memory_language) values ($1, $2)
     on conflict (principal_id) do update set memory_language = excluded.memory_language`,
    [ownerId, language],
  );
}
