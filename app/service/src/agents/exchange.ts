import { lockConversationKeys, takenBack } from "../conversations/store.ts";
import type { Queryable, Tx } from "../db.ts";
import { notReport } from "../messages/model.ts";
import { personLinesSql } from "./origin.ts";

/** The most of one line of theirs that is kept or shown (characters). */
export const SAID_MAX = 500;

/** `s` cut to `max` characters (whole characters, never half of one). */
export const cut = (s: string, max: number): string => Array.from(s).slice(0, max).join("");

/** A line of an owner's that something is made from, and where its words stand. */
export interface SaidLine {
  seq: number;
  text: string;
}

/** What something the owner asks for is judged from: their newest lines, sent `at`, and what was said just before them, in order. */
export interface Exchange {
  lines: readonly string[];
  at: Date;
  /** The owner's own earlier lines, and the Agent's last one. */
  before: ReadonlyArray<({ owner: string } | { agent: string }) & { at?: Date }>;
}

/**
 * What the owner said to their Agent: the one place that decides which words are theirs. A timer (agents/timers/tool.ts) and a permission
 * (agents/tell/tool.ts) are made from nothing else, and the decision model is shown nothing else. People agree on a thing over a few
 * lines — 「提醒我明天给妈妈打电话」 「几点？」 「下午三点」 — so it is the short exchange, not only its newest line.
 */
export interface OwnerExchange extends Exchange {
  /**
   * The owner's own lines of it, oldest first: those in `before`, then `lines` (timers/words.ts `lineQuestions` asks about them in this order).
   * `always`: part of whatever is made here, never asked about — the newest line, and the message a tap on the Agent's options completes.
   * `tapped`: a tap, its words the Agent's and only the choice the owner's. `fresh`: one of `lines`, said since the Agent's last reply.
   */
  own: Array<SaidLine & { at: Date; always: boolean; tapped: boolean; fresh: boolean }>;
  /** Where every line it was read from stands, the Agent's too. Any of them taken back meanwhile: nothing is set or changed. */
  seqs: number[];
}

/** The owner's lines before the newest ones that may belong to it. */
const LINES_BEFORE = 4;
/** The Agent's replies there looked back over for them: a few turns, and a bounded read in a busy group. */
const REPLIES_BACK = 12;

/**
 * SQL: message `m` was written with words by somebody, and is still there: never one the site worded for them. The words typed with a photo
 * or a file (a `file` message's text) are theirs as any are; what is in the file, and its name, never is.
 */
const typed = (m: string): string =>
  `(${m}.kind in ('text', 'file') and coalesce(btrim(${m}.body ->> 'text'), '') <> '' and ${m}.removed_at is null and (${m}.body -> 'fixed') is distinct from 'true'::jsonb)`;
/** SQL: message `m` opens a new topic. */
const newTopic = (m: string): string => `(${m}.kind = 'system' and ${m}.body ->> 'event' = 'topic_reset')`;

interface Line {
  seq: number;
  text: string;
  at: Date;
  /** The message it quotes; a tap, the one it answers. */
  quotes: number | null;
  /** Where its words can be read: the line itself; a tap says nothing of its own, so the message that offered the option. */
  stands: number;
  /** A tap: the message its owner typed that the options stand under. */
  completes: number | null;
}

/**
 * SQL: the lines of owner `$2` to their Agent `$3` in room `$1`, among the messages `m` that `which` picks: what they typed, and a tap on the
 * Agent's own options as the option they chose. The option is their answer to the Agent's question about what they typed, never a request
 * of its own: a tap is a line only when the options stand under words of theirs, and between those and the tap they typed nothing more and
 * opened no new topic. What comes after the tap — a 「谢谢」, a second attempt at its reply — changes nothing about it.
 */
const ownLines = (which: string): string => `
  select m.seq::int as seq, m.body ->> 'text' as text, m.created_at as at, (m.body ->> 'replyToSeq')::int as quotes, m.seq::int as stands, null::int as completes
    from messages m
   where m.conversation_id = $1 and m.sender_id = $2 and ${typed("m")} and ${which}
  union all
  select m.seq::int, k.body -> 'card' -> 'options' ->> (m.body ->> 'option')::int, m.created_at, k.seq::int, k.seq::int, s.seq::int
    from messages m
    join message_cards c on c.answer_id = m.id and c.agent_id = $3
    join messages k on k.id = c.message_id and k.removed_at is null
    join messages s on s.conversation_id = m.conversation_id and s.seq = c.source_seq and s.sender_id = m.sender_id and ${typed("s")}
   where m.conversation_id = $1 and m.sender_id = $2 and m.kind = 'tap' and ${which}
     and not exists (select 1 from messages n where n.conversation_id = m.conversation_id and n.seq > s.seq and n.seq < m.seq
                        and ((n.sender_id = m.sender_id and ${typed("n")}) or ${newTopic("n")}))`;

/** The end of a long line: an Agent's question is its last sentence. */
const tail = (s: string): string => Array.from(s).slice(-SAID_MAX).join("");

/** SQL: where the lines run `r` answers stand: in a group of Agents the people's lines that caused its turn (origin.ts), else its calls. */
const answered = (r: string): string => `coalesce(${personLinesSql(r)}, ${r}.call_seqs, array[${r}.covers_seq])`;

/**
 * The exchange run `runId` answers, or null when it answers nothing its owner said (a relay, somebody else's call, a timer's own moment, a tap
 * that completes nothing they typed: `ownLines`; in a group of Agents, a turn another Agent's line or nobody's caused). `lines`: the owner's
 * messages this reply answers — two bubbles sent before one reply are one request. `before`, in the order they were said:
 *  - the owner's own lines just before them that this Agent answered, and always the message a tap completes: what they said to others there
 *    is not said to it;
 *  - the Agent's last line before them — or, when the newest line quotes one or taps on its options, that one and no other — with the options
 *    it put to them: what a 「好」 or a 「下午三点」 answers. The Agent's words, named as such; never an errand's report, which is
 *    somebody else's.
 * Nobody else's words, never a quoted message's, and nothing from before the latest new topic. In a group nothing from before the newest of
 * its members came either: a timer's note may be written from any of these lines, and is shown to whoever could read those it was made from.
 * A tap's reminder is made from the message it completes, always: whoever came after that one is shown no note of it, so the lines from
 * there on may be read.
 */
export async function ownerExchange(q: Queryable, runId: string): Promise<OwnerExchange | null> {
  const { rows } = await q.query<{ agent: string; owner: string; room: string; covers: string; calls: string[] }>(
    `select r.agent_id as agent, r.owner_id as owner, r.conversation_id as room, r.covers_seq::text as covers, ${answered("r")}::text[] as calls
       from agent_runs r where r.id = $1 and (r.lane = 'own' or r.agent_group_revision is not null)`,
    [runId],
  );
  const run = rows[0];
  if (run === undefined) return null;
  const who = [run.room, run.owner, run.agent];
  const { rows: said } = await q.query<Line>(`${ownLines("m.seq = any($4::bigint[]) and m.seq <= $5")} order by seq`, [...who, run.calls, run.covers]);
  const newest = said.at(-1);
  if (newest === undefined) return null;
  // (As things were when the newest line was said: a topic opened or somebody come since takes nothing from what was asked before it.)
  const { rows: borders } = await q.query<{ topic: number; came: number }>(
    `select coalesce((select max(m.seq) from messages m where m.conversation_id = $1 and m.seq < $2 and ${newTopic("m")}), 0)::int as topic,
            coalesce((select max(joined_seq) from memberships where conversation_id = $1 and left_seq is null and joined_seq < $2), 0)::int as came`,
    [run.room, newest.seq],
  );
  const { topic, came } = borders[0]!;
  const completed = said.flatMap((m) => (m.completes === null ? [] : [m.completes]));
  const after = Math.max(topic, Math.min(came, ...completed.map((seq) => seq - 1)));
  const calls = said.filter((m) => m.stands > after);
  const first = calls[0]!.seq;
  const { rows: latest } = await q.query<Line>(
    `select l.* from (${ownLines(
      `m.seq < $4 and (m.seq = any($5::bigint[])
        or m.seq in (select unnest(${answered("a")})
                       from (select call_seqs, covers_seq, agent_group_revision, group_cause from agent_runs
                              where agent_id = $3 and conversation_id = $1 and purpose = 'reply' and covers_seq <= $6
                              order by covers_seq desc limit ${REPLIES_BACK}) a))`,
    )}) l
      where l.stands > $7
      order by l.seq = any($5::bigint[]) desc, l.seq desc limit ${LINES_BEFORE}`,
    [...who, first, completed, run.covers, after],
  );
  const earlier = latest.sort((a, b) => a.seq - b.seq);
  const { rows: answers } = await q.query<{ seq: number; text: string; at: Date; card: { question?: string; options?: string[] } | null }>(
    `select m.seq::int as seq, m.body ->> 'text' as text, m.created_at as at, m.body -> 'card' as card
       from messages m
      where m.conversation_id = $1 and m.sender_id = $2 and m.seq > $3 and m.seq < $4 and ($5::bigint is null or m.seq = $5) and ${typed("m")} and ${notReport("m")}
      order by m.seq desc limit 1`,
    [run.room, run.agent, after, first, newest.quotes],
  );
  const before: Array<{ seq: number; line: Exchange["before"][number] }> = earlier.map((m) => ({ seq: m.seq, line: { owner: cut(m.text, SAID_MAX), at: m.at } }));
  for (const { seq, text, at, card } of answers) {
    const put = card?.question && card.options ? `\n${card.question}：${card.options.join(" / ")}` : "";
    before.push({ seq, line: { agent: tail(text + put), at } });
  }
  before.sort((a, b) => a.seq - b.seq);
  const own = [...earlier, ...calls];
  return {
    own: own.map((m) => ({ seq: m.stands, text: m.text, at: m.at, always: m === newest || completed.includes(m.seq), tapped: m.completes !== null, fresh: calls.includes(m) })),
    seqs: [...own.map((m) => m.stands), ...answers.map((m) => m.seq)],
    lines: calls.map((m) => m.text),
    at: newest.at,
    before: before.map((b) => b.line),
  };
}

/**
 * Whether all of the messages `seqs` of `conversationId` still stand, and will until this transaction ends: what is made from them was read
 * before the decision model was asked, and any of it may have been taken back meanwhile (conversations/store.ts `takenBack`).
 */
export async function stillStands(t: Tx, conversationId: string, seqs: readonly number[]): Promise<boolean> {
  await lockConversationKeys(t, [conversationId]);
  return !(await takenBack(t, conversationId, seqs));
}
