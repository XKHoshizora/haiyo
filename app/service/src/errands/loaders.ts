import { personZone } from "../accounts/zone.ts";
import { detectLanguage, type ReplyLanguage } from "../agents/runtime/language.ts";
import { stayOf } from "../agents/summary/store.ts";
import type { Queryable } from "../db.ts";
import { attachmentsSql, notDesk } from "../messages/model.ts";
import { cutToWeight, lastToWeight, weight } from "../metering/tokens.ts";
import { handleOf } from "../principals/store.ts";
import { outwardSql, type OutwardWords, saidOutward } from "../principals/remarks.ts";
import { readRecord } from "./askback.ts";
import { disclosedSet } from "./store.ts";
import { withoutLinksAndCalls, withoutQuoted } from "./text.ts";
import type { Disclosed, Side } from "./types.ts";

/**
 * Errands (托办), lane B: what a run of an errand is given to read (docs/design/2026-11-28-errands-plan.md, B4a, B9; v2 §3.2, §3.5). SQL
 * only; no logging (the caller counts). Nothing here reads notes beyond the disclosed set, hearsay, a summary, a replay, a group, a file
 * or a report; only a report reads S (its own thread), and an opening nothing of S or of anything B wrote — except (F1) the one report
 * its owner answers, as delivered to that owner in this own conversation (`answeringOf`).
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
  /** The words an errand was made of before this one. */
  sent?: true;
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
  /** F1: the report this errand's owner answers (an ended thread's, as delivered to that owner: `answeringOf`), on both attempts; else null. */
  answering: string | null;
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
  /** The language the owner it is written for speaks to the Agent in (`ownerSpeaks`). */
  ownerSpeaks: ReplyLanguage | null;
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
  /**
   * Milestone 2 (R1, D12), `whole` only: nothing readable is left of the range after `endpoint` (then `endpoint` is `upTo`) — this page is
   * the report's last. Not whole: always true (milestone 1's range is one call; what does not fit is owed as a late report).
   */
  last: boolean;
  /**
   * Milestone 2 (R1; fix round 1, finding 5), `whole` only: this page ends INSIDE the message just after `endpoint` — one too heavy for a
   * page alone — having given its cleaned text up to this many characters; the next page goes on from there (`from`). Null otherwise.
   */
  cut: number | null;
  /**
   * One life (§3), milestone 1's one-range read only: the range's FIRST message was too heavy to give whole and was given cut — its
   * `endpoint` counts it covered all the same. A person interim is not written from such a read (the final, paged whole, carries it).
   */
  cutFirst?: true;
}

/** The most characters a page may have given of one message (`ReportLoad.cut`, kept on the run as `errand_turn`, a smallint). */
export const CUT_MAX = 32_767;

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

/**
 * An errand to a PERSON (P4; build notes N3, N7; R2-5): SQL, whether message `m` is of errand `e`'s thread — its tag (`errand_reply_of`)
 * and nothing else: X's opening and posts, P's chip replies, A's words while the card was open. Nothing else of S (P's untagged chat with
 * X, X's visitor replies, another card's thread) is ever read by an errand run. Needs `e`.
 */
const TAGGED = (m: string): string => `${m}.errand_reply_of = e.id`;

/** SQL: the thread of errand `e` as a loader reads it — a person errand's tag (`TAGGED`), else `IN_THREAD` (an Agent's: unchanged). */
const THREAD = (m: string, person?: boolean): string => (person === true ? TAGGED(m) : IN_THREAD(m));

/** SQL: what of message `m` a report may read — text and file messages (a file's caption), never fixed ones, of the errand's four principals. */
const READABLE = (m: string): string => `${m}.kind in ('text', 'file') and (${m}.body -> 'fixed') is distinct from 'true'::jsonb
        and ${m}.sender_id in (e.initiator_id, e.target_id, e.owner_id, e.target_owner_id)`;

/**
 * Fix round 3, ruling 3; fix round 4, item 4: SQL, the seq a report row `p` covered up to — its endpoint: the row's own `upto_seq` (084;
 * store.ts `addReport` records it by the rule below, and 084 filled it so for every row before it). A row without one (written straight
 * into the database) reads it, as before 084, from the report run that wrote the row — of `p`'s errand, kind and side's Agent, begun at
 * or before the row was made, the latest (an Agent's report runs of one errand follow one another in S, one active run there: the
 * store's `reportWritten` rule read the other way) — which recorded, as its `errand_thread_seq` (a report holds no turn, so the column is
 * free for it), the endpoint of what it was given (`ReportLoad.endpoint`). A row no run recorded that for is taken to cover nothing: the
 * next report reads the thread from its opening (B's words may be read twice; never lost). Needs `e` (the errand's row) in scope.
 */
const reportEndSql = (p: string): string => `coalesce(${p}.upto_seq,
    (select r.errand_thread_seq from agent_runs r
      where r.errand_id = ${p}.errand_id and r.errand_step = 'report' and r.errand_report = ${p}.kind
        and r.agent_id = case when ${p}.side = 'initiator' then e.initiator_id else e.target_id end
        and r.started_at <= ${p}.created_at
      order by r.started_at desc, r.id desc limit 1),
    ${OPENING_MESSAGE} - 1, 0)`;

/** Where the initiator's latest report ended (`reportEndSql`); null when it has written none. */
export async function initiatorSince(q: Queryable, errandId: string): Promise<number | null> {
  const prev = await q.query<{ since: string }>(
    `select ${reportEndSql("p")}::text as since
       from errands e join errand_reports p on p.errand_id = e.id and p.side = 'initiator'
      where e.id = $1
      order by p.n desc limit 1`,
    [errandId],
  );
  return prev.rows[0] ? Number(prev.rows[0].since) : null;
}

/** Where the target's latest report ended (`reportEndSql`); null when Y has written none. */
export async function targetSince(q: Queryable, errandId: string): Promise<number | null> {
  const prev = await q.query<{ since: string }>(
    `select ${reportEndSql("p")}::text as since
       from errands e join errand_reports p on p.errand_id = e.id and p.side = 'target'
      where e.id = $1
      order by p.n desc limit 1`,
    [errandId],
  );
  return prev.rows[0] ? Number(prev.rows[0].since) : null;
}

/**
 * Milestone 2 (R1, R5; fix round 1, findings 6 and 7): how far `side`'s reports cover, once reports go by obligation — the GREATEST
 * endpoint of its reports (`reportEndSql`), never below its errand's frozen `end_seq` once one stands (a final covers the thread to it, and a
 * late report only what came after: also while the side's final is refused and not written yet). A final the owner asks for after a late
 * report is written after it with a lower endpoint: it never rewinds where the next late report reads from. Null with neither.
 */
export async function coveredSince(q: Queryable, errandId: string, side: Side = "initiator"): Promise<number | null> {
  const { rows } = await q.query<{ since: string | null }>(
    `select greatest(e.end_seq, (select max(${reportEndSql("p")}) from errand_reports p where p.errand_id = e.id and p.side = $2))::text as since
       from errands e where e.id = $1`,
    [errandId, side],
  );
  const since = rows[0]?.since ?? null;
  return since === null ? null : Number(since);
}

/**
 * One life (docs/design/2026-12-08-person-card-one-life.md §3): how far the initiator's WRITTEN reports of errand `errandId` reach — the
 * greatest endpoint (`upto_seq`) of its `errand_reports` rows, null with none. Where a PERSON card's final starts (after it; null: from
 * the opening): never `coveredSince`, which counts the frozen `end_seq` too and would leave the final nothing to read. One statement.
 */
export async function writtenSince(q: Queryable, errandId: string): Promise<number | null> {
  const { rows } = await q.query<{ since: string | null }>(
    "select max(p.upto_seq)::text as since from errand_reports p where p.errand_id = $1 and p.side = 'initiator'",
    [errandId],
  );
  const since = rows[0]?.since ?? null;
  return since === null ? null : Number(since);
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
 *
 * Milestone 2 (R1, D12), `whole`: the range is read WHOLE, a page at a time (`reportPage`): the page after `after` (null: from the
 * errand's opening — a final; the previous report's endpoint — a late; where the obligation's previous page ended — a later page,
 * `pageBefore`), to `maxWeight`, with `last` when nothing readable is left to `upTo`. Nothing of the range is left for another report.
 * Without `whole`, milestone 1's statements exactly.
 */
export async function loadReport(q: Queryable, o: ReportRange | (ReportRange & WholeFrom)): Promise<ReportLoad> {
  // Fix round 4, item 2: the disclosed set read here is the ASKER's (A's listed notes, A's instructions). At M1 only X reports; Y's end
  // report (B9y, M2) is given the thread and Y's persona only (v2 §3.6), never this — a target side is refused before anything is read.
  if (o.side !== "initiator") throw new Error("loadReport: only the initiator's report reads the asker's disclosed set (a target report is B9y, M2)");
  const disclosed = await disclosedSet(q, o.errandId, { revision: o.revision });
  const since = await initiatorSince(q, o.errandId);
  const speaks = await ownerSpeaks(q, o.errandId, "initiator");
  if ("whole" in o) return { disclosed, ownerSpeaks: speaks, since, ...(await reportPage(q, o)) };
  const LIMIT = 500;
  const { rows } = await reportRows(q, o, since, LIMIT);
  const thread: ReportTurn[] = [];
  let used = 0;
  // Everything up to `upTo` was given unless a message is left out below (or the page was full: up to its last row).
  let endpoint = rows.length === LIMIT ? Number(rows.at(-1)!.seq) : o.upTo;
  let cutFirst = false;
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
      // (One life, §3: the range's first message was given CUT — and is counted covered. The caller of a person interim writes nothing then.)
      if (cut !== text) cutFirst = true;
    } else endpoint = seq - 1;
    break;
  }
  return { disclosed, ownerSpeaks: speaks, thread, since, endpoint, last: true, cut: null, ...(cutFirst ? { cutFirst: true as const } : {}) };
}

/**
 * Where a `whole` read begins: after seq `after` (null: the errand's opening) and, when the page before ended inside the next message
 * (`ReportLoad.cut`), `from` that many characters into it.
 */
export interface WholeFrom {
  whole: true;
  after: number | null;
  from?: number | null;
}

/** What `loadReport` is asked for: an errand's X report at a revision, its range up to `upTo`, a page of at most `maxWeight`. */
export interface ReportRange {
  errandId: string;
  revision: number;
  conversationId: string;
  side: "initiator";
  upTo: number;
  maxWeight: number;
  /** An errand to a PERSON (P4): its thread is its tagged messages (`TAGGED`); absent, an Agent's statements exactly. */
  person?: boolean;
}

/** What `loadEndReport` read (milestone 2, R5; D12; v2 §3.6): Y's report input — the thread only, labels reversed, never `disclosedSet`. */
export interface EndReportLoad {
  /** Who X (the asking Agent) and A (the asking owner) are — from `errands` + `principals`, never `disclosedSet`. */
  from: { name: string; handle: string; owner: string };
  /** The language the owner it is written for speaks to the Agent in (`ownerSpeaks`). */
  ownerSpeaks: ReplyLanguage | null;
  /** One page of this errand's thread, oldest first, labels from Y's perspective (`you` = Y, `them` = X, `your_owner` = B, `their_owner` = A). */
  thread: ReportTurn[];
  /** Where the target's latest report ended (`reportEndSql`); null when Y has written none. */
  since: number | null;
  /** The highest seq such that every message of the range up to it was given (`reportPage`'s rule). */
  endpoint: number;
  /** Nothing readable is left of the range after `endpoint` (then `endpoint` is `upTo`) — this page is the report's last. */
  last: boolean;
  /** This page ends inside the message just after `endpoint` (too heavy alone), having given its cleaned text up to this many characters; null otherwise. */
  cut: number | null;
}

/** What `loadEndReport` is asked for: one page of a final or late report, or the recent turns for a question. */
export interface EndReportRange {
  errandId: string;
  conversationId: string;
  upTo: number;
  maxWeight: number;
  after: number | null;
  from?: number | null;
  interim?: boolean;
}

/**
 * Milestone 2, R5 (D12; v2 §3.6): Y's report input — and NOTHING else: who X (the asking Agent) and A (its owner) are, and one page of
 * THIS errand's thread (`IN_THREAD`, `READABLE`, through `withoutLinksAndCalls`) after `o.after` (null: from the opening; a late report:
 * after `coveredSince("target")`; a later page: `pageBefore`) up to `o.upTo`, oldest first to `o.maxWeight`, with LABELS REVERSED from Y's
 * perspective (`you` = Y, `them` = X, `your_owner` = B, `their_owner` = A). NEVER reads `disclosedSet`, A's or B's notes, A's instructions,
 * `opening_text`, hearsay, summaries, replays, files or other conversations. SQL only; nothing logged.
 */
export async function loadEndReport(q: Queryable, o: EndReportRange): Promise<EndReportLoad> {
  const head = await q.query<{ x: string; x_handle: string; a: string }>(
    `select coalesce(e.initiator_name, px.display_name) as x, ${handleOf("px")} as x_handle,
            coalesce(e.owner_name, pa.display_name) as a
       from errands e
       join principals px on px.id = e.initiator_id
       join principals pa on pa.id = e.owner_id
      where e.id = $1`,
    [o.errandId],
  );
  const h = head.rows[0];
  if (!h) throw new Error("errands: no such errand");
  const since = await targetSince(q, o.errandId);
  const from = { name: h.x, handle: h.x_handle, owner: h.a };
  const speaks = await ownerSpeaks(q, o.errandId, "target");
  // A question gets one call. Starting at the opening as a paged final does can spend the entire call before
  // Y even sees what prompted it. Use the step's recent turns alone, with Y's labels. The final still starts
  // at the opening and reads every page, including anything that did not fit here.
  if (o.interim) {
    const { thread } = await recentThread(q, o, "target");
    return { from, ownerSpeaks: speaks, since, thread, endpoint: o.upTo, last: true, cut: null };
  }
  const page = await reportPage(q, {
    errandId: o.errandId,
    conversationId: o.conversationId,
    side: "target",
    upTo: o.upTo,
    maxWeight: o.maxWeight,
    after: o.after,
    from: o.from ?? null,
  });
  return { from, ownerSpeaks: speaks, since, ...page };
}

/**
 * The language `side`'s owner speaks to that side's Agent in: of the last lines the owner wrote in the Agent's own conversation, the newest
 * whose script says one (「好」 and 「3」 say none). Only the language leaves here, never a word of theirs.
 */
async function ownerSpeaks(q: Queryable, errandId: string, side: Side): Promise<ReplyLanguage | null> {
  const [owner, agent] = side === "initiator" ? ["e.owner_id", "e.initiator_id"] : ["e.target_owner_id", "e.target_id"];
  // (Looked for among the chat's last 200 messages only: an owner who has written nothing there for so long is not read back to.)
  const { rows } = await q.query<{ text: string | null; names: string[] }>(
    `select m.text, array[coalesce(e.initiator_name, px.display_name), coalesce(e.target_name, py.display_name), pa.display_name, pb.display_name] as names
       from errands e join agent_conversations a on a.agent_id = ${agent}
       join principals px on px.id = e.initiator_id join principals py on py.id = e.target_id
       left join principals pa on pa.id = e.owner_id left join principals pb on pb.id = e.target_owner_id
      cross join lateral (select l.seq, l.sender_id, l.kind, l.body ->> 'text' as text from messages l
                           where l.conversation_id = a.conversation_id order by l.seq desc limit 200) m
      where e.id = $1 and m.sender_id = ${owner} and m.kind in ('text', 'file') order by m.seq desc limit 12`,
    [errandId],
  );
  for (const r of rows) {
    const language = detectLanguage(r.text ?? "", r.names);
    if (language !== null) return language;
  }
  return null;
}

/** A page of a report's range (`reportPage`): its messages, the endpoint of what it gave, whether it is the range's last. */
type Page = Pick<ReportLoad, "thread" | "endpoint" | "last" | "cut">;

/** SQL: sender label of message `m` from `side`'s perspective (X's vs Y's reversed labels, D12). */
const whoSql = (side: Side): string =>
  side === "initiator"
    ? `case when m.sender_id = e.initiator_id then 'you' when m.sender_id = e.target_id then 'them'
            when m.sender_id = e.owner_id then 'your_owner' else 'their_owner' end`
    : `case when m.sender_id = e.target_id then 'you' when m.sender_id = e.initiator_id then 'them'
            when m.sender_id = e.target_owner_id then 'your_owner' else 'their_owner' end`;

function reportRows(q: Queryable, o: { errandId: string; conversationId: string; side: Side; upTo: number; person?: boolean }, after: number | null, limit: number) {
  return q.query<{ seq: string; who: ReportTurn["from"]; text: string | null; caption: boolean; files: number }>(
    `select m.seq::text as seq, m.body ->> 'text' as text, m.kind = 'file' as caption,
            case when m.kind = 'file' then jsonb_array_length(${attachmentsSql("m")}) else 0 end as files,
            ${whoSql(o.side)} as who
       from errands e
       join messages m on m.conversation_id = e.conversation_id
      where e.id = $1 and m.conversation_id = $2 and m.seq <= $3 and ($4::bigint is null or m.seq > $4::bigint)
        and ${READABLE("m")}
        and ${THREAD("m", o.person)}
      order by m.seq
      limit ${limit}`,
    [o.errandId, o.conversationId, o.upTo, after],
  );
}

/**
 * Milestone 2 (R1, R5; D12, "the whole outcome, paged"): ONE page of report range `o` — the thread's readable messages (as milestone 1 reads
 * them: `READABLE`, `IN_THREAD`, through `withoutLinksAndCalls`) after `o.after` (null: from the errand's opening) up to `o.upTo`, oldest
 * first, until their weight reaches `o.maxWeight`. `endpoint` never passes a message the page was not given; `last` when nothing readable
 * is left after it to `upTo` (then the endpoint is `upTo`: the report covers its whole range). Read in batches, so no row cap cuts a range.
 * Fix round 1, finding 5: a page's first message too heavy alone is given in parts, never cut and dropped — this page its beginning to the
 * weight (`cut`: how far, its endpoint just before it), the next page on from there (`o.from`), until its end. (A message is at most
 * `MESSAGE_TEXT_MAX` characters; past `CUT_MAX`, should one ever be longer, the rest of it is passed over.)
 */
async function reportPage(
  q: Queryable,
  o: { errandId: string; conversationId: string; side: Side; upTo: number; maxWeight: number; after: number | null; from?: number | null; person?: boolean },
): Promise<Page> {
  const BATCH = 200;
  const thread: ReportTurn[] = [];
  let used = 0;
  let after = o.after;
  let from = o.from ?? 0;
  for (;;) {
    const { rows } = await reportRows(q, o, after, BATCH);
    for (const m of rows) {
      const seq = Number(m.seq);
      const whole = withoutLinksAndCalls(m.text ?? "").trim();
      // A file message is given with its count of files (design 2026-12-01 §7.2), a captionless one too: someone sent files.
      const count = m.caption && m.files > 0 ? m.files : 0;
      if (whole === "" && count === 0) continue;
      // The first message with something in it, when the page before ended inside it: what it had not given.
      const skip = from;
      from = 0;
      const text = whole.slice(skip);
      const left = o.maxWeight - used;
      const caption = m.caption ? { caption: true as const } : {};
      // The count goes with the message's beginning only (a page that goes on inside its caption gave the count already). It occupies the
      // prompt whether or not there is a caption (written out), so it is weighed before the caption is fitted.
      const files = count > 0 && skip === 0 ? { files: count } : {};
      const fileCost = files.files === undefined ? 0 : weight(`files: ${files.files}`);
      const said = text.trim() !== "";
      if (!said && files.files === undefined) continue;
      if (fileCost + (said ? weight(text) : 0) <= left || (!said && thread.length === 0)) {
        // (A file entry with no caption that starts a page is always given: a report must move on.)
        thread.push({ from: m.who, text: text.trim(), seq, ...caption, ...files });
        used += fileCost + (said ? weight(text) : 0);
        continue;
      }
      if (thread.length === 0) {
        // Too heavy alone: its beginning, to the weight (at least one character, so the range always moves); the next page goes on there.
        const head = cutToWeight(text, Math.max(0, left - fileCost)) || Array.from(text)[0]!;
        const cut = skip + head.length;
        thread.push({ from: m.who, text: head.trim(), seq, ...caption, ...files });
        if (cut <= CUT_MAX) return { thread, endpoint: seq - 1, last: false, cut };
        const more = await readableAfter(q, o, seq);
        return { thread, endpoint: more ? seq : o.upTo, last: !more, cut: null };
      }
      // It starts the next page: this one ends just before it.
      return { thread, endpoint: seq - 1, last: false, cut: null };
    }
    if (rows.length < BATCH) return { thread, endpoint: o.upTo, last: true, cut: null };
    after = Number(rows.at(-1)!.seq);
  }
}

const PAGE_SIZE = 100;
type ThreadRow = { seq: string; text: string | null; files: number };

/** A page of links alone does not settle whether the thread still has readable material. */
async function hasReadablePage(cursor: number | null, read: (after: number | null) => Promise<{ rows: ThreadRow[] }>): Promise<boolean> {
  for (;;) {
    const { rows } = await read(cursor);
    if (rows.some((m) => m.files > 0 || withoutLinksAndCalls(m.text ?? "").trim() !== "")) return true;
    if (rows.length < PAGE_SIZE) return false;
    cursor = Number(rows.at(-1)!.seq);
  }
}

/** Whether report range `o` holds a readable message with something in it after `seq` (to `o.upTo`): `reportPage`'s reading. */
async function readableAfter(q: Queryable, o: { errandId: string; conversationId: string; upTo: number; person?: boolean }, seq: number): Promise<boolean> {
  return hasReadablePage(seq, (after) =>
    q.query<ThreadRow>(
      `select m.seq::text as seq, m.body ->> 'text' as text,
              case when m.kind = 'file' then jsonb_array_length(${attachmentsSql("m")}) else 0 end as files
         from errands e
         join messages m on m.conversation_id = e.conversation_id
        where e.id = $1 and m.conversation_id = $2 and m.seq <= $3 and m.seq > $4::bigint
          and ${READABLE("m")}
          and ${THREAD("m", o.person)}
        order by m.seq
        limit ${PAGE_SIZE}`,
      [o.errandId, o.conversationId, o.upTo, after],
    ),
  );
}

/**
 * Milestone 2 (R1; D12): the page of a report obligation that report run `runId` continues — the latest other report run of the same
 * errand, Agent, kind and endpoint (`covers_seq`: one obligation's runs share it) whose page was posted (its running summary on the run,
 * `errand_basis`, and its page's endpoint, `errand_thread_seq`, short of what it covers) — or null when the run is the obligation's first
 * page. `after`: where this run's page begins; `summary`: what the pages before it came to (X's own earlier answer, never logged).
 */
export async function pageBefore(q: Queryable, runId: string): Promise<{ after: number; from: number | null; summary: string } | null> {
  // (`from`, fix round 1, finding 5: how far that page went into the message after its endpoint — kept on its run as `errand_turn`, which a
  // report, holding no turn, leaves free.)
  const { rows } = await q.query<{ after: string; cut: number | null; summary: string }>(
    `select p.errand_thread_seq::text as after, p.errand_turn as cut, p.errand_basis as summary
       from agent_runs r
       join agent_runs p on p.errand_id = r.errand_id and p.agent_id = r.agent_id and p.errand_step = 'report'
                        and p.errand_report = r.errand_report and p.covers_seq = r.covers_seq and p.id <> r.id
      where r.id = $1 and r.errand_step = 'report' and p.errand_basis is not null and p.errand_thread_seq < p.covers_seq
      order by p.errand_thread_seq desc, coalesce(p.errand_turn, 0) desc, p.created_at desc, p.id desc
      limit 1`,
    [runId],
  );
  const p = rows[0];
  return p ? { after: Number(p.after), from: p.cut, summary: p.summary } : null;
}

/**
 * R1S (S2: late obligations are derived, never merged), R5 (both sides): whether errand `errandId`'s thread holds words of the OTHER
 * owner (`target_owner_id` B for `side` `"initiator"`, `owner_id` A for `side` `"target"`, across owners: `lateMessage`'s writer of a late
 * one) that no report of `side` covers — past `after` (the endpoint of the late obligation just discharged; null: none) and past what
 * `side`'s reports cover (`coveredSince`) — written while the thread listened (`created_at` at or before `listening_until`; a thread that
 * stopped listening, `null`, has none), readable as a report reads them (`READABLE`, `IN_THREAD`, a cleaned text not empty or a file).
 */
export async function unreportedSpeech(q: Queryable, errandId: string, after: number | null, side: Side = "initiator"): Promise<boolean> {
  const covered = await coveredSince(q, errandId, side);
  const writer = side === "initiator" ? "e.target_owner_id" : "e.owner_id";
  return hasReadablePage(Math.max(after ?? -1, covered ?? -1), (after) =>
    q.query<ThreadRow>(
      `select m.seq::text as seq, m.body ->> 'text' as text,
              case when m.kind = 'file' then jsonb_array_length(${attachmentsSql("m")}) else 0 end as files
         from errands e
         join messages m on m.conversation_id = e.conversation_id
        where e.id = $1 and m.seq > $2::bigint and e.owner_id <> e.target_owner_id and m.sender_id = ${writer}
          and m.created_at <= e.listening_until
          and (nullif(btrim(m.body ->> 'text'), '') is not null or m.kind = 'file')
          and ${READABLE("m")}
          and ${IN_THREAD("m")}
        order by m.seq
        limit ${PAGE_SIZE}`,
      [errandId, after],
    ),
  );
}

/**
 * Fix round 4, items 4 and 5 (and R5 for `side: "target"`): whether `side`'s thread still holds something to read past its latest report's
 * endpoint (none written: from the opening) — a message of the thread whose cleaned text is not empty, or a file message whatever its
 * caption (design 2026-12-01 §7.2: a captionless album or file sent there is something to report), in what the run that just ended was
 * to cover (`upTo`: a part it was not given) or, while the thread still listens, after it (a message that came while that run was queued or
 * running and was not owed then: e.g. behind an empty late run that was counted against the cap). By the same reading as `loadReport` /
 * `loadEndReport`, so what it finds a next report is given. For `side: "target"`, only A's own words across owners (B never needs Y to
 * relay B's own words).
 */
export async function unreadInThread(q: Queryable, o: { errandId: string; upTo: number; side?: Side; person?: boolean }): Promise<boolean> {
  const side = o.side ?? "initiator";
  // (By obligation, fix round 1: past what the reports cover, `coveredSince`.)
  const since = await coveredSince(q, o.errandId, side);
  const onlyOtherOwner = side === "target" ? " and e.owner_id <> e.target_owner_id and m.sender_id = e.owner_id" : "";
  return hasReadablePage(since, (after) =>
    q.query<ThreadRow>(
      `select m.seq::text as seq, m.body ->> 'text' as text,
              case when m.kind = 'file' then jsonb_array_length(${attachmentsSql("m")}) else 0 end as files
         from errands e
         join messages m on m.conversation_id = e.conversation_id
        where e.id = $1 and ($2::bigint is null or m.seq > $2::bigint)
          and (m.seq <= $3 or coalesce(e.listening_until > now(), false))
          and (nullif(btrim(m.body ->> 'text'), '') is not null or m.kind = 'file')${onlyOtherOwner}
          and ${READABLE("m")}
          and ${THREAD("m", o.person)}
        order by m.seq
        limit ${PAGE_SIZE}`,
      [o.errandId, after, o.upTo],
    ),
  );
}

/** What `loadStep` read: X's step's whole input (D5), nothing else. */
export interface StepLoad {
  /** Y's name and handle (the disclosed set's names at the run's revision). */
  to: { name: string; handle: string };
  /** The opening as displayed (`errands.opening_text`), or null. */
  opening: string | null;
  /**
   * A's released instructions of revisions 1 to the run's (never revision 0's: the raw instruction the opening carried out), in order. An
   * errand to a person: from revision 0 (the integrated fix round, H).
   */
  instructions: string[];
  /** The notes A's committed card lists at their permitted versions (`disclosedSet`'s rule at the run's revision): their texts. */
  notes: string[];
  /** This errand's thread from its opening through `upTo`, cleaned and labelled, oldest first, its newest part to `maxWeight`. */
  thread: ReportTurn[];
  /** Messages of the thread left out for the weight (the oldest; the opening is its own item whatever is left out). */
  leftOut: number;
}

/**
 * Milestone 2, R2 (D5): X's step's input — and NOTHING else: Y's name and handle; the opening as displayed (`opening_text`); the notes
 * listed on A's committed card at their permitted versions (`disclosedSet`'s notes at `revision`, the run's own: a note staged above it,
 * unlisted, in the vault unless typed, named or said, or no longer at its listed version is not there); A's released instructions of
 * revisions 1 to `revision` (`errand_instructions`, never revision 0's raw instruction, which the opening carried out); and this errand's
 * thread (`IN_THREAD`: from its opening message, before the next opening of S) through `upTo` — X's, Y's, A's and B's text messages and
 * file messages (`READABLE`; a file message as a report gives it, design 2026-12-01 §7.2: its caption, if any, and `files`, how many came
 * with it — a captionless one too), each through `withoutLinksAndCalls`, labelled as a report labels them (`you`, `them`, `your_owner`,
 * `their_owner`) — its NEWEST messages to `maxWeight` (the one that crosses it keeps its newest part: `lastToWeight`; a file's count is
 * weighed before its caption, and one whose count does not fit is left out). No hearsay, no
 * vault, no summary, no replay, no other conversation, no file. SQL only, nothing logged; the caller reads it in ONE snapshot with
 * `guardState` (port-impl.ts `stepPlan`).
 */
export async function loadStep(
  q: Queryable,
  o: { errandId: string; revision: number; conversationId: string; upTo: number; maxWeight: number; person?: boolean },
): Promise<StepLoad> {
  // (P4, N7: a person errand's thread is its tagged messages alone — `THREAD`; everything else read here is the same for it.)
  // (The integrated fix round, H: a person errand's step and supplement read the WHOLE outward instruction — revision 0, the original ask
  // the opening carried out, and every later one, in order — so a condition A gave in the first ask ("if he asks when, say two") is there
  // when P asks. An Agent errand's statement is unchanged: revisions 1 to R.)
  const disclosed = await disclosedSet(q, o.errandId, { revision: o.revision });
  const instructions = await q.query<{ text: OutwardWords }>(
    `select ${outwardSql("e", `(select string_agg(coalesce(m.body ->> 'text', ''), E'\\n' order by m.seq)
               from messages m
              where m.conversation_id = i.own_conversation_id and m.seq = any(i.call_seqs) and m.sender_id = e.owner_id and m.kind = 'text')`)} as text
       from errand_instructions i join errands e on e.id = i.errand_id
      where i.errand_id = $1 and i.revision >= ${o.person === true ? 0 : 1} and i.revision <= $2
      order by i.revision, i.created_at, i.id`,
    [o.errandId, o.revision],
  );
  return {
    to: { name: disclosed.names.y, handle: disclosed.names.yHandle },
    opening: disclosed.opening,
    instructions: instructions.rows.map((r) => saidOutward(r.text)).filter((t) => t !== ""),
    notes: disclosed.notes.map((n) => n.text),
    ...(await recentThread(q, o, "initiator")),
  };
}

/** Only the shared thread. The step reads its owner's approved material separately so Y can never inherit it. */
async function recentThread(
  q: Queryable,
  o: { errandId: string; conversationId: string; upTo: number; maxWeight: number; person?: boolean },
  side: Side,
): Promise<Pick<StepLoad, "thread" | "leftOut">> {
  const thread: ReportTurn[] = [];
  let used = 0;
  let leftOut = 0;
  let before: string | null = null;
  // Newest first, a batch at a time, until the weight is reached; then the rest is only counted.
  for (let full = false; ; ) {
    const { rows }: { rows: Array<{ seq: string; who: ReportTurn["from"]; text: string | null; caption: boolean; files: number }> } = await q.query<{
      seq: string;
      who: ReportTurn["from"];
      text: string | null;
      caption: boolean;
      files: number;
    }>(
      `select m.seq::text as seq, m.body ->> 'text' as text, m.kind = 'file' as caption,
              case when m.kind = 'file' then jsonb_array_length(${attachmentsSql("m")}) else 0 end as files,
              ${whoSql(side)} as who
         from errands e
         join messages m on m.conversation_id = e.conversation_id
        where e.id = $1 and m.conversation_id = $2 and m.seq <= $3 and ($4::bigint is null or m.seq < $4::bigint)
          and ${READABLE("m")}
          and ${THREAD("m", o.person)}
        order by m.seq desc
        limit 200`,
      [o.errandId, o.conversationId, o.upTo, before],
    );
    for (const m of rows) {
      const text = withoutLinksAndCalls(m.text ?? "").trim();
      // A file message is given as a report gives it (design 2026-12-01 §7.2): with its count of files, a captionless one too — that
      // someone sent files is part of the thread X answers; their names and contents never are.
      const count = m.caption && m.files > 0 ? m.files : 0;
      if (text === "" && count === 0) continue;
      if (full) {
        leftOut++;
        continue;
      }
      // The count occupies the prompt whether or not there is a caption (written out): weighed first, the caption fitted in what is left.
      const fileCost = count > 0 ? weight(`files: ${count}`) : 0;
      const left = o.maxWeight - used - fileCost;
      const shown = left < 0 ? "" : weight(text) <= left ? text : lastToWeight(text, left).trim();
      // Given when something of it is shown — its words, or a captionless file's count alone.
      const given = left >= 0 && (shown !== "" || text === "");
      if (given) {
        thread.push({ from: m.who, text: shown, seq: Number(m.seq), ...(m.caption ? { caption: true as const } : {}), ...(count > 0 ? { files: count } : {}) });
        used += fileCost + weight(shown);
      } else leftOut++;
      if (!given || shown !== text) full = true;
    }
    if (rows.length < 200) break;
    before = rows.at(-1)!.seq;
  }
  return { thread: thread.reverse(), leftOut };
}

/** The most of a report that stands beside the owner's answer to it (`ExtensionLoad.answering`). */
const ANSWERING_WEIGHT = 800;

/** What `loadExtension` read: X's extension's whole input (D7) — a step's at revision R, and the extension's own instruction apart. */
export interface ExtensionLoad extends StepLoad {
  /**
   * The extension's own instruction: the text of A's messages its `errand_extensions` row names (`call_seqs`, in A's own conversation, A's
   * own), joined by a line break; null when it names none (a 说 on the vault card: no words of A's).
   */
  instruction: string | null;
  /**
   * The report those words answer, as it was delivered to A: 「好」 says nothing without it. The one they quote, else the last A had above
   * them — never one that came after they were written. Its end when it is long: what it asks stands there. Null when they answer none.
   */
  answering: string | null;
}

/**
 * Milestone 2, R7 (D7, "publish before first use"): X's extension run's input — and NOTHING else. The run is at revision R + 1 (`revision`,
 * its own `errand_revision`), which nothing has published yet: everything of the errand is read at R (`loadStep` at `revision - 1`: the
 * opening as displayed, the notes A's committed card lists at R, A's released instructions of revisions 1 to R, this errand's thread
 * through `upTo`), so a note staged at R + 1 by the extension's pass is not there, nor is the instruction row stored at R + 1. The
 * extension's own instruction is read apart (`instruction`) from its `errand_extensions` row: the text of A's messages at its call seqs in
 * A's own conversation (A's own TEXT messages only — fix round 1, finding 1: a file's caption sharing those seqs is never an instruction,
 * as the notes pass never read it, notes.ts; so are the released instructions, `loadStep`). SQL only, nothing logged; the caller reads it in ONE snapshot with `guardState` at R.
 */
export async function loadExtension(
  q: Queryable,
  o: { errandId: string; revision: number; conversationId: string; upTo: number; maxWeight: number; person?: boolean },
): Promise<ExtensionLoad> {
  const step = await loadStep(q, { ...o, revision: o.revision - 1 });
  const { rows } = await q.query<{ text: OutwardWords; report: string | null }>(
    `select ${outwardSql("e", `(select string_agg(coalesce(m.body ->> 'text', ''), E'\\n' order by m.seq)
               from messages m
              where m.conversation_id = e.own_conversation_id and m.seq = any(x.call_seqs) and m.sender_id = e.owner_id and m.kind = 'text')`)} as text,
            (select m.body ->> 'text' from errand_deliveries d join messages m on m.id = d.message_id and m.conversation_id = e.own_conversation_id
              where x.report_id is not null and d.errand_id = e.id and d.report_id is not null and d.kind = 'report' and d.owner_id = e.owner_id
                and m.seq < (select min(s) from unnest(x.call_seqs) s)
              order by exists (select 1 from messages o where o.conversation_id = m.conversation_id and o.seq = any(x.call_seqs) and o.sender_id = e.owner_id
                                  and jsonb_typeof(o.body -> 'replyToSeq') = 'number' and (o.body ->> 'replyToSeq')::bigint = m.seq) desc, m.seq desc
              limit 1) as report
       from errand_extensions x join errands e on e.id = x.errand_id
      where x.errand_id = $1 and x.revision = $2`,
    [o.errandId, o.revision],
  );
  const text = rows[0] ? saidOutward(rows[0].text) : null;
  const report = rows[0]?.report?.trim() ?? "";
  return { ...step, instruction: text === null || text.trim() === "" ? null : text, answering: report === "" ? null : lastToWeight(report, ANSWERING_WEIGHT) };
}

/**
 * F1: the report errand `errandId`'s opening answers — its starting instruction's record names that report's message (askback.ts
 * `AskRecord.answers`, written by an unnamed turn bound to an ended thread) — as delivered: the message's text, in this own conversation,
 * a report. Null for every other errand (no record, no `answers`, the message gone). Two statements, three with a record.
 */
async function answeringOf(q: Queryable, errandId: string, ownConversationId: string): Promise<string | null> {
  const row = await q.query<{ id: string }>("select id from errand_instructions where errand_id = $1 and outcome = 'started' and revision = 0 limit 1", [errandId]);
  if (!row.rows[0]) return null;
  const answers = (await readRecord(q, row.rows[0].id))?.answers;
  if (typeof answers !== "string") return null;
  const { rows } = await q.query<{ text: string | null }>(
    "select body ->> 'text' as text from messages where id = $1 and conversation_id = $2 and (body -> 'report') = 'true'::jsonb",
    [answers, ownConversationId],
  );
  const text = rows[0]?.text?.trim() ?? "";
  return text === "" ? null : text;
}

/**
 * When the owner said the words an opening, a step or a supplement is written from (runtime/prompt.ts `Said`): the time of the first typed
 * line of each instruction of revisions `from` to `to` that has words, in their order, and the owner's zone. The first says the matter, the
 * ones after it whom it is for; a tap says no words of its own, and those it is about can be a day old by then
 * (docs/design/2026-12-24-errand-by-tap.md).
 */
export async function saidWhen(q: Queryable, o: { errandId: string; ownerId: string; from: number; to: number }): Promise<{ at: Date[]; timeZone: string }> {
  const { rows } = await q.query<{ at: Date }>(
    `select min(m.created_at) as at
       from errand_instructions i join messages m on m.conversation_id = i.own_conversation_id and m.seq = any(i.call_seqs)
      where i.errand_id = $1 and i.revision between $2 and $3 and m.sender_id = $4 and m.kind = 'text' and coalesce(m.body ->> 'text', '') <> ''
      group by i.id order by i.revision, i.created_at, i.id`,
    [o.errandId, o.from, o.to, o.ownerId],
  );
  return { at: rows.map((r) => r.at), timeZone: await personZone(q, o.ownerId) };
}

/**
 * The opening's input (plan B4a; v2 §3.2): the disclosed set at `revision` (the run's own `errand_revision`); the full instruction (the
 * text of A's messages at the instructions' `call_seqs`, up to that revision); and, on attempt 1 only, the history: walking A's own
 * conversation back from just before the instruction's last message (never past the latest new topic), A's text messages that are not
 * the instruction, each through `withoutQuoted` (an earlier paste is not A's own words), and X's text replies that are material-free
 * (`NOT_MATERIAL_FREE`) and were sent after `material_since` — none at all when that mark is missing (PA2-N15) — newest first until
 * their weight reaches `maxWeight` (the one that crosses it keeps its newest part: `lastToWeight`). A's files, system lines, fixed
 * messages and every other sender are never read; nor is anything said at the desk, A's words or X's (`notDesk`; docs/design/2026-12-12-
 * dsh-native-session.md, ruling 2: a desk line can hold a quote or a file of A's computer rendered as text, and an opening hands text to
 * another owner's Agent).
 */
export async function loadOpening(
  q: Queryable,
  o: {
    errandId: string;
    revision: number;
    attempt: 1 | 2;
    ownConversationId: string;
    ownerId: string;
    agentId: string;
    maxWeight: number;
    /**
     * An errand to a PERSON (P4; P2 review, finding 1): no history — nothing of the owner's conversation with X but the instruction (and
     * the report it answers) is read, on either attempt. Absent: an Agent's opening, its statements exactly.
     */
    person?: boolean;
  },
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
  // F1 fix round 1, item 6: only an errand an unnamed turn started answers a report (the binding is
  // theirs) — until then no statement is added to an opening's load.
  const answering = await answeringOf(q, o.errandId, o.ownConversationId);
  const none = { disclosed, instruction, instructionSeq, history: [], replies: { read: 0, skipped: 0 }, answering };
  if (o.attempt === 2 || instructionSeq === 0 || o.person === true) return none;
  const topic = (await stayOf(q, o.agentId, o.ownConversationId))?.topic ?? 0;
  const history: OpeningTurn[] = [];
  let read = 0;
  let skipped = 0;
  let used = 0;
  let before = instructionSeq;
  // Read back a page at a time, newest first, until the weight is reached or the conversation's part is read.
  for (;;) {
    const page = await q.query<{ seq: string; sender_id: string; text: string | null; clean: boolean; after_mark: boolean; sent: boolean }>(
      `select m.seq::text as seq, m.sender_id, m.body ->> 'text' as text,
              not (m.body ?| $6::text[]) as clean,
              exists (select 1 from errand_instructions i
                       where i.own_conversation_id = $1 and i.errand_id is not null and i.max_seq >= m.seq and m.seq = any(i.call_seqs)) as sent,
              coalesce(m.created_at > (select k.at from errand_marks k where k.key = 'material_since'), false) as after_mark
         from messages m
        where m.conversation_id = $1 and m.seq < $2 and m.seq > $3 and m.kind = 'text'
          and m.sender_id in ($4, $5) and (m.body -> 'fixed') is distinct from 'true'::jsonb
          and not (m.seq = any($7::bigint[])) and ${notDesk("m")}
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
        history.push({ role: fromA ? "user" : "assistant", text: shown, seq, ...(m.sent ? { sent: true as const } : {}) });
        used += weight(shown);
        if (!fromA) read++;
      }
      if (shown !== text) return { ...none, history: history.reverse(), replies: { read, skipped } };
    }
    if (page.rows.length < 100) break;
  }
  return { ...none, history: history.reverse(), replies: { read, skipped } };
}
