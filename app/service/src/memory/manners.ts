import { siteDay } from "../accounts/store.ts";
import type { AgentRow } from "../agents/store.ts";
import { VISIBLE_JOIN } from "../conversations/store.ts";
import type { Queryable, Tx } from "../db.ts";
import type { Answer, Question } from "../judge/client.ts";
import { cleanText } from "./clean.ts";
import {
  complaintQuestions,
  complaintState,
  CONTRARY,
  formQuestions,
  formState,
  least,
  oppositeQuestions,
  personaState,
  reaches,
  type Direction,
  LASTING_AT,
  lastingQuestions,
  standingQuestions,
  wishQuestions,
  wishState,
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
 * The whole rule (`recordManners`): only what the decision model passed is kept — the line as the owner's own complaint of that kind, the
 * wish as what that line asks for (the review writes it in its own words, and every later line is held against them too), and as only about wording (and not one that would make the Agent agree more, warn less or correct less); with a threshold not measured
 * nothing is kept, only counted. A wish complained about on two different days is one the Agent speaks by (`active_since`), and so at once is
 * one whose line says it is for good (「以后短一点」: the Agent has just said it will); until then it is only noticed. Of one kind at most one is in force: another of that kind, or the opposite one, complained of twice since takes its
 * place. One that turns the persona round never starts by itself, nor does any while the owner has 先问我再记 on: it stays noticed, and the
 * owner's own 对，就这样 starts it. The persona is never written, read into a wish, or outranked by one (prompt.ts `notesPassage` says so).
 *
 * This file is the only code that names the two tables (migration 151; tests/manners-places.test.ts holds it to that), and `mannersSql` is
 * the only text of it that reaches a model: a column of the one statement that reads an Agent's own room for its owner's OWN conversation
 * (memory/passage.ts `ownRoomNotes`). Nothing that reads notes for a group, a visitor, an errand, a friend or a picture can meet one.
 */

/** How many of the owner's lines it takes to undo one in force, and on how many of their days they must fall to start one. */
const TWICE = 2;
/** These three say all they mean in their kind: another complaint of the kind is the same wish, however the review words it. */
const ONE_MEANING: ReadonlySet<Direction> = new Set<Direction>(["shorter", "detailed", "plainer"]);
/**
 * The share of a day's judgements these questions may reach (the owner's, and memory's of the site's), as every question that may go
 * unasked: what a note's place in the vault or a request to forget needs is never used up by a nicety.
 */
const OPTIONAL_PART = 0.5;

export interface MannerLine {
  messageId: string;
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
  /** How sure the decision model was that it is only about wording, when it was kept. */
  form: number;
  /** The owner's lines it rests on, oldest first. */
  lines: MannerLine[];
}

/** The thresholds of the day (`MEMORY.learn.mannerAt`): what a wish is checked against every time it is used. */
export interface MannerAt {
  complaint: number | null;
  /** Checked when a line is judged, and not stored with it: raised later, it undoes nothing. Null, it holds everything back like the others. */
  wish: number | null;
  form: number | null;
  persona: number | null;
}

/** Everything one Agent has noticed, oldest first: for the review, for the count and for its owner's page — never for a reply. */
export async function readManners(q: Queryable, agentId: string): Promise<Manner[]> {
  const { rows } = await q.query<{ id: string; direction: Direction; text: string; against_id: string | null; active_since: Date | null; form: number; lines: Array<{ messageId: string; at: string; text: string | null; score: number | null }> }>(
    `select a.id, a.direction, a.text, a.against_id, a.active_since, a.form,
            coalesce((select jsonb_agg(jsonb_build_object('messageId', m.id::text, 'at', m.created_at, 'text', m.body ->> 'text', 'score', l.score) order by m.seq)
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
    form: r.form,
    lines: r.lines.map((l) => ({ messageId: l.messageId, at: new Date(l.at), text: l.text ?? "", score: l.score })),
  }));
}

/**
 * THE one way anything of these tables reaches a model: SQL, a column — the texts in force of the Agent `agent` (a parameter), oldest
 * first, that count by `at` as `counts` says (the same test, in SQL: every line and the wording reach today's thresholds; with one not
 * measured, none). Only memory/passage.ts puts it in a statement, for the owner's own conversation alone. The thresholds are numbers the
 * configuration checked (0 to 1), compared as the column's own type so that a score equal to one passes here exactly as in `reaches`.
 */
export const mannersSql = (agent: string, at: MannerAt): string =>
  at.complaint === null || at.wish === null || at.form === null
    ? `'[]'::jsonb`
    : `(select coalesce(jsonb_agg(a.text order by a.active_since, a.id), '[]'::jsonb) from agent_manners a
         where a.agent_id = ${agent} and a.active_since is not null and a.form >= ${Number(at.form)}::real
           and exists (select 1 from agent_manner_lines l where l.manner_id = a.id)
           and not exists (select 1 from agent_manner_lines l where l.manner_id = a.id and not coalesce(l.score >= ${Number(at.complaint)}::real, false)))`;

/** What a review may name one by: its place in the list it was shown (`h1`…). */
export type MannerRefs = ReadonlyMap<string, Manner>;
/** An owner's line a review may call a complaint (`o1`…), with the reply it answers. */
export interface Answered {
  seq: number;
  text: string;
  reply: string;
}

/**
 * A complaint the review named, once it was judged. `form` (a new wish only: one that counts was found so when it was kept, and is again
 * every time it is used): how sure the decision model was that it is only about wording; null, asked and not answered; absent, not asked.
 * `opposite`: null when not asked or not answered.
 */
export interface Complaint {
  seq: number;
  /** The one it is about, when the Agent had noticed it already; else null, and the next three say it. */
  mannerId: string | null;
  direction: Direction;
  text: string;
  againstId: string | null;
  score: number | null;
  /** How sure the decision model was that the wish is what this line asks for; null, asked and not answered; absent, not asked. */
  wish?: number | null;
  form?: number | null;
  opposite: boolean | null;
  /** The line says it is for good (manner-questions.ts `lastingQuestions`): one such line is enough. */
  lasting?: boolean;
}

/**
 * Whether it counts — for a reply, the review, the owner's page, a complaint's words and a start, in force or not: every line it rests on
 * and its wording still reach the thresholds of now (with one not measured, nothing does). One kept under a lower bar, however surely it
 * was complained of since, is used by nobody and lends a complaint nothing: that complaint begins again, and passes today's bar or not.
 */
export const counts = (m: Manner, at: MannerAt): boolean => at.wish !== null && m.lines.length > 0 && m.lines.every((l) => reaches(l.score, at.complaint)) && reaches(m.form, at.form);

/** The one among `all` that a complaint of this kind and these words is about, when there is one. */
const sameAs = (all: readonly Manner[], direction: Direction, text: string): Manner | undefined =>
  all.find((m) => m.direction === direction && (ONE_MEANING.has(direction) || sameKey(m.text) === sameKey(text)));

/** Two wishes that cannot both be in force: of one kind, whatever their words; the opposite kind; or the one the review said it is against. */
const contrary = (a: Manner, b: Manner): boolean => a.direction === b.direction || CONTRARY[a.direction] === b.direction || a.againstId === b.id || b.againstId === a.id;

/**
 * Asks about each `manner` op of an answer, outside any transaction and after every check a note needs. One request says whether the line
 * is such a complaint; when it is, a second whether the wish is what the line asks for — a request of its own, for the first was measured
 * with no wish beside the line, and the second with one; when it is not, a second whether the line says outright how to speak to them, and
 * this. Only when both say so, and the wish is not in force yet: of a new wish, whether it is only about wording (once — a wish
 * kept passed it), and of one that is (or was found so before), whether it turns the persona round. With a threshold not set a question is
 * not asked at all, for nothing could follow from an answer.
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
    const { answers } = await askAllOutcome(deps, JSON.stringify(state), questions, "manner", { closing, ceiling: OPTIONAL_PART, json: true });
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
    // (With no threshold to measure it by, nothing could follow from an answer: it is not asked.)
    let score = at.complaint === null ? null : await ask(complaintState(line.reply, line.text), complaintQuestions([direction]));
    // (Of a wish noticed before, its own words: they are what this line would confirm, whatever the review would have written for it.)
    let wish: number | null | undefined;
    if (at.wish !== null && score !== null) {
      if (reaches(score, at.complaint)) wish = await ask(wishState(line.reply, line.text, text), wishQuestions());
      else {
        // No complaint of that reply, then: do they say outright how to speak to them (「以后别用表情」, after a reply without one)?
        // It has to reach both bars, for it stands in for both; no answer is no answer about the line, not a no.
        const told = await ask(wishState(line.reply, line.text, text), standingQuestions());
        if (told === null) score = null;
        else if (reaches(told, at.complaint) && reaches(told, at.wish)) score = wish = told;
      }
    }
    const complaint: Complaint = {
      seq: line.seq,
      mannerId: known?.id ?? null,
      direction,
      text,
      againstId: "against" in op && op.against !== undefined ? (shown.refs.get(op.against)?.id ?? null) : null,
      score,
      ...(wish === undefined ? {} : { wish }),
      opposite: null,
    };
    if (reaches(complaint.wish ?? null, at.wish) && (known?.activeSince ?? null) === null) {
      if (known === undefined && at.form !== null) complaint.form = await ask(formState(text), formQuestions());
      if (known !== undefined || reaches(complaint.form ?? null, at.form)) {
        complaint.lasting = reaches(await ask(complaintState(line.reply, line.text), lastingQuestions()), LASTING_AT);
        // (A persona that says nothing cannot be turned round.)
        if (persona.trim() === "") complaint.opposite = false;
        else if (at.persona !== null) {
          const opposite = await ask(personaState(persona, text), oppositeQuestions());
          complaint.opposite = opposite === null ? null : opposite >= at.persona;
        }
      }
    }
    out.push(complaint);
  }
  return out;
}

/** What came of a review's complaints, as the counters name it (README "Memory counters"): counts only. */
export type Tally = Record<"line" | "stood" | "unjudged" | "not_wish" | "noticed" | "not_form" | "against_persona" | "learned" | "again" | "taken_back", number>;

/** Holds everything the Agent has noticed until the transaction ends, in one order for whoever writes (a review; its owner's page). */
const lockManners = (t: Tx, agentId: string) => t.query("select id from agent_manners where agent_id = $1 order by id for update", [agentId]);
const drop = (t: Tx, id: string) => t.query("delete from agent_manners where id = $1", [id]);

/**
 * Writes the judged complaints of a review of the owner's own conversation, in its transaction (the Agent's row locked), by the rule above.
 * `zone`: whose days are counted — the owner's own (accounts/zone.ts): two complaints of one evening are one day wherever the site is.
 * `at`: the thresholds of the day. `alone`: whether one may start by itself (not while the owner wants to be asked first). Each complaint is counted before the next is
 * looked at, so two of one answer are told apart exactly as two of two answers.
 */
export async function recordManners(
  t: Tx,
  agent: { id: string; ownerId: string; conversationId: string },
  complaints: readonly Complaint[],
  how: { at: MannerAt; zone: string; alone: boolean },
): Promise<Tally> {
  const tally: Tally = { line: 0, stood: 0, unjudged: 0, not_wish: 0, noticed: 0, not_form: 0, against_persona: 0, learned: 0, again: 0, taken_back: 0 };
  await lockManners(t, agent.id);
  for (const c of complaints) {
    const before = await readManners(t, agent.id);
    let known = c.mannerId === null ? sameAs(before, c.direction, c.text) : before.find((m) => m.id === c.mannerId);
    // The owner said 不是, or took it back, while the review was out.
    if (c.mannerId !== null && known === undefined) continue;
    tally.line++;
    if (c.score === null && how.at.complaint !== null) tally.unjudged++;
    // Only what reaches the threshold is kept; what falls short — and anything while there is none — is counted, and gone.
    if (!reaches(c.score, how.at.complaint)) continue;
    tally.stood++;
    // The line is a complaint, and not for this: a wish nobody made is kept by nobody, and lends nothing to one that was noticed.
    if (!reaches(c.wish ?? null, how.at.wish)) {
      if (typeof c.wish === "number") tally.not_wish++;
      else if (c.wish === null) tally.unjudged++;
      continue;
    }
    // One that no longer counts lends this complaint nothing, not even its words: it begins again, on today's bar.
    if (known !== undefined && !counts(known, how.at)) {
      await drop(t, known.id);
      known = undefined;
    }
    // A new wish is kept only once it was found to be about wording alone: not a way of speaking, or no answer, and nothing of it is kept.
    if (known === undefined && !reaches(c.form ?? null, how.at.form)) {
      if (typeof c.form === "number") tally.not_form++;
      else if (c.form === null) tally.unjudged++;
      continue;
    }
    const id =
      known?.id ??
      (
        await t.query<{ id: string }>("insert into agent_manners (agent_id, direction, text, against_id, form) values ($1, $2, $3, $4, $5) returning id", [
          agent.id,
          c.direction,
          c.text,
          before.some((m) => m.id === c.againstId) ? c.againstId : null,
          c.form,
        ])
      ).rows[0]!.id;
    if (known === undefined) tally.noticed++;
    const written = await t.query(
      `insert into agent_manner_lines (manner_id, message_id, score)
         select $1, m.id, $2 from messages m where m.conversation_id = $3 and m.seq = $4 and m.sender_id = $5
       on conflict do nothing`,
      [id, c.score, agent.conversationId, c.seq, agent.ownerId],
    );
    if ((written.rowCount ?? 0) === 0) continue;

    const all = await readManners(t, agent.id);
    const mine = all.find((m) => m.id === id)!;
    // (Every line of one that counts reaches today's bar.) One in force that no longer counts is in nobody's way, and goes when this starts.
    const standing = mine.lines;
    const rivals = all.filter((m) => m.id !== id && m.activeSince !== null && contrary(mine, m));
    const opposed = rivals.filter((m) => counts(m, how.at));
    const over = opposed.filter((m) => c.lasting === true || standing.filter((l) => l.at > m.activeSince!).length >= TWICE);
    for (const m of over) await drop(t, m.id);
    tally.taken_back += over.length;
    if (mine.activeSince !== null) {
      tally.again++;
      continue;
    }
    // Never two opposites in force at once: while the older one stands, this one waits for its second complaint since.
    if (over.length < opposed.length || (c.lasting !== true && new Set(standing.map((l) => siteDay(l.at, how.zone))).size < TWICE)) continue;
    if (c.opposite === true) tally.against_persona++;
    if (!how.alone || c.opposite !== false) continue;
    for (const m of rivals) if (!counts(m, how.at)) await drop(t, m.id);
    await t.query("update agent_manners set active_since = now() where id = $1", [id]);
    tally.learned++;
  }
  return tally;
}

/** One as its owner is shown it: the wish and their own latest words it rests on (no date: it is shown for as long as it holds). */
export interface MannerView {
  id: string;
  text: string;
  said: string[];
}

/** How much of a line of theirs the owner is shown again, in weight: enough to know it by. */
const SAID_WEIGHT = 40;

/** What an Agent's owner is shown: what it speaks by, and what it is still noticing — only what counts today (`counts`). */
export async function mannersShown(q: Queryable, agent: Pick<AgentRow, "id" | "ownerId">, at: MannerAt): Promise<{ active: MannerView[]; watching: MannerView[] }> {
  const all = (await readManners(q, agent.id)).filter((m) => counts(m, at));
  // (A line they cleared from their chat is not shown again here. The wish stands, and the Agent goes on learning from all of them.)
  const lines = all.flatMap((m) => m.lines.map((l) => l.messageId));
  const seen = lines.length === 0 ? [] : (await q.query<{ id: string }>(`select m.id::text as id from messages m ${VISIBLE_JOIN} where m.id = any($2::bigint[])`, [agent.ownerId, lines])).rows;
  const shown = new Set(seen.map((m) => m.id));
  const said = (m: Manner): string[] =>
    m.lines
      .filter((l) => shown.has(l.messageId))
      .slice(-TWICE)
      .map((l) => cleanText(l.text))
      .filter((text) => text !== "")
      .map((text) => (cutToWeight(text, SAID_WEIGHT) === text ? text : `${cutToWeight(text, SAID_WEIGHT)}…`));
  const view = (m: Manner): MannerView => ({ id: m.id, text: m.text, said: said(m) });
  return {
    active: all.filter((m) => m.activeSince !== null).map(view),
    watching: all.filter((m) => m.activeSince === null).map(view),
  };
}

/**
 * The owner's 对，就这样: it is so from now on, and what is its opposite (another of its kind included) is so no longer. Whether there was
 * such a one. Every one there is passed the form questions before it was kept (`recordManners`): the owner's word settles the persona and
 * 先问我再记, never what the decision model did not find.
 */
export async function startManner(t: Tx, agentId: string, id: string, at: MannerAt): Promise<boolean> {
  await lockManners(t, agentId);
  const all = await readManners(t, agentId);
  const mine = all.find((m) => m.id === id);
  // (One that does not count today is not shown, and is not there to start: it needs a fresh pass.)
  if (mine === undefined || !counts(mine, at)) return false;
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

