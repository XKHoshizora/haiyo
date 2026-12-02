import { stayOf } from "../agents/summary/store.ts";
import type { Queryable } from "../db.ts";
import { attachmentsSql } from "../messages/model.ts";
import { cutToWeight, lastToWeight, weight } from "../metering/tokens.ts";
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
 * A file message also carries `files`, how many files came with it (design 2026-12-01 §7.2) — with no caption too (`text` empty then):
 * that someone sent files is something to report; their names and contents never are.
 */
export interface ReportTurn {
  from: "you" | "them" | "your_owner" | "their_owner";
  text: string;
  seq: number;
  caption?: true;
  files?: number;
}

/** What `loadReport` read. */
export interface ReportLoad {
  /** The disclosed set at the run's own revision (`disclosedSet(q, id, {revision})`): the names, the opening, the instructions, the notes. */
  disclosed: Disclosed;
  /** The thread's range this report is given, oldest first, from the range's old end to `maxWeight`. */
  thread: ReportTurn[];
  /** Where the previous report of this side ended (`reportEndSql`): this one covers what came after it; null for the side's first report. */
  since: number | null;
  /**
   * Fix round 4, item 4: the highest seq such that every message of the range up to it was given (a message with nothing to read — a text
   * with nothing left once cleaned, a system line — is passed over, never withheld; a file with no caption is given, design 2026-12-01
   * §7.2). The report run records it as what its row covers.
   */
  endpoint: number;
}

/** The largest bigint: "no such seq" in a bound below. */
const NO_SEQ = "9223372036854775807";

/**
 * Fix round 4, item 3: SQL, the seq of errand `e`'s own opening message in S — X's message `client_txn` `errand:<id>:opening` (plan A7b's
 * post: written as the errand opens). None (not posted): no thread at all. Needs `e` (the errand's row) in scope.
 */
const OPENING_MESSAGE = `(select o.seq from messages o where o.conversation_id = e.conversation_id and o.sender_id = e.initiator_id
                                   and o.client_txn = 'errand:' || e.id::text || ':opening')`;
const OPENING_SEQ = `coalesce(${OPENING_MESSAGE}, ${NO_SEQ})`;

/**
 * Fix round 4, item 3: SQL, whether message `m` is of errand `e`'s thread — at or after its opening message, and before the next opening
 * message posted in S (of another errand of S, by its initiator), both by message sequence: a send whose transaction began before the next
 * opening but took S after it is numbered after that opening, and is the next thread's, whatever its `created_at` says. Needs `e`.
 */
const IN_THREAD = (m: string): string => `${m}.seq >= ${OPENING_SEQ}
        and ${m}.seq < coalesce((select min(o.seq) from errands n
                                   join messages o on o.conversation_id = n.conversation_id and o.sender_id = n.initiator_id
                                                  and o.client_txn = 'errand:' || n.id::text || ':opening'
                                  where n.conversation_id = e.conversation_id and n.id <> e.id and o.seq > ${OPENING_SEQ}), ${NO_SEQ})`;

/** SQL: what of message `m` a report may read — text and file messages (a file's caption), never fixed ones, of the errand's four principals. */
const READABLE = (m: string): string => `${m}.kind in ('text', 'file') and (${m}.body -> 'fixed') is distinct from 'true'::jsonb
        and ${m}.sender_id in (e.initiator_id, e.target_id, e.owner_id, e.target_owner_id)`;

/**
 * Fix round 3, ruling 3; fix round 4, item 4: SQL, the seq a report row `p` covered up to — its endpoint. The frozen `errand_reports` has no
 * column for it (the fix round 3 report's need 1), so it is read from the report run that wrote the row — of `p`'s errand, kind and side's
 * Agent, begun at or before the row was made, the latest (an Agent's report runs of one errand follow one another in S, one active run
 * there: the store's `reportWritten` rule read the other way) — which recorded, as its `errand_thread_seq` (a report holds no turn, so
 * the column is free for it), the endpoint of what it was given (`ReportLoad.endpoint`). A row no run recorded that for (written straight
 * into the database) is taken to cover nothing: the next report reads the thread from its opening (B's words may be read twice; never
 * lost). Needs `e` (the errand's row) in scope.
 */
const reportEndSql = (p: string): string => `coalesce(
    (select r.errand_thread_seq from agent_runs r
      where r.errand_id = ${p}.errand_id and r.errand_step = 'report' and r.errand_report = ${p}.kind
        and r.agent_id = case when ${p}.side = 'initiator' then e.initiator_id else e.target_id end
        and r.started_at <= ${p}.created_at
      order by r.started_at desc, r.id desc limit 1),
    ${OPENING_MESSAGE} - 1, 0)`;

/** Where the initiator's latest report ended (`reportEndSql`); null when it has written none. */
async function initiatorSince(q: Queryable, errandId: string): Promise<number | null> {
  const prev = await q.query<{ since: string }>(
    `select ${reportEndSql("p")}::text as since
       from errands e join errand_reports p on p.errand_id = e.id and p.side = 'initiator'
      where e.id = $1
      order by p.n desc limit 1`,
    [errandId],
  );
  return prev.rows[0] ? Number(prev.rows[0].since) : null;
}

/**
 * A report's input (plan B9; v2 §3.5; fix round 3, rulings 3 and 5; fix round 4, items 2–4): the disclosed set at `revision` (the run's own
 * `errand_revision`) and the range of ITS OWN thread that this report covers. The thread (`IN_THREAD`) is S's messages from the errand's
 * opening message on and before the next opening message posted in S, by message sequence. The range: after the endpoint of the side's
 * previous report (`reportEndSql`; none: from the opening) up to `upTo` (what the run covers: the conversation's last seq when it was
 * queued). Read of it: text messages and file messages' captions (`caption`), written by X (`you`), Y (`them`), A (`your_owner`) or B
 * (`their_owner`; the same owner's messages are `your_owner`), each through `withoutLinksAndCalls` (no address to copy, nobody to call),
 * OLDEST first until their weight reaches `maxWeight`: what does not fit stays for the next report (the run's end owes it: engine.ts
 * `oweUnread`), so that `endpoint` never passes a message the model was not given. Only a range's first message too heavy alone is given
 * cut (its beginning, to the weight), or the range could never move. System lines, fixed messages and the files themselves are never read;
 * nor is anything outside S. Only the initiator's side: the disclosed set is the asker's (fix round 4, item 2).
 */
export async function loadReport(
  q: Queryable,
  o: { errandId: string; revision: number; conversationId: string; side: "initiator"; upTo: number; maxWeight: number },
): Promise<ReportLoad> {
  // Fix round 4, item 2: the disclosed set read here is the ASKER's (A's listed notes, A's instructions). At M1 only X reports; Y's end
  // report (B9y, M2) is given the thread and Y's persona only (v2 §3.6), never this — a target side is refused before anything is read.
  if (o.side !== "initiator") throw new Error("loadReport: only the initiator's report reads the asker's disclosed set (a target report is B9y, M2)");
  const disclosed = await disclosedSet(q, o.errandId, { revision: o.revision });
  const since = await initiatorSince(q, o.errandId);
  const LIMIT = 500;
  const { rows } = await q.query<{ seq: string; who: ReportTurn["from"]; text: string | null; caption: boolean; files: number }>(
    `select m.seq::text as seq, m.body ->> 'text' as text, m.kind = 'file' as caption,
            case when m.kind = 'file' then jsonb_array_length(${attachmentsSql("m")}) else 0 end as files,
            case when m.sender_id = e.initiator_id then 'you' when m.sender_id = e.target_id then 'them'
                 when m.sender_id = e.owner_id then 'your_owner' else 'their_owner' end as who
       from errands e
       join messages m on m.conversation_id = e.conversation_id
      where e.id = $1 and m.conversation_id = $2 and m.seq <= $3 and ($4::bigint is null or m.seq > $4::bigint)
        and ${READABLE("m")}
        and ${IN_THREAD("m")}
      order by m.seq
      limit ${LIMIT}`,
    [o.errandId, o.conversationId, o.upTo, since],
  );
  const thread: ReportTurn[] = [];
  let used = 0;
  // Everything up to `upTo` was given unless a message is left out below (or the page was full: up to its last row).
  let endpoint = rows.length === LIMIT ? Number(rows.at(-1)!.seq) : o.upTo;
  for (const m of rows) {
    const seq = Number(m.seq);
    const text = withoutLinksAndCalls(m.text ?? "").trim();
    // A file message is given with its count of files (design 2026-12-01 §7.2), a captionless one too: someone sent files.
    const files = m.caption && m.files > 0 ? { files: m.files } : {};
    const turn = (said: string): ReportTurn => ({ from: m.who, text: said, seq, ...(m.caption ? { caption: true as const } : {}), ...files });
    if (text === "" && files.files === undefined) continue;
    const left = o.maxWeight - used;
    // A file entry occupies the prompt whether or not it has a caption (its count is written out): it is weighed before its caption is fitted.
    const fileCost = files.files === undefined ? 0 : weight(`files: ${files.files}`);
    if (fileCost + weight(text) <= left) {
      thread.push(turn(text));
      used += fileCost + weight(text);
      continue;
    }
    const cut = thread.length === 0 ? cutToWeight(text, Math.max(0, left - fileCost)).trim() : "";
    // The first entry is always given (a report must move on): a file entry without room for its caption goes alone.
    if (cut !== "" || (thread.length === 0 && files.files !== undefined)) {
      thread.push(turn(cut));
      endpoint = seq;
    } else endpoint = seq - 1;
    break;
  }
  return { disclosed, thread, since, endpoint };
}

/**
 * Fix round 4, items 4 and 5: whether the initiator's thread still holds something to read past its latest report's endpoint (none
 * written: from the opening) — a message of the thread whose cleaned text is not empty, or a file message whatever its caption (design
 * 2026-12-01 §7.2: a captionless album or file B sent is something to report), in what the run that just ended was to cover (`upTo`: a
 * part it was not given) or, while the thread still listens, after it (a message that came while that run was queued or running and was
 * not owed then: e.g. behind an empty late run that was counted against the cap). By the same reading as `loadReport`, so what it finds a
 * next report is given.
 */
export async function unreadInThread(q: Queryable, o: { errandId: string; upTo: number }): Promise<boolean> {
  const since = await initiatorSince(q, o.errandId);
  let after = since;
  for (;;) {
    const { rows } = await q.query<{ seq: string; text: string | null; files: number }>(
      `select m.seq::text as seq, m.body ->> 'text' as text,
              case when m.kind = 'file' then jsonb_array_length(${attachmentsSql("m")}) else 0 end as files
         from errands e
         join messages m on m.conversation_id = e.conversation_id
        where e.id = $1 and ($2::bigint is null or m.seq > $2::bigint)
          and (m.seq <= $3 or coalesce(e.listening_until > now(), false))
          and (nullif(btrim(m.body ->> 'text'), '') is not null or m.kind = 'file')
          and ${READABLE("m")}
          and ${IN_THREAD("m")}
        order by m.seq
        limit 100`,
      [o.errandId, after, o.upTo],
    );
    if (rows.some((m) => m.files > 0 || withoutLinksAndCalls(m.text ?? "").trim() !== "")) return true;
    if (rows.length < 100) return false;
    after = Number(rows.at(-1)!.seq);
  }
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
