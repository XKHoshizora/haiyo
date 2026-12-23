import type { Queryable } from "../../db.ts";
import { choiceCalls } from "../../messages/choices.ts";
import { stayOf } from "../summary/store.ts";
import { cut, SAID_MAX } from "./store.ts";
import type { Exchange } from "./words.ts";

/**
 * What the owner of a timer said: the one place that decides which words are theirs (agents/timers/tool.ts acts on nothing else, and the
 * decision model is shown nothing else). People agree on a reminder over a few lines — 「提醒我明天给妈妈打电话」 「几点？」 「下午三点」 —
 * so it is the short exchange, not only its newest line.
 */
export interface OwnerExchange extends Exchange {
  /**
   * The newest line its owner typed — for a tap, the one its card stands under: where the timer was asked for (`agent_timers.said_seq`),
   * and its words, kept with the timer.
   */
  seq: number;
  said: string;
  /** Every line it was read from. Any of them taken back meanwhile: nothing is set. */
  seqs: number[];
}

/** The owner's lines before the newest ones that may belong to it. */
const LINES_BEFORE = 4;
/** The Agent's replies there looked back over for them: a few turns, and a bounded read in a busy group. */
const REPLIES_BACK = 12;

/**
 * A message somebody wrote with words, still there: never one the site worded for them. The words typed with a photo or a file (a `file`
 * message's text) are theirs as any are; what is in the file, and its name, never is.
 */
const TYPED = "m.kind in ('text', 'file') and coalesce(btrim(m.body ->> 'text'), '') <> '' and m.removed_at is null and (m.body -> 'fixed') is distinct from 'true'::jsonb";

interface Line {
  seq: number;
  text: string;
  at: Date;
  /** The message it quotes. */
  quotes: number | null;
}
const LINE = "m.seq::int as seq, m.body ->> 'text' as text, m.created_at as at, (m.body ->> 'replyToSeq')::int as quotes";
/** A tap as a line of whoever tapped: the option they chose, in the words of the card `c` it answers. */
const TAP = "m.seq::int as seq, c.body -> 'card' -> 'options' ->> (m.body ->> 'option')::int as text, m.created_at as at, c.seq::int as quotes";
const ITS_CARD = "join messages c on c.conversation_id = m.conversation_id and c.seq = (m.body ->> 'card')::bigint and c.removed_at is null";

/** The end of a long line: an Agent's question is its last sentence. */
const tail = (s: string): string => Array.from(s).slice(-SAID_MAX).join("");

/**
 * The owner's tap run `runId` answers alone, and the typed message it is about (`asked`): the option is their answer to the Agent's question
 * under that message, never a request of its own. Null when it says nothing of the kind: the card stands under nobody's typed words or
 * somebody else's, or the owner has typed on since (messages/choices.ts `choiceCalls`).
 */
async function tapOf(q: Queryable, runId: string, room: string): Promise<{ line: Line; asked: Pick<Line, "seq" | "text"> } | null> {
  const asked = (await choiceCalls(q, runId)).find((c) => c.owner && c.seq !== c.callSeq);
  if (asked === undefined || asked.text.trim() === "") return null;
  const { rows } = await q.query<Line>(`select ${TAP} from messages m ${ITS_CARD} where m.conversation_id = $1 and m.seq = $2 and m.kind = 'tap'`, [room, asked.callSeq]);
  return rows[0] === undefined ? null : { line: rows[0], asked };
}

/**
 * The exchange run `runId` answers, or null when it answers nothing its owner typed (a relay, somebody else's call, a timer's own moment).
 * `lines`: the owner's typed messages this reply answers — two bubbles sent before one reply are one request — or, for a tap alone on the
 * Agent's own options, the option they chose (`tapOf`). `before`, in the order they were said:
 *  - the owner's own lines just before them that this Agent answered, an earlier tap by its option, the typed message a tap is about always:
 *    what they said to others there is not said to it;
 *  - the Agent's last line before them, or the one of its lines the newest message quotes or taps on, with the options it put to them: what
 *    a 「好」 or a 「下午三点」 answers. The Agent's words, named as such.
 * Nobody else's words, never a quoted message's, and nothing from before the Agent's latest new topic. In a group nothing from before the
 * newest of its members came either: they may read the timer's note, because they could see the line it was asked for in (`said_seq`).
 */
export async function ownerExchange(q: Queryable, runId: string): Promise<OwnerExchange | null> {
  const { rows } = await q.query<{ agent: string; owner: string; room: string; covers: string }>(
    "select agent_id as agent, owner_id as owner, conversation_id as room, covers_seq::text as covers from agent_runs where id = $1 and lane = 'own'",
    [runId],
  );
  const run = rows[0];
  if (run === undefined) return null;
  const { rows: typed } = await q.query<Line>(
    `select ${LINE}
       from agent_runs r
       join messages m on m.conversation_id = r.conversation_id and m.seq = any(coalesce(r.call_seqs, array[r.covers_seq]))
      where r.id = $1 and m.seq <= r.covers_seq and m.sender_id = r.owner_id and ${TYPED}
      order by m.seq`,
    [runId],
  );
  const tap = typed.length > 0 ? null : await tapOf(q, runId, run.room);
  const newest = tap?.line ?? typed.at(-1);
  if (newest === undefined) return null;
  const asked = tap?.asked ?? newest;
  const { rows: came } = await q.query<{ last: number }>("select coalesce(max(joined_seq), 0)::int as last from memberships where conversation_id = $1 and left_seq is null", [run.room]);
  const stay = await stayOf(q, run.agent, run.room);
  // (An Agent that is no longer there has nothing to go on with: the line it was asked in alone.)
  const after = Math.min(asked.seq - 1, stay === null ? Infinity : Math.max(stay.topic, stay.joined, came[0]!.last));
  const calls = (tap ? [tap.line] : typed).filter((m) => m.seq > after);
  const first = calls[0]!.seq;
  const { rows: earlier } = await q.query<Line>(
    `with mine as (
       select m.* from messages m
        where m.conversation_id = $1 and m.sender_id = $2 and m.seq > $4 and m.seq < $5
          and (m.seq = $7 or m.seq in (select unnest(coalesce(a.call_seqs, array[a.covers_seq]))
                                         from (select call_seqs, covers_seq from agent_runs
                                                where agent_id = $3 and conversation_id = $1 and purpose = 'reply' and covers_seq <= $6
                                                order by covers_seq desc limit ${REPLIES_BACK}) a)))
     select l.* from (select ${LINE} from mine m where ${TYPED}
                      union all
                      select ${TAP} from mine m ${ITS_CARD} where m.kind = 'tap') l
      order by l.seq = $7 desc, l.seq desc limit ${LINES_BEFORE}`,
    [run.room, run.owner, run.agent, after, first, run.covers, asked.seq],
  );
  const agentLine = async (at: number | null) =>
    (await q.query<Line & { card: { question?: string; options?: string[] } | null }>(
      `select ${LINE}, m.body -> 'card' as card
         from messages m
        where m.conversation_id = $1 and m.sender_id = $2 and m.seq > $3 and m.seq < $4 and ($5::bigint is null or m.seq = $5) and ${TYPED}
        order by m.seq desc limit 1`,
      [run.room, run.agent, after, first, at],
    )).rows[0];
  const answered = (newest.quotes === null ? undefined : await agentLine(newest.quotes)) ?? (await agentLine(null));
  const before: Array<{ seq: number; line: Exchange["before"][number] }> = earlier.map((m) => ({ seq: m.seq, line: { owner: cut(m.text, SAID_MAX), at: m.at } }));
  if (answered !== undefined) {
    const { card } = answered;
    const put = card?.question && card.options ? `\n${card.question}：${card.options.join(" / ")}` : "";
    before.push({ seq: answered.seq, line: { agent: tail(answered.text + put), at: answered.at } });
  }
  before.sort((a, b) => a.seq - b.seq);
  return {
    seq: asked.seq,
    said: asked.text,
    seqs: [...before, ...calls].map((m) => m.seq),
    lines: calls.map((m) => m.text),
    at: newest.at,
    before: before.map((b) => b.line),
  };
}
