import { stayOf } from "../agents/summary/store.ts";
import type { Queryable } from "../db.ts";
import { lastToWeight, weight } from "../metering/tokens.ts";
import { disclosedSet } from "./store.ts";
import { withoutLinksAndCalls, withoutQuoted } from "./text.ts";
import type { Disclosed } from "./types.ts";

/**
 * Errands (托办), lane B: what a run of an errand is given to read (docs/design/2026-11-28-errands-plan.md, B4a, B9; v2 §3.2, §3.5). SQL
 * only; no logging (the caller counts). Nothing here reads notes beyond the disclosed set, hearsay, a summary, a replay, a group, a file
 * or a report; only a report reads S (its own thread), and an opening nothing of S or of anything B wrote.
 */

/**
 * Keys of an Agent reply's body that make it NOT material-free for an opening: what its tools looked up or handed it (`toolCalls`,
 * `webSources`, `webCites`, `lookups`, `found`, and the citations and search words those leave: `cites`, `queries`), an errand's own
 * messages (`errand`, `report`), a reply written from material (`material`, B3), and an acknowledgement (`ack`). The plan's list is the
 * first seven and `errand`; the rest are kept out as well (the conservative reading: each is a trace of something looked up or relayed).
 */
export const NOT_MATERIAL_FREE = ["toolCalls", "webSources", "webCites", "lookups", "found", "errand", "material", "report", "cites", "queries", "ack"] as const;

/** One message of the history an opening is shown, oldest first: A's (`user`, its quoted spans dropped) or X's (`assistant`). */
export interface OpeningTurn {
  role: "user" | "assistant";
  text: string;
  seq: number;
}

/** What `loadOpening` read. */
export interface OpeningLoad {
  /** The disclosed set at the run's own revision (`disclosedSet(q, id, {revision})`): Y's name and handle, the listed notes. */
  disclosed: Disclosed;
  /** The full instruction (quotes included), its messages' texts joined by a line break: the one instruction. */
  instruction: string;
  /** The seq of the instruction's last message: where the history before it ends. */
  instructionSeq: number;
  /** A's other text messages and X's material-free replies, oldest first, to `openingWeight` (none on attempt 2). */
  history: OpeningTurn[];
  /** X's replies in the history's span that were shown (`read`) and left out (`skipped`: not material-free, or before `material_since`). */
  replies: { read: number; skipped: number };
}

/**
 * One message of the thread a report is shown, oldest first: who wrote it (`from`: a label of the system's) and its text, cleaned. A file
 * message's caption is something its writer said (fix round 3, ruling 3): `caption` marks it (the file itself is never read or shown).
 */
export interface ReportTurn {
  from: "you" | "them" | "your_owner" | "their_owner";
  text: string;
  seq: number;
  caption?: true;
}

/** What `loadReport` read. */
export interface ReportLoad {
  /** The disclosed set at the run's own revision (`disclosedSet(q, id, {revision})`): the names, the opening, the instructions, the notes. */
  disclosed: Disclosed;
  /** The thread's range this report covers, oldest first, newest kept to `maxWeight`. */
  thread: ReportTurn[];
  /** Where the previous report of this side ended (`reportEndSql`): this one covers what came after it; null for the side's first report. */
  since: number | null;
}

/**
 * Fix round 3, ruling 3: SQL, the seq a report row `p` covered up to — its endpoint. The frozen `errand_reports` has no column for it (the
 * fix round 3 report's need), so it is derived from what cannot move: the report run that wrote the row — of `p`'s errand, kind and side's
 * Agent, begun at or before the row was made, the latest (an Agent's report runs of one errand follow one another in S, one active run
 * there: the store's `reportWritten` rule read the other way) — and that run's `covers_seq`, which is what it read (`upTo`) and never changes
 * once it has begun. A row no run wrote (written straight into the database) is taken to cover the thread's messages made before it.
 * Needs `e` (the errand's row) in scope.
 */
const reportEndSql = (p: string): string => `coalesce(
    (select r.covers_seq from agent_runs r
      where r.errand_id = ${p}.errand_id and r.errand_step = 'report' and r.errand_report = ${p}.kind
        and r.agent_id = case when ${p}.side = 'initiator' then e.initiator_id else e.target_id end
        and r.started_at <= ${p}.created_at
      order by r.started_at desc, r.id desc limit 1),
    (select max(m.seq) from messages m where m.conversation_id = e.conversation_id and m.created_at <= ${p}.created_at), 0)`;

/**
 * A report's input (plan B9; v2 §3.5; fix round 3, rulings 3 and 5): the disclosed set at `revision` (the run's own `errand_revision`) and
 * the range of ITS OWN thread that this report covers. The thread is S's messages from the errand's opening on (`created_at` ≥ `opened_at`:
 * an older thread of the same pair in the same S is not this one's) and before the next thread on S opened (`opened_at` of a later errand
 * of S: a later thread's words are never this one's, however late this report runs). The range: after the endpoint of this side's previous
 * report (`reportEndSql`; none: from the opening) up to `upTo` (what the run covers: the conversation's last seq when it was queued). Read of
 * it: text messages and file messages' captions (`caption`), written by X (`you`), Y (`them`), A (`your_owner`) or B (`their_owner`; the
 * same owner's messages are `your_owner`), each through `withoutLinksAndCalls` (no address to copy, nobody to call), newest first until
 * their weight reaches `maxWeight` (the one that crosses it keeps its newest part). System lines, fixed messages and the files themselves
 * are never read; nor is anything outside S.
 */
export async function loadReport(
  q: Queryable,
  o: { errandId: string; revision: number; conversationId: string; side: "initiator" | "target"; upTo: number; maxWeight: number },
): Promise<ReportLoad> {
  // Fix round 4, item 2: the disclosed set read here is the ASKER's (A's listed notes, A's instructions). At M1 only X reports; Y's end
  // report (B9y, M2) is given the thread and Y's persona only (v2 §3.6), never this — a target side is refused before anything is read.
  if (o.side !== "initiator") throw new Error("loadReport: only the initiator's report reads the asker's disclosed set (a target report is B9y, M2)");
  const disclosed = await disclosedSet(q, o.errandId, { revision: o.revision });
  const prev = await q.query<{ since: string }>(
    `select ${reportEndSql("p")}::text as since
       from errands e join errand_reports p on p.errand_id = e.id and p.side = $2
      where e.id = $1
      order by p.n desc limit 1`,
    [o.errandId, o.side],
  );
  const since = prev.rows[0] ? Number(prev.rows[0].since) : null;
  const { rows } = await q.query<{ seq: string; who: ReportTurn["from"]; text: string | null; caption: boolean }>(
    `select m.seq::text as seq, m.body ->> 'text' as text, m.kind = 'file' as caption,
            case when m.sender_id = e.initiator_id then 'you' when m.sender_id = e.target_id then 'them'
                 when m.sender_id = e.owner_id then 'your_owner' else 'their_owner' end as who
       from errands e
       join messages m on m.conversation_id = e.conversation_id
      where e.id = $1 and m.conversation_id = $2 and m.seq <= $3 and m.seq > $4 and m.kind in ('text', 'file')
        and (m.body -> 'fixed') is distinct from 'true'::jsonb
        and m.created_at >= e.opened_at
        and m.created_at < coalesce((select min(n.opened_at) from errands n
                                      where n.conversation_id = e.conversation_id and n.id <> e.id and n.opened_at > e.opened_at), 'infinity')
        and m.sender_id in (e.initiator_id, e.target_id, e.owner_id, e.target_owner_id)
      order by m.seq desc
      limit 500`,
    [o.errandId, o.conversationId, o.upTo, since ?? 0],
  );
  const thread: ReportTurn[] = [];
  let used = 0;
  for (const m of rows) {
    const text = withoutLinksAndCalls(m.text ?? "").trim();
    if (text === "") continue;
    const left = o.maxWeight - used;
    const shown = weight(text) <= left ? text : lastToWeight(text, left).trim();
    if (shown !== "") {
      thread.push({ from: m.who, text: shown, seq: Number(m.seq), ...(m.caption ? { caption: true as const } : {}) });
      used += weight(shown);
    }
    if (shown !== text) break;
  }
  return { disclosed, thread: thread.reverse(), since };
}

/**
 * The opening's input (plan B4a; v2 §3.2): the disclosed set at `revision` (the run's own `errand_revision`); the full instruction (the
 * text of A's messages at the instructions' `call_seqs`, up to that revision); and, on attempt 1 only, the history: walking A's own
 * conversation back from just before the instruction's last message (never past the latest new topic), A's text messages that are not
 * the instruction, each through `withoutQuoted` (an earlier paste is not A's own words), and X's text replies that are material-free
 * (`NOT_MATERIAL_FREE`) and were sent after `material_since` — none at all when that mark is missing (PA2-N15) — newest first until
 * their weight reaches `maxWeight` (the one that crosses it keeps its newest part: `lastToWeight`). A's files, system lines, fixed
 * messages and every other sender are never read.
 */
export async function loadOpening(
  q: Queryable,
  o: { errandId: string; revision: number; attempt: 1 | 2; ownConversationId: string; ownerId: string; agentId: string; maxWeight: number },
): Promise<OpeningLoad> {
  const disclosed = await disclosedSet(q, o.errandId, { revision: o.revision });
  const seqs = await q.query<{ seq: string }>(
    `select distinct s::text as seq from errand_instructions i, unnest(i.call_seqs) as s
      where i.errand_id = $1 and i.revision <= $2 order by 1`,
    [o.errandId, o.revision],
  );
  const instructionSeqs = seqs.rows.map((r) => Number(r.seq));
  const instructionSeq = instructionSeqs.length === 0 ? 0 : Math.max(...instructionSeqs);
  const instruction = disclosed.instructions.filter((t) => t !== "").join("\n");
  const none = { disclosed, instruction, instructionSeq, history: [], replies: { read: 0, skipped: 0 } };
  if (o.attempt === 2 || instructionSeq === 0) return none;
  const topic = (await stayOf(q, o.agentId, o.ownConversationId))?.topic ?? 0;
  const history: OpeningTurn[] = [];
  let read = 0;
  let skipped = 0;
  let used = 0;
  let before = instructionSeq;
  // Read back a page at a time, newest first, until the weight is reached or the conversation's part is read.
  for (;;) {
    const page = await q.query<{ seq: string; sender_id: string; text: string | null; clean: boolean; after_mark: boolean }>(
      `select m.seq::text as seq, m.sender_id, m.body ->> 'text' as text,
              not (m.body ?| $6::text[]) as clean,
              coalesce(m.created_at > (select k.at from errand_marks k where k.key = 'material_since'), false) as after_mark
         from messages m
        where m.conversation_id = $1 and m.seq < $2 and m.seq > $3 and m.kind = 'text'
          and m.sender_id in ($4, $5) and (m.body -> 'fixed') is distinct from 'true'::jsonb
          and not (m.seq = any($7::bigint[]))
        order by m.seq desc
        limit 100`,
      [o.ownConversationId, before, topic, o.ownerId, o.agentId, NOT_MATERIAL_FREE, instructionSeqs],
    );
    for (const m of page.rows) {
      const seq = Number(m.seq);
      before = seq;
      const fromA = m.sender_id === o.ownerId;
      // `after_mark` is false when the mark is missing (PA2-N15), and compared in PostgreSQL at full precision (fix round 2, ruling 4).
      if (!fromA && !(m.clean && m.after_mark)) {
        skipped++;
        continue;
      }
      const text = (fromA ? withoutQuoted(m.text ?? "") : (m.text ?? "")).trim();
      if (text === "") continue;
      const left = o.maxWeight - used;
      const shown = weight(text) <= left ? text : lastToWeight(text, left).trim();
      if (shown !== "") {
        history.push({ role: fromA ? "user" : "assistant", text: shown, seq });
        used += weight(shown);
        if (!fromA) read++;
      }
      if (shown !== text) return { ...none, history: history.reverse(), replies: { read, skipped } };
    }
    if (page.rows.length < 100) break;
  }
  return { ...none, history: history.reverse(), replies: { read, skipped } };
}
