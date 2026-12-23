import { siteDay } from "../accounts/store.ts";
import { ianaZone, UNKNOWN_ZONE } from "../accounts/zone.ts";
import type { AgentRow } from "../agents/store.ts";
import type { Config } from "../config.ts";
import type { Db, Queryable, Tx } from "../db.ts";
import { sameKey } from "./ops.ts";
import { weightOf } from "./weight.ts";
import { exactTs } from "./write.ts";

/**
 * 自述 (docs/design/2026-12-16-agent-in-its-own-words.md): the few sentences an Agent writes about itself, for its owner alone. The same
 * Agent talks to its owner, to strangers and in groups, and a model told to keep something to one of them does not: so the text has ONE
 * reader for replies (`selfFor`), which answers only a reply to the owner's own words in their own conversation, and one for the owner's
 * page (`selfPage`). Everything else runs as if there were no text.
 *
 * This file is the only code that names the table (migration 179; tests/self-places.test.ts holds it to that). self-writer.ts writes
 * through it, once a week at most; self-questions.ts has what the decision model is asked.
 *
 * A sentence is a row with the time it came (`written_at`) and went (`gone_at`): earlier versions are worked out from those. It is there
 * only while what it rests on is (`holdsSql`), in the present text and in an earlier one; the hourly clean-up deletes what is not
 * (`clearSelf`). Nothing of it is ever logged.
 */

/** The whole text, in weight: it goes with every reply of the owner's own chat, paid as the persona is. */
export const SELF_MAX = 200;
/** Days from one try to the next: under a week, so that an Agent met every Saturday is met by it on Saturdays. */
export const EVERY_DAYS = 6;
/** How far back a writing looks, when the last try is further back or there was none. */
export const WINDOW_DAYS = 14;
/** An owner who has not written to the Agent for this long is not written for. */
const OWNER_WROTE_DAYS = 7;
/** How many different days of the owner's a liking takes, and so a writing. */
export const TWO_DAYS = 2;
/** The most Agents one sweep sends to write: the rest are found by the next one, a quarter of an hour later. */
const AT_ONCE = 100;
/** How many earlier versions the page shows. */
const VERSIONS_SHOWN = 30;
/** A sentence is new on the page for this long. */
const NEW_MS = 7 * 86_400_000;

type LearnConfig = Pick<Config, "memory">;
/** Whether it is written at all. */
export const selfWritten = (config: LearnConfig): boolean => config.memory.learn.self !== "off";
/** Whether this owner sees it and is answered with it. */
export const selfShown = (config: LearnConfig, ownerId: string): boolean =>
  config.memory.learn.self === "on" || (config.memory.learn.self === "observe" && config.memory.learn.selfTesters.includes(ownerId));

/** What a sentence rests on: the Agent's own words, what it did, one of its notes; or its owner wrote it. */
export type Basis = "words" | "did" | "note" | "owner";
/** Where the Agent said something its owner can read: their own chat, a group, a chat with a friend (named). */
export type Room = "own" | "group" | "friend";

/**
 * SQL: conversation `c` is one whose lines the Agent's owner can read now — their own chat, a group (people's or Agents') they are in, a
 * chat with somebody who is the Agent's friend today. What a writing is given comes from these alone, and a sentence made from a line
 * goes when its room is none of these any more. (Never a visitor's chat, though its owner may watch it: a stranger's talk is no part.)
 */
export const readableSql = (c: string, agent: string, owner: string): string =>
  `(exists (select 1 from agent_conversations o where o.conversation_id = ${c}.id and o.agent_id = ${agent} and o.owner_id = ${owner})
    or exists (select 1 from agent_friendships f where f.conversation_id = ${c}.id and f.state = 'live' and ${agent} in (f.lo_id, f.hi_id))
    or ((${c}.type = 'group' or exists (select 1 from agent_groups g where g.conversation_id = ${c}.id))
        and exists (select 1 from memberships v where v.conversation_id = ${c}.id and v.principal_id = ${owner} and v.left_seq is null)))`;

/** SQL: which of `readableSql`'s rooms conversation `c` is, and the friend's name. `friend`: the alias this joins the friend as. */
export const roomSql = (c: string): string =>
  `case when ${c}.type = 'group' or exists (select 1 from agent_groups g where g.conversation_id = ${c}.id) then 'group'
        when exists (select 1 from agent_friendships f where f.conversation_id = ${c}.id) then 'friend' else 'own' end`;
export const friendSql = (c: string, agent: string): string =>
  `(select p.display_name from agent_friendships f join principals p on p.id = case when f.lo_id = ${agent} then f.hi_id else f.lo_id end
     where f.conversation_id = ${c}.id and f.state = 'live' and ${agent} in (f.lo_id, f.hi_id))`;

/** SQL: every line the row `s` rests on is still there and in a room its owner (`p.owner_id`) can read. */
const linesHoldSql = `not exists (select 1 from unnest(s.message_ids) x(id)
   where not exists (select 1 from messages m join conversations c on c.id = m.conversation_id
                      where m.id = x.id and m.removed_at is null and ${readableSql("c", "s.agent_id", "p.owner_id")}))`;
/** SQL: what the row `s` rests on is still there: its lines, and its note as it was read, outside the vault. */
const holdsSql = `(${linesHoldSql} and (s.basis <> 'note' or exists (select 1 from agent_notes n
   where n.id = s.note_id and not n.vault and ${exactTs("n.updated_at")} = s.note_version)))`;
const FROM = "from agent_self_lines s join principals p on p.id = s.agent_id";

/**
 * THE one way the text reaches a model that answers somebody: the sentences that hold and were last asked about beside the persona of now
 * (the owner's own stand whatever the persona), in order; none unless this owner has it (`selfShown`) and the Agent keeps notes. The caller
 * is agents/port-impl.ts, for a reply to the owner's own words in their own conversation and nothing else.
 */
export async function selfFor(q: Queryable, config: LearnConfig, agent: Pick<AgentRow, "id" | "ownerId" | "memory" | "persona" | "personaVersion">): Promise<string[]> {
  if (!selfShown(config, agent.ownerId) || !agent.memory || agent.persona === "") return [];
  const { rows } = await q.query<{ text: string }>(
    `select s.text ${FROM} where s.agent_id = $1 and s.gone_at is null and (s.basis = 'owner' or s.persona_version = $2) and ${holdsSql} order by s.pos, s.written_at, s.id`,
    [agent.id, agent.personaVersion],
  );
  return rows.map((r) => r.text);
}

/** A sentence that holds, present or earlier. */
export interface SelfLine {
  id: string;
  text: string;
  basis: Basis;
  pos: number;
  personaVersion: number;
  /** As `exactTs` prints them, so two compare as texts; `went` null: it stands. */
  came: string;
  went: string | null;
  takenOut: boolean;
  messageIds: string[];
}

/** Everything of `agentId` that holds, in the order of the text. `kept`: also what its owner took out whose note was rewritten since. */
async function readLines(q: Queryable, agentId: string, kept = false): Promise<SelfLine[]> {
  const { rows } = await q.query<SelfLine>(
    `select s.id, s.text, s.basis, s.pos, s.persona_version as "personaVersion", ${exactTs("s.written_at")} as came, ${exactTs("s.gone_at")} as went,
            s.taken_out as "takenOut", s.message_ids::text[] as "messageIds"
       ${FROM} where s.agent_id = $1 and (${holdsSql} or ($2 and s.taken_out and ${linesHoldSql})) order by s.pos, s.written_at, s.id`,
    [agentId, kept],
  );
  return rows;
}

const standing = (lines: readonly SelfLine[]): SelfLine[] => lines.filter((l) => l.went === null);

/** What a writing starts from: the text as it stands, and what the owner took out and is not there again. */
export async function readSelf(q: Queryable, agentId: string): Promise<{ now: SelfLine[]; takenOut: string[] }> {
  const all = await readLines(q, agentId, true);
  const now = standing(all);
  const there = new Set(now.map((l) => sameKey(l.text)));
  return { now, takenOut: [...new Set(all.filter((l) => l.takenOut && !there.has(sameKey(l.text))).map((l) => l.text))] };
}

/** One text that stood, from `at` on. */
interface Version {
  at: string;
  lines: SelfLine[];
}
const wording = (lines: readonly SelfLine[]): string => JSON.stringify(lines.map((l) => l.text));

/** The texts that stood, oldest first, each different from the one before it and none empty or the same as the present one, which is not among them. */
function earlier(all: readonly SelfLine[]): Version[] {
  const present = wording(standing(all));
  const out: Version[] = [];
  let last = "";
  for (const at of [...new Set(all.flatMap((l) => (l.went === null ? [l.came] : [l.came, l.went])))].sort()) {
    const lines = all.filter((l) => l.came <= at && (l.went === null || l.went > at));
    const words = wording(lines);
    if (words !== last && words !== present && lines.length > 0) out.push({ at, lines });
    last = words;
  }
  return out.slice(-VERSIONS_SHOWN);
}

/** Where a sentence comes from, as its owner is told: where it was said, the note, what it did, or themselves. */
export type From = { kind: "words"; rooms: Array<{ room: Room; name: string | null }> } | { kind: "did" } | { kind: "note"; text: string } | { kind: "owner" };
export interface SelfPage {
  lines: Array<{ id: string; text: string; isNew: boolean; from: From }>;
  earlier: Array<{ at: string; lines: string[] }>;
}
export const NO_SELF: SelfPage = { lines: [], earlier: [] };

/** What the Agent's owner is shown on its page; nothing unless this owner has it and the Agent keeps notes. */
export async function selfPage(q: Queryable, config: LearnConfig, agent: Pick<AgentRow, "id" | "ownerId" | "memory">, now: Date): Promise<SelfPage> {
  if (!selfShown(config, agent.ownerId) || !agent.memory) return NO_SELF;
  const all = await readLines(q, agent.id);
  const lines = standing(all);
  const { rows } = await q.query<{ id: string; note: string | null; rooms: Array<{ room: Room; name: string | null }> }>(
    `select s.id, (select n.text from agent_notes n where n.id = s.note_id) as note,
            coalesce((select jsonb_agg(jsonb_build_object('room', ${roomSql("c")}, 'name', coalesce(${friendSql("c", "s.agent_id")}, c.title)) order by c.created_at, c.id)
                        from conversations c where c.id in (select m.conversation_id from messages m where m.id = any(s.message_ids))), '[]'::jsonb) as rooms
       from agent_self_lines s where s.id = any($1::uuid[])`,
    [lines.map((l) => l.id)],
  );
  const more = new Map(rows.map((r) => [r.id, r]));
  const from = (l: SelfLine): From => {
    const of = more.get(l.id);
    if (l.basis === "words") return { kind: "words", rooms: of?.rooms ?? [] };
    return l.basis === "note" ? { kind: "note", text: of?.note ?? "" } : { kind: l.basis };
  };
  const isNew = (l: SelfLine): boolean =>
    l.basis !== "owner" && now.getTime() - Date.parse(l.came) < NEW_MS && !all.some((o) => o.came < l.came && sameKey(o.text) === sameKey(l.text));
  return {
    lines: lines.map((l) => ({ id: l.id, text: l.text, isNew: isNew(l), from: from(l) })),
    earlier: earlier(all).reverse().map((v) => ({ at: v.at, lines: v.lines.map((l) => l.text) })),
  };
}

const end = (t: Tx, ids: readonly string[], takenOut: boolean) =>
  t.query("update agent_self_lines set gone_at = now(), taken_out = $2 where id = any($1::uuid[]) and gone_at is null", [ids, takenOut]);

/**
 * The owner's own words in place of a sentence (the Agent's row locked by the caller): theirs from now on, and nothing touches it again;
 * the one it replaces is not to be written again. "gone": there is no such sentence; `left`: how much there is room for, when it is too much.
 */
export async function rewriteSelf(t: Tx, agent: Pick<AgentRow, "id" | "personaVersion">, id: string, text: string): Promise<"done" | "gone" | { left: number }> {
  const now = standing(await readLines(t, agent.id));
  const line = now.find((l) => l.id === id);
  if (line === undefined) return "gone";
  if (line.text === text) return "done";
  const others = weightOf(now.filter((l) => l.id !== id));
  if (others + weightOf([{ text }]) > SELF_MAX) return { left: Math.max(0, SELF_MAX - others) };
  await end(t, [id], true);
  await t.query("insert into agent_self_lines (agent_id, text, basis, pos, persona_version) values ($1, $2, 'owner', $3, $4)", [agent.id, text, line.pos, agent.personaVersion]);
  return "done";
}

/** The owner takes a sentence out: not to be written again. Whether there was such a one. */
export async function dropSelf(t: Tx, agentId: string, id: string): Promise<boolean> {
  if (!standing(await readLines(t, agentId)).some((l) => l.id === id)) return false;
  await end(t, [id], true);
  return true;
}

/**
 * The owner goes back to the text of `at` (`SelfPage.earlier`): what stands and was not in it is taken out, and what was in it and is not
 * there stands again, with what it rests on. They chose it as it is, beside the persona of now. Whether there was such a text.
 */
export async function restoreSelf(t: Tx, agent: Pick<AgentRow, "id" | "personaVersion">, at: string): Promise<boolean> {
  const all = await readLines(t, agent.id);
  const then = earlier(all).find((v) => v.at === at);
  if (then === undefined) return false;
  const now = standing(all);
  const has = (lines: readonly SelfLine[], line: SelfLine): boolean => lines.some((l) => l.text === line.text);
  await end(t, now.filter((l) => !has(then.lines, l)).map((l) => l.id), true);
  await t.query(
    `insert into agent_self_lines (agent_id, text, basis, pos, persona_version, note_id, note_version, message_ids)
       select agent_id, text, basis, pos, $2, note_id, note_version, message_ids from agent_self_lines where id = any($1::uuid[])`,
    [then.lines.filter((l) => !has(now, l)).map((l) => l.id), agent.personaVersion],
  );
  return true;
}

/** An Agent the sweep sends to write (`write`), or to ask again about its sentences beside a persona that was changed (`recheck`). */
export interface Due {
  agentId: string;
  write: boolean;
  recheck: boolean;
}

/**
 * The Agents that are due (or `only`, asked again as its job starts). To write: not tried for `EVERY_DAYS`, the owner wrote to it this
 * week, and it spoke with them on two of their days since. The days are the owner's own (accounts/zone.ts), so they are counted here
 * from the hours it spoke in.
 */
export async function dueSelf(q: Queryable, now: Date, only: string | null = null): Promise<Due[]> {
  const { rows } = await q.query<{ id: string; recheck: boolean; zone: string | null; hours: Date[] | null }>(
    `select x.id, x.recheck, x.zone, x.hours from (
       select a.principal_id as id, a.self_tried_at,
              exists (select 1 from agent_self_lines s where s.agent_id = a.principal_id and s.gone_at is null and s.basis <> 'owner' and s.persona_version <> a.persona_version) as recheck,
              (select acc.time_zone from accounts acc where acc.principal_id = p.owner_id) as zone,
              case when (a.self_tried_at is null or a.self_tried_at <= $1::timestamptz - ${EVERY_DAYS} * interval '1 day')
                     and exists (select 1 from messages m where m.sender_id = p.owner_id and m.conversation_id = o.conversation_id
                                    and m.kind in ('text', 'file') and m.created_at > $1::timestamptz - ${OWNER_WROTE_DAYS} * interval '1 day')
                   then array(select distinct date_trunc('hour', m.created_at) from messages m
                               where m.sender_id = a.principal_id and m.conversation_id = o.conversation_id and m.kind = 'text'
                                 and m.created_at > ${sinceSql("a.self_tried_at", "$1::timestamptz")}) end as hours
         from agents a join principals p on p.id = a.principal_id
         join agent_conversations o on o.agent_id = a.principal_id and o.owner_id = p.owner_id
        where a.memory and not a.paused and a.deleted_at is null and a.disabled_at is null and a.producer is distinct from 'external' and a.persona <> ''
          and ($2::uuid is null or a.principal_id = $2)
     ) x where x.recheck or cardinality(x.hours) >= ${TWO_DAYS} order by x.self_tried_at nulls first, x.id`,
    [now, only],
  );
  const days = (r: (typeof rows)[number]): number => new Set((r.hours ?? []).map((h) => siteDay(h, ianaZone(r.zone) ?? UNKNOWN_ZONE))).size;
  return rows
    .map((r) => ({ agentId: r.id, write: days(r) >= TWO_DAYS, recheck: r.recheck }))
    .filter((d) => d.write || d.recheck)
    .slice(0, AT_ONCE);
}

/** SQL: from when on what an Agent said is read: its last try (`tried`), and no further back than `WINDOW_DAYS`. */
export const sinceSql = (tried: string, now: string): string => `greatest(coalesce(${tried}, '-infinity'), ${now} - ${WINDOW_DAYS} * interval '1 day')`;

/**
 * Takes this week's try before anything is spent (`now`: the moment what it was given was read up to); null when another process took it.
 * What it returns is the claim: `giveBack` undoes it, when nothing was spent after all, and `writeSelf` writes only while it stands.
 */
export async function claimSelf(db: Db, agentId: string, now: Date): Promise<{ claim: string; before: string | null } | null> {
  const { rows } = await db.query<{ claim: string; before: string | null }>(
    `update agents a set self_tried_at = $2 from (select principal_id, self_tried_at from agents where principal_id = $1 for update) was
      where a.principal_id = was.principal_id and (was.self_tried_at is null or was.self_tried_at <= $2::timestamptz - ${EVERY_DAYS} * interval '1 day')
      returning ${exactTs("a.self_tried_at")} as claim, ${exactTs("was.self_tried_at")} as before`,
    [agentId, now],
  );
  return rows[0] ?? null;
}
export async function giveBack(db: Db, agentId: string, taken: { claim: string; before: string | null }): Promise<void> {
  await db.query(`update agents set self_tried_at = $3::timestamptz where principal_id = $1 and ${exactTs("self_tried_at")} = $2`, [agentId, taken.claim, taken.before]);
}

/** Memory was turned on without looking back, in that transaction (pipeline.ts `memorySwitched`): what was said while it was off is never read. */
export async function selfFromNow(t: Tx, agentId: string): Promise<void> {
  await t.query("update agents set self_tried_at = now() where principal_id = $1", [agentId]);
}

/** A change that passed every check. `replaces`: the sentence it takes the place of. */
export type SelfChange =
  | { op: "write"; text: string; basis: Exclude<Basis, "owner">; replaces: SelfLine | null; messageIds: string[]; note: { id: string; version: string } | null }
  | { op: "drop"; line: SelfLine };

/**
 * Writes what a try came to, the Agent's row locked: nothing unless its claim, its persona and every sentence are as they were when it was
 * given them. A sentence what it rests on is gone from meanwhile is not left there, and the one it was to replace stays. How many were made.
 */
export async function writeSelf(t: Tx, agent: AgentRow, as: { claim: string; personaVersion: number; now: readonly SelfLine[] }, changes: readonly SelfChange[]): Promise<number | null> {
  const { rows } = await t.query<{ claim: string | null }>(`select ${exactTs("self_tried_at")} as claim from agents where principal_id = $1`, [agent.id]);
  const now = standing(await readLines(t, agent.id));
  const ids = (lines: readonly SelfLine[]): string => lines.map((l) => l.id).join();
  if (rows[0]?.claim !== as.claim || agent.personaVersion !== as.personaVersion || ids(now) !== ids(as.now)) return null;
  let made = 0;
  let next = Math.max(0, ...now.map((l) => l.pos)) + 1;
  for (const change of changes) {
    if (change.op === "write") {
      if (change.note !== null && (await t.query("select 1 from agent_notes where id = $1 and agent_id = $2 for share", [change.note.id, agent.id])).rowCount === 0) continue;
      const written = await t.query<{ id: string }>(
        `insert into agent_self_lines (agent_id, text, basis, pos, persona_version, note_id, note_version, message_ids) values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
        [agent.id, change.text, change.basis, change.replaces?.pos ?? next++, agent.personaVersion, change.note?.id ?? null, change.note?.version ?? null, change.messageIds],
      );
      const { rowCount } = await t.query(`delete from agent_self_lines d using (select s.id ${FROM} where s.id = $1 and not ${holdsSql}) x where d.id = x.id`, [written.rows[0]!.id]);
      if ((rowCount ?? 0) > 0) continue;
    }
    const gone = change.op === "drop" ? change.line : change.replaces;
    if (gone !== null) await end(t, [gone.id], false);
    made++;
  }
  return made;
}

/** What was asked again beside the persona of version `personaVersion`, the Agent's row locked: the sentences `kept` stand with it, `ended` go. */
export async function settleSelf(t: Tx, personaVersion: number, kept: readonly string[], ended: readonly string[]): Promise<void> {
  await t.query("update agent_self_lines set persona_version = $2 where id = any($1::uuid[])", [kept, personaVersion]);
  await end(t, ended, false);
}

/** Everything the Agent ever wrote about itself: it is deleted (agents/routes.ts, accounts/erase.ts), in that transaction. */
export async function forgetSelf(t: Tx, agentId: string): Promise<void> {
  await t.query("delete from agent_self_lines where agent_id = $1", [agentId]);
}

/**
 * Part of the periodic clean-up (sweep.ts): the sentences whose line, room or note is gone, which nobody is shown any more. One the owner
 * took out stays while its lines do, though its note was rewritten: it is what keeps the same sentence from being written again.
 */
export async function clearSelf(q: Queryable): Promise<void> {
  await q.query(`delete from agent_self_lines d using (select s.id ${FROM} where not ${holdsSql} and not (s.taken_out and ${linesHoldSql})) x where d.id = x.id`);
}
