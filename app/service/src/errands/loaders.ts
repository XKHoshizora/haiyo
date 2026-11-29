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

/** One message of the thread a report is shown, oldest first: who wrote it (`from`: a label of the system's) and its text, cleaned. */
export interface ReportTurn {
  from: "you" | "them" | "your_owner" | "their_owner";
  text: string;
  seq: number;
}

/** What `loadReport` read. */
export interface ReportLoad {
  /** The disclosed set at the run's own revision (`disclosedSet(q, id, {revision})`): the names, the listed notes. */
  disclosed: Disclosed;
  /** The thread, oldest first, newest kept to `maxWeight`. */
  thread: ReportTurn[];
}

/**
 * A report's input (plan B9; v2 §3.5): the disclosed set at `revision` (the run's own `errand_revision`) and the thread — the text
 * messages of S from the errand's opening on (`created_at` ≥ `opened_at`: an older thread of the same pair in the same S is not this
 * one's) up to `upTo` (what the run covers: the conversation's last seq when it was queued), written by X (`you`), Y (`them`), A
 * (`your_owner`) or B (`their_owner`; the same owner's messages are `your_owner`), each through `withoutLinksAndCalls` (no address to
 * copy, nobody to call), newest first until their weight reaches `maxWeight` (the one that crosses it keeps its newest part). System
 * lines, fixed messages and files are never read; nor is anything outside S.
 */
export async function loadReport(
  q: Queryable,
  o: { errandId: string; revision: number; conversationId: string; upTo: number; maxWeight: number },
): Promise<ReportLoad> {
  const disclosed = await disclosedSet(q, o.errandId, { revision: o.revision });
  const { rows } = await q.query<{ seq: string; who: ReportTurn["from"]; text: string | null }>(
    `select m.seq::text as seq, m.body ->> 'text' as text,
            case when m.sender_id = e.initiator_id then 'you' when m.sender_id = e.target_id then 'them'
                 when m.sender_id = e.owner_id then 'your_owner' else 'their_owner' end as who
       from errands e
       join messages m on m.conversation_id = e.conversation_id
      where e.id = $1 and m.conversation_id = $2 and m.seq <= $3 and m.kind = 'text'
        and (m.body -> 'fixed') is distinct from 'true'::jsonb
        and m.created_at >= e.opened_at
        and m.sender_id in (e.initiator_id, e.target_id, e.owner_id, e.target_owner_id)
      order by m.seq desc
      limit 500`,
    [o.errandId, o.conversationId, o.upTo],
  );
  const thread: ReportTurn[] = [];
  let used = 0;
  for (const m of rows) {
    const text = withoutLinksAndCalls(m.text ?? "").trim();
    if (text === "") continue;
    const left = o.maxWeight - used;
    const shown = weight(text) <= left ? text : lastToWeight(text, left).trim();
    if (shown !== "") {
      thread.push({ from: m.who, text: shown, seq: Number(m.seq) });
      used += weight(shown);
    }
    if (shown !== text) break;
  }
  return { disclosed, thread: thread.reverse() };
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
