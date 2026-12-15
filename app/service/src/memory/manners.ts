import { siteDay } from "../accounts/store.ts";
import type { Queryable, Tx } from "../db.ts";
import type { Answer, Question } from "../judge/client.ts";
import { cleanText } from "./clean.ts";
import {
  complaintQuestions,
  complaintState,
  formQuestions,
  formState,
  least,
  oppositeQuestions,
  personaState,
  reaches,
  type Direction,
} from "./manner-questions.ts";
import { sameKey, type Op } from "./ops.ts";
import { askAllOutcome, type SortDeps } from "./sort.ts";
import { cutToWeight } from "./weight.ts";

/**
 * 怎么跟你说话 (docs/design/2026-12-08-knows-you-better.md, slice 1): what an Agent has picked up of how its owner likes to be spoken to,
 * from the owner's own complaints in their OWN conversation with it. The review names the line and says the wish in one short sentence
 * (`{"op":"manner"}`, memory/ops.ts); the decision model says whether that line is such a complaint (manner-questions.ts); everything else
 * is counted here, from the messages' own times.
 *
 * The whole rule (`recordManners`): a wish complained about on two different days is one the Agent speaks by (`active_since`); until then
 * it is only noticed. One that is in force is taken back when the owner complains of the opposite twice since. One that turns round what
 * the owner wrote in the persona never starts by itself, nor does any while the owner has 先问我再记 on: it stays noticed, and the owner's
 * own 对，就这样 starts it. The persona is never written, read into a wish, or outranked by one (prompt.ts `notesPassage` says so).
 *
 * This file is the only code that names the two tables (migration 148; tests/manners-places.test.ts holds it to that), and `mannersSql` is
 * the only text of it that reaches a model: a column of the one statement that reads an Agent's own room for its owner's OWN conversation
 * (memory/passage.ts `ownRoomNotes`). Nothing that reads notes for a group, a visitor, an errand, a friend or a picture can meet one.
 */

/** How many of the owner's lines it takes to undo one in force, and on how many of their days they must fall to start one. */
const TWICE = 2;
/** These three say all they mean in their kind: another complaint of the kind is the same wish, however the review words it. */
const ONE_MEANING: ReadonlySet<Direction> = new Set<Direction>(["shorter", "detailed", "plainer"]);
/** The only two kinds that are each other's opposite whatever their words; of the others the review says which one it is against. */
const CONTRARY: Partial<Record<Direction, Direction>> = { shorter: "detailed", detailed: "shorter" };
/**
 * The share of a day's judgements these questions may reach (the owner's, and memory's of the site's), as every question that may go
 * unasked: what a note's place in the vault or a request to forget needs is never used up by a nicety.
 */
const OPTIONAL_PART = 0.5;

export interface MannerLine {
  at: Date;
  text: string;
  score: number | null;
}
export interface Manner {
  id: string;
  direction: Direction;
  text: string;
  againstId: string | null;
  activeSince: Date | null;
  createdAt: Date;
  /** The owner's lines it rests on, oldest first. */
  lines: MannerLine[];
}

/** Everything one Agent has noticed, oldest first: for the review, for the count and for its owner's page — never for a reply. */
export async function readManners(q: Queryable, agentId: string): Promise<Manner[]> {
  const { rows } = await q.query<{ id: string; direction: Direction; text: string; against_id: string | null; active_since: Date | null; created_at: Date; lines: Array<{ at: string; text: string | null; score: number | null }> }>(
    `select a.id, a.direction, a.text, a.against_id, a.active_since, a.created_at,
            coalesce((select jsonb_agg(jsonb_build_object('at', m.created_at, 'text', m.body ->> 'text', 'score', l.score) order by m.seq)
                        from agent_manner_lines l join messages m on m.id = l.message_id where l.manner_id = a.id), '[]'::jsonb) as lines
       from agent_manners a where a.agent_id = $1 order by a.created_at, a.id`,
    [agentId],
  );
  return rows.map((r) => ({
    id: r.id,
    direction: r.direction,
    text: r.text,
    againstId: r.against_id,
    activeSince: r.active_since,
    createdAt: r.created_at,
    lines: r.lines.map((l) => ({ at: new Date(l.at), text: l.text ?? "", score: l.score })),
  }));
}

/**
 * THE one way anything of these tables reaches a model: SQL, a column — the texts in force of the Agent `agent` (a parameter), oldest
 * first. Only memory/passage.ts puts it in a statement, for the owner's own conversation alone.
 */
export const mannersSql = (agent: string): string =>
  `(select coalesce(jsonb_agg(a.text order by a.active_since, a.id), '[]'::jsonb) from agent_manners a where a.agent_id = ${agent} and a.active_since is not null)`;

/** What a review may name one by: its place in the list it was shown (`h1`…). */
export type MannerRefs = ReadonlyMap<string, Manner>;
/** An owner's line a review may call a complaint (`o1`…), with the reply it answers. */
export interface Answered {
  seq: number;
  text: string;
  reply: string;
}

/** A complaint the review named, once it was judged. `form`, `opposite`: null when not asked or not answered. */
export interface Complaint {
  seq: number;
  /** The one it is about, when the Agent had noticed it already; else null, and the next three say it. */
  mannerId: string | null;
  direction: Direction;
  text: string;
  againstId: string | null;
  score: number | null;
  form: boolean | null;
  opposite: boolean | null;
}

/**
 * Whether it is anything to go by: in force, or noticed on a line that counts (with no threshold yet, on any). What was noticed before
 * there was a threshold and falls short of it is neither shown to its owner nor to a review; a line that does count brings it back.
 */
export const isNoticed = (m: Manner, at: number | null): boolean => m.activeSince !== null || at === null || m.lines.some((l) => reaches(l.score, at));

/** The one among `all` that a complaint of this kind and these words is about, when there is one. */
const sameAs = (all: readonly Manner[], direction: Direction, text: string): Manner | undefined =>
  all.find((m) => m.direction === direction && (ONE_MEANING.has(direction) || sameKey(m.text) === sameKey(text)));

const contrary = (a: Manner, b: Manner): boolean => a.againstId === b.id || b.againstId === a.id || CONTRARY[a.direction] === b.direction;

/**
 * Asks about each `manner` op of an answer, outside any transaction and after every check a note needs. One request says whether the line
 * is such a complaint; only when it is, and the wish is not in force yet, one asks whether it is only about wording and one whether it
 * turns the persona round — and with a threshold not set those two are not asked at all, for nothing could follow from an answer.
 */
export async function judgeComplaints(
  deps: SortDeps,
  persona: string,
  ops: ReadonlyArray<Extract<Op, { op: "manner" }>>,
  shown: { lines: ReadonlyMap<string, Answered>; refs: MannerRefs },
  closing: AbortSignal,
): Promise<Complaint[]> {
  const at = deps.config.memory.learn.mannerAt;
  const ask = async (state: object, questions: readonly Question[]): Promise<number | null> => {
    const { answers } = await askAllOutcome(deps, JSON.stringify(state), questions, "manner", { closing, ceiling: OPTIONAL_PART, chargeUnsent: false, json: true });
    const p = (a: Answer | undefined): number | undefined => (a?.type === "noul" ? a.p : undefined);
    return answers === null ? null : least(questions, (key) => p(answers.get(key)));
  };
  const all = [...shown.refs.values()];
  const out: Complaint[] = [];
  for (const op of ops) {
    if (closing.aborted) break;
    const line = shown.lines.get(op.line);
    const known = "ref" in op ? shown.refs.get(op.ref) : sameAs(all, op.direction, op.text);
    if (line === undefined || ("ref" in op && known === undefined)) continue;
    const { direction, text } = known ?? (op as { direction: Direction; text: string });
    const score = await ask(complaintState(line.reply, line.text), complaintQuestions([direction]));
    const complaint: Complaint = {
      seq: line.seq,
      mannerId: known?.id ?? null,
      direction,
      text,
      againstId: "against" in op && op.against !== undefined ? (shown.refs.get(op.against)?.id ?? null) : null,
      score,
      form: null,
      opposite: null,
    };
    if (reaches(score, at.complaint) && (known?.activeSince ?? null) === null) {
      if (at.form !== null) {
        const form = await ask(formState(text), formQuestions());
        complaint.form = form === null ? null : form >= at.form;
      }
      // (A persona that says nothing cannot be turned round.)
      if (persona.trim() === "") complaint.opposite = false;
      else if (at.persona !== null && complaint.form === true) {
        const opposite = await ask(personaState(persona, text), oppositeQuestions());
        complaint.opposite = opposite === null ? null : opposite >= at.persona;
      }
    }
    out.push(complaint);
  }
  return out;
}

/** What came of a review's complaints, as the counters name it (README "Memory counters"): counts only. */
export type Tally = Record<"line" | "stood" | "unjudged" | "noticed" | "not_form" | "against_persona" | "learned" | "again" | "taken_back", number>;

/** Holds everything the Agent has noticed until the transaction ends, in one order for whoever writes (a review; its owner's page). */
const lockManners = (t: Tx, agentId: string) => t.query("select id from agent_manners where agent_id = $1 order by id for update", [agentId]);
const drop = (t: Tx, id: string) => t.query("delete from agent_manners where id = $1", [id]);

/**
 * Writes the judged complaints of a review of the owner's own conversation, in its transaction (the Agent's row locked), by the rule above.
 * `zone`: whose days are counted — the owner's own (accounts/zone.ts): two complaints of one evening are one day wherever the site is.
 * `alone`: whether one may start by itself (not while the owner wants to be asked first). Each complaint is counted before the next is
 * looked at, so two of one answer are told apart exactly as two of two answers.
 */
export async function recordManners(
  t: Tx,
  agent: { id: string; ownerId: string; conversationId: string },
  complaints: readonly Complaint[],
  how: { at: number | null; zone: string; alone: boolean },
): Promise<Tally> {
  const tally: Tally = { line: 0, stood: 0, unjudged: 0, noticed: 0, not_form: 0, against_persona: 0, learned: 0, again: 0, taken_back: 0 };
  await lockManners(t, agent.id);
  for (const c of complaints) {
    const before = await readManners(t, agent.id);
    const known = c.mannerId === null ? sameAs(before, c.direction, c.text) : before.find((m) => m.id === c.mannerId);
    // The owner said 不是, or took it back, while the review was out.
    if (c.mannerId !== null && known === undefined) continue;
    tally.line++;
    if (c.score === null) tally.unjudged++;
    const stands = reaches(c.score, how.at);
    if (stands) tally.stood++;
    // Once there is a threshold only what reaches it is kept. Until then the line is kept with its score, and counts when there is one.
    else if (how.at !== null) continue;
    if (c.form === false && (known?.activeSince ?? null) === null) {
      // Not a way of speaking at all: nothing of it is kept to be shown or counted.
      if (known) await drop(t, known.id);
      tally.not_form++;
      continue;
    }
    const id =
      known?.id ??
      (
        await t.query<{ id: string }>("insert into agent_manners (agent_id, direction, text, against_id) values ($1, $2, $3, $4) returning id", [
          agent.id,
          c.direction,
          c.text,
          before.some((m) => m.id === c.againstId) ? c.againstId : null,
        ])
      ).rows[0]!.id;
    if (known === undefined) tally.noticed++;
    const written = await t.query(
      `insert into agent_manner_lines (manner_id, message_id, score)
         select $1, m.id, $2 from messages m where m.conversation_id = $3 and m.seq = $4 and m.sender_id = $5
       on conflict do nothing`,
      [id, c.score, agent.conversationId, c.seq, agent.ownerId],
    );
    if (!stands || (written.rowCount ?? 0) === 0) continue;

    const all = await readManners(t, agent.id);
    const mine = all.find((m) => m.id === id)!;
    const standing = mine.lines.filter((l) => reaches(l.score, how.at));
    const opposed = all.filter((m) => m.id !== id && m.activeSince !== null && contrary(mine, m));
    const over = opposed.filter((m) => standing.filter((l) => l.at > m.activeSince!).length >= TWICE);
    for (const m of over) await drop(t, m.id);
    tally.taken_back += over.length;
    if (mine.activeSince !== null) {
      tally.again++;
      continue;
    }
    // Never two opposites in force at once: while the older one stands, this one waits for its second complaint.
    if (over.length < opposed.length || new Set(standing.map((l) => siteDay(l.at, how.zone))).size < TWICE) continue;
    if (c.opposite === true) tally.against_persona++;
    if (!how.alone || c.form !== true || c.opposite !== false) continue;
    await t.query("update agent_manners set active_since = now() where id = $1", [id]);
    tally.learned++;
  }
  return tally;
}

/** One as its owner is shown it: the wish, since when (in force) or when it was first noticed, and their own latest words it rests on. */
export interface MannerView {
  id: string;
  text: string;
  at: Date;
  said: string[];
}

/** How much of a line of theirs the owner is shown again, in weight: enough to know it by. */
const SAID_WEIGHT = 40;

/** What an Agent's owner is shown: what it speaks by, and what it is still noticing (one with no line that counts yet is not shown). */
export async function mannersShown(q: Queryable, agentId: string, at: number | null): Promise<{ active: MannerView[]; watching: MannerView[] }> {
  const said = (m: Manner): string[] =>
    m.lines
      .filter((l) => at === null || reaches(l.score, at))
      .slice(-TWICE)
      .map((l) => cleanText(l.text))
      .filter((text) => text !== "")
      .map((text) => (cutToWeight(text, SAID_WEIGHT) === text ? text : `${cutToWeight(text, SAID_WEIGHT)}…`));
  const view = (m: Manner): MannerView => ({ id: m.id, text: m.text, at: m.activeSince ?? m.createdAt, said: said(m) });
  const all = await readManners(q, agentId);
  return {
    active: all.filter((m) => m.activeSince !== null).map(view),
    watching: all.filter((m) => m.activeSince === null && isNoticed(m, at)).map(view),
  };
}

/** The owner's 对，就这样: it is so from now on, and what is its opposite is so no longer. Whether there was such a one still waiting. */
export async function startManner(t: Tx, agentId: string, id: string): Promise<boolean> {
  await lockManners(t, agentId);
  const all = await readManners(t, agentId);
  const mine = all.find((m) => m.id === id);
  if (mine === undefined) return false;
  for (const m of all) if (m.id !== id && m.activeSince !== null && contrary(mine, m)) await drop(t, m.id);
  await t.query("update agent_manners set active_since = coalesce(active_since, now()) where id = $1", [id]);
  return true;
}

/** The owner's 不是 (still noticing), or 撤销 (in force): it is gone with what it rested on. What it was, or null when there was none. */
export async function forgetManner(t: Tx, agentId: string, id: string): Promise<"watching" | "active" | null> {
  await lockManners(t, agentId);
  const { rows } = await t.query<{ active: boolean }>("delete from agent_manners where id = $1 and agent_id = $2 returning active_since is not null as active", [id, agentId]);
  return rows[0] === undefined ? null : rows[0].active ? "active" : "watching";
}

/** Memory switched off: what was only being noticed goes; what is in force stays unused, as the notes do. */
export const dropNoticed = (t: Tx, agentId: string) => t.query("delete from agent_manners where agent_id = $1 and active_since is null", [agentId]);
