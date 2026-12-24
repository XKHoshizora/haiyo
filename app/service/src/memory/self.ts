import type { AgentRow } from "../agents/store.ts";
import type { Config } from "../config.ts";
import type { Db, Queryable, Tx } from "../db.ts";
import { disabledSql } from "../principals/active.ts";
import { didOpen } from "../words/lock.ts";
import { weight, weightOf } from "./weight.ts";

/**
 * 自述 (docs/design/2026-12-16-agent-in-its-own-words.md): the few sentences an Agent writes about itself, for its owner alone. The same
 * Agent talks to its owner, to strangers and in groups, and a model told to keep something to one of them does not: so the text has ONE
 * reader for replies (`selfFor`), which answers only a reply to the owner's own words in their own conversation, and one for the owner's
 * page (`selfPage`). Everything else runs as if there were no text.
 *
 * This file is the only code that names the table (migration 181; tests/self-places.test.ts holds it to that). self-writer.ts adds to it,
 * once a week at most; nothing of the Agent's changes a sentence or takes one out, but a persona that no longer goes with it. The owner
 * may rewrite one or take it out: the Agent's stays in the table then, so that it is not written again. It is there only while the Agent's
 * own lines it rests on are (`HOLDS`); the hourly clean-up deletes what is not (`clearSelf`). Nothing of it is ever logged.
 */

/** The whole text, in weight: it goes with every reply of the owner's own chat, paid as the persona is. Full, nothing is added. */
export const SELF_MAX = 200;
/** Days from one writing to the next: under a week, so that an Agent met every Saturday is met by it on Saturdays. */
export const EVERY_DAYS = 6;
/** How far back every writing looks: a thing said once in one week and once in another was said on two days. */
export const WINDOW_DAYS = 28;
/** An owner who has not written to the Agent for this long is not written for. */
const OWNER_WROTE_DAYS = 7;
/** The most Agents one sweep sends to write: the rest are found by the next one, a quarter of an hour later. */
const AT_ONCE = 20;
/** A sentence is new on the page for this long. */
const NEW_MS = 7 * 86_400_000;

type LearnConfig = Pick<Config, "memory">;
/** Whether it is there for this owner: written, shown to them and in their Agents' answers to them; or none of it. */
export const selfOn = (config: LearnConfig, ownerId: string): boolean => config.memory.learn.self === "on" || config.memory.learn.selfTesters.includes(ownerId);

/** SQL: every line the row `s` rests on is still there. (Its owner's own rests on none.) */
const HOLDS = `not exists (select 1 from unnest(s.message_ids) x(id) where not exists (select 1 from messages m where m.id = x.id and m.removed_at is null))`;

/** A sentence of the text. */
export interface SelfLine {
  id: string;
  text: string;
  writtenAt: Date;
  /** The persona it was last asked about beside. */
  personaVersion: number;
  /** Its owner wrote it: nothing but them touches it again. */
  byOwner: boolean;
}

/** The text as it stands, in order, and what the owner took out of the Agent's, the latest first. */
export async function readSelf(q: Queryable, agentId: string): Promise<{ now: SelfLine[]; removed: string[] }> {
  const { rows } = await q.query<SelfLine & { removedAt: Date | null }>(
    `select s.id, s.text, s.written_at as "writtenAt", s.persona_version as "personaVersion", cardinality(s.message_ids) = 0 as "byOwner", s.removed_at as "removedAt"
       from agent_self_lines s where s.agent_id = $1 and ${HOLDS} order by s.written_at, s.id`,
    [agentId],
  );
  return {
    now: rows.filter((r) => r.removedAt === null).map(({ removedAt: _no, ...line }) => line),
    removed: rows.filter((r) => r.removedAt !== null).sort((a, b) => b.removedAt!.getTime() - a.removedAt!.getTime()).map((r) => r.text),
  };
}

/**
 * THE one way the text reaches a model that answers somebody: none unless it is there for this owner (`selfOn`) and the Agent keeps notes;
 * then the owner's own sentences, and the Agent's that were asked about beside the persona as it is now; none that did not open
 * (words/lock.ts). The caller is agents/port-impl.ts, for a reply to the owner's own words in their own conversation and nothing else.
 */
export async function selfFor(q: Queryable, config: LearnConfig, agent: Pick<AgentRow, "id" | "ownerId" | "memory" | "persona" | "personaVersion">): Promise<string[]> {
  if (!selfOn(config, agent.ownerId) || !agent.memory || agent.persona === "") return [];
  return (await readSelf(q, agent.id)).now.filter((l) => (l.byOwner || l.personaVersion === agent.personaVersion) && didOpen(l.text)).map((l) => l.text);
}

export interface SelfPage {
  lines: Array<{ id: string; text: string; isNew: boolean; byOwner: boolean }>;
}
/** What the Agent's owner is shown on its page: the text, with its memory off too (as its notes are). */
export async function selfPage(q: Queryable, config: LearnConfig, agent: Pick<AgentRow, "id" | "ownerId">, now: Date): Promise<SelfPage> {
  if (!selfOn(config, agent.ownerId)) return { lines: [] };
  const { now: lines } = await readSelf(q, agent.id);
  return { lines: lines.map(({ id, text, byOwner, writtenAt }) => ({ id, text, byOwner, isNew: !byOwner && now.getTime() - writtenAt.getTime() < NEW_MS })) };
}

/** The owner takes a sentence out: their own is gone, the Agent's not to be written again. False: it was gone already, as they want it. */
export async function dropSelf(t: Tx, agentId: string, id: string): Promise<boolean> {
  const its = await t.query("update agent_self_lines set removed_at = now() where agent_id = $1 and id = $2 and removed_at is null", [agentId, id]);
  await t.query("delete from agent_self_lines where agent_id = $1 and id = $2 and message_ids = '{}'", [agentId, id]);
  return its.rowCount === 1;
}

/**
 * The owner's own words (the Agent's row locked by the caller), in place of the sentence `id`. "gone": there is no such sentence any more;
 * `left`: how much there is room for, when it is too much.
 */
export async function saveSelf(t: Tx, agent: Pick<AgentRow, "id" | "personaVersion">, id: string, text: string): Promise<"done" | "gone" | { left: number }> {
  const { now } = await readSelf(t, agent.id);
  const line = now.find((l) => l.id === id);
  if (line === undefined) return "gone";
  if (line.text === text) return "done";
  const left = SELF_MAX - weightOf(now.filter((l) => l !== line));
  if (weight(text) > left) return { left: Math.max(0, left) };
  await t.query(
    "insert into agent_self_lines (agent_id, text, persona_version, written_at) select agent_id, $2, $3, written_at from agent_self_lines where id = $1",
    [id, text, agent.personaVersion],
  );
  await dropSelf(t, agent.id, id);
  return "done";
}

/** The owners it is there for; null: everyone. */
const onlyFor = (config: LearnConfig): string[] | null => (config.memory.learn.self === "on" ? null : config.memory.learn.selfTesters);
/**
 * SQL: Agent `a` of `p` may try to write at `$1`, for the owners `$2` (`onlyFor`): it keeps notes and is at work, its owner is there and
 * wrote to it this week, and its next try has come. Whether it said enough is what the try finds out (self-writer.ts).
 */
const DUE = `a.memory and not a.paused and a.deleted_at is null and a.disabled_at is null and a.producer is distinct from 'external' and a.persona <> ''
  and (a.self_next_at is null or a.self_next_at <= $1::timestamptz) and ($2::uuid[] is null or p.owner_id = any($2::uuid[])) and not ${disabledSql("p.owner_id")}
  and exists (select 1 from agent_conversations o join messages m on m.conversation_id = o.conversation_id
               where o.agent_id = a.principal_id and o.owner_id = p.owner_id and m.sender_id = p.owner_id and m.kind in ('text', 'file')
                 and m.removed_at is null and m.created_at > $1::timestamptz - ${OWNER_WROTE_DAYS} * interval '1 day')`;

/** The Agents that are due, whoever has waited longest first. */
export async function dueSelf(q: Queryable, config: LearnConfig, now: Date): Promise<string[]> {
  const owners = onlyFor(config);
  if (owners?.length === 0) return [];
  const { rows } = await q.query<{ id: string }>(
    `select a.principal_id as id from agents a join principals p on p.id = a.principal_id where ${DUE} order by a.self_next_at nulls first, a.principal_id limit ${AT_ONCE}`,
    [now, owners],
  );
  return rows.map((r) => r.id);
}

/**
 * Takes a try before anything is spent: the next one is tomorrow, whatever comes of this one (`settleSelf` alone makes it a week). `since`:
 * from when on what the Agent said counts. Null when it is not due, or another process took it.
 */
export async function claimSelf(db: Db, config: LearnConfig, agentId: string, now: Date): Promise<{ since: Date } | null> {
  const { rows } = await db.query<{ since: Date }>(
    `update agents a set self_next_at = $1::timestamptz + interval '1 day' from principals p where p.id = a.principal_id and a.principal_id = $3 and ${DUE}
      returning greatest(a.self_from, $1::timestamptz - ${WINDOW_DAYS} * interval '1 day') as since`,
    [now, onlyFor(config), agentId],
  );
  return rows[0] ?? null;
}

/** What the Agent said was read, and whatever came of it written: the next try is next week's. */
export async function settleSelf(q: Queryable, agentId: string, now: Date): Promise<void> {
  await q.query(`update agents set self_next_at = $2::timestamptz + ${EVERY_DAYS} * interval '1 day' where principal_id = $1`, [agentId, now]);
}

/** Memory was turned on without looking back, in that transaction (pipeline.ts `memorySwitched`): what was said while it was off is never read. */
export async function selfFromNow(t: Tx, agentId: string): Promise<void> {
  await t.query("update agents set self_from = now() where principal_id = $1", [agentId]);
}

/** What was asked about beside the persona of version `personaVersion`, the Agent's row locked: `kept` stand with it, `ended` are gone. */
export async function besidePersona(t: Tx, personaVersion: number, kept: readonly string[], ended: readonly string[]): Promise<void> {
  await t.query("update agent_self_lines set persona_version = $2 where id = any($1::uuid[])", [kept, personaVersion]);
  await t.query("delete from agent_self_lines where id = any($1::uuid[]) and removed_at is null", [ended]);
}

/** A sentence that passed every check, and the lines it rests on. */
export interface NewSentence {
  text: string;
  messageIds: string[];
}
/** Adds `sentences`, the Agent's row locked: each only while every line it rests on is there. How many were written. */
export async function addSelf(t: Tx, agentId: string, personaVersion: number, sentences: readonly NewSentence[]): Promise<number> {
  let written = 0;
  for (const s of sentences) {
    const { rowCount } = await t.query(
      `insert into agent_self_lines (agent_id, text, persona_version, message_ids, written_at)
       select $1, $2, $3, s.message_ids, clock_timestamp() from (select $4::bigint[] as message_ids) s where ${HOLDS}`,
      [agentId, s.text, personaVersion, s.messageIds],
    );
    written += rowCount ?? 0;
  }
  return written;
}

/** Everything the Agent ever wrote about itself: it is deleted (agents/routes.ts, accounts/erase.ts), in that transaction. */
export async function forgetSelf(t: Tx, agentId: string): Promise<void> {
  await t.query("delete from agent_self_lines where agent_id = $1", [agentId]);
}

/** Part of the periodic clean-up (sweep.ts): the sentences a line of which is gone, and those of an Agent that is. */
export async function clearSelf(q: Queryable): Promise<void> {
  await q.query(`delete from agent_self_lines s where not ${HOLDS} or exists (select 1 from agents a where a.principal_id = s.agent_id and a.deleted_at is not null)`);
}
