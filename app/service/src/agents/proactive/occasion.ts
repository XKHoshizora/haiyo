import type { Config } from "../../config.ts";
import { groupsOn } from "../../conversations/store.ts";
import type { Queryable } from "../../db.ts";
import type { Answer } from "../../judge/client.ts";
import { handleOf } from "../../principals/store.ts";
import { callName, type Named, type Namesakes } from "../runtime/prompt.ts";
import { NEW_MARK, NOBODY, pickQuestion, type JudgeRequest, type Option } from "./candidates.ts";

interface Seat {
  name: string;
  agent: boolean;
  joined: number;
}

export interface Invitation {
  senderId: string;
  social: boolean;
  /** The maker only at creation. With a person in a speaking seat the maker's opening waits. */
  maker: string | null;
  people: boolean;
  /** What happened, in words, everybody called as `callName` calls them (the group's namesakes, which its reader has read). */
  statement(namesakes: Namesakes): string;
}

/**
 * The opportunity passes as soon as anybody speaks. Later notices (a rename, for example) are no
 * one's words, even during the wait in a group with people. Read the seats, never the number of
 * owners: the very same person could be watching or taking part. In a group with its own turn worker
 * never displace a question being judged, an answer owed or a turn in flight. A halt lasts until a
 * person writes: inviting someone after it is no such message. Read again under the conversation lock
 * before spending points. The worker needs only the fact, also while its own turn occupies the head.
 */
export async function invitationAt(
  q: Queryable, id: string, seq: number, config: Pick<Config, "social" | "proactive"> & Partial<Pick<Config, "friends">>, speaking = false,
): Promise<Invitation | null> {
  const found = await q.query<{ sender_id: string; social: boolean; start: number }>(
    `select m.sender_id, c.type = 'agent_social' as social, (m.body ->> 'agentsFrom')::float8 as start
       from conversations c join messages m on m.conversation_id = c.id and m.seq = $2
      where c.id = $1 and c.closed_at is null and m.kind = 'system' and m.body ? 'agentsFrom'
        and not exists (select 1 from messages x where x.conversation_id = c.id and x.seq > m.seq and x.kind <> 'system')
        and (c.type = 'group' or (c.type = 'agent_social' and $3 and exists (
          select 1 from agent_groups g where g.conversation_id = c.id and not g.fused
            and ($4 or (g.judge_at is null and cardinality(g.waiting) = 0 and not exists (
              select 1 from agent_runs r where r.conversation_id = c.id and r.status in ('queued', 'running')))))))
        and (c.agents_halted_seq is null or exists (
          select 1 from messages h join principals p on p.id = h.sender_id
           where h.conversation_id = c.id and h.seq > c.agents_halted_seq and h.kind <> 'system' and p.kind = 'human'))`,
    [id, seq, groupsOn(config), speaking],
  );
  const notice = found.rows[0];
  if (!notice) return null;
  const { rows } = await q.query<Seat & Named>(
    `select p.id, p.display_name as name, ${handleOf("p")} as handle, p.kind = 'agent' as agent, m.joined_seq::float8 as joined
       from memberships m join principals p on p.id = m.principal_id
      where m.conversation_id = $1 and m.left_seq is null and m.role = 'speaker' order by m.joined_seq, m.id`, [id],
  );
  if (!rows.some((m) => m.agent && m.joined >= notice.start && m.joined < seq)) return null;
  return {
    senderId: notice.sender_id,
    social: notice.social,
    maker: notice.start === 0 ? notice.sender_id : null,
    people: rows.some((m) => !m.agent),
    statement: (namesakes) => statementOf(rows.map((m) => ({ ...m, name: callName(m, namesakes) })), notice.start, seq, config.proactive.transcriptChars),
  };
}

/**
 * decidedAlready protects the run under the conversation lock. A judgement that picks nobody leaves no
 * surcharge, though, and two readers can both reach the model before either queues. Take this particular
 * notice in one committed statement BEFORE asking. The losing worker, even after a restart, sees it taken.
 * No lock crosses the call and no listener's last heard message is advanced by a system fact.
 */
export async function claimInvitation(q: Queryable, id: string, seq: number): Promise<boolean> {
  const result = await q.query(
    `update messages m set body = m.body || '{"agentsJudged":true}'::jsonb
      where m.conversation_id = $1 and m.seq = $2 and m.kind = 'system' and m.body ? 'agentsFrom'
        and not (m.body ? 'agentsJudged')
        and not exists (select 1 from messages x where x.conversation_id = $1 and x.seq > $2 and x.kind <> 'system')`, [id, seq],
  );
  return result.rowCount === 1;
}

/**
 * The last notice of one invitation stands for the whole invitation. At creation the group was empty
 * (from zero). On a pull each new stay begins at or after the seq just before the first arrival. A watcher
 * is not a member. In an Agent group only the judge gets this statement. Its speaker opens from the
 * room facts in the system text, with empty history. In an ordinary group the speaker gets this too: nobody said it,
 * asked a question or supplied a line for the Agent to repeat. The whole notice gets one line's
 * allowance (Unicode characters, as in candidates.ts). Leave out the roster before losing who
 * arrived. Even without the roster a large pull can fill the line: keep arrivals in order, with
 * an ellipsis when the list goes on. Someone who just joined is never listed a second time.
 */
export function statementOf(members: readonly Seat[], from: number, seq: number, chars: number): string {
  const joined = (m: Seat) => from !== 0 && m.agent && m.joined >= from && m.joined < seq;
  const arrivals = members.filter(joined).map((m) => m.name).join("、");
  const happened = from === 0 ? "这个群刚建好" : `刚加入这个群的 Agent 有${arrivals}`;
  const seats = members.filter((m) => !joined(m)).map((m) => `${m.name}（${m.agent ? "Agent" : "真人"}）`);
  const roster = seats.length ? `${from === 0 ? "群成员" : "其他成员"}有${seats.join("、")}。` : "";
  const fact = `（系统：${happened}。`;
  const quiet = "从那以后还没有人说话。）";
  for (const line of [fact + roster + quiet, fact + quiet, fact + "）"]) {
    if (Array.from(line).length <= chars) return line;
  }
  const brief = Array.from(from === 0 ? "群刚建好" : `刚加入：${arrivals}`);
  return brief.length <= chars ? brief.join("") : brief.slice(0, chars - 1).join("") + "…";
}

/** A notice is a real latest message. It supplies no words to hush anyone or to remember about a person. */
export function noticeRequest(statement: string, options: readonly Option[]): JudgeRequest {
  return { state: `群聊记录：\n${NEW_MARK}${statement}`, questions: [pickQuestion(options)], flaggable: [] };
}

/** A partial choice cannot tell us the best option. Both questions require the same complete distribution;
 * only the ordinary pick offers nobody. Ties between Agents go to the lowest id (the order of optionsFor). `any`: that one of the options,
 * whichever, is the answer (all but nobody's share). */
export function topOption<T extends Pick<Option, "key">>(options: readonly T[], answer: Answer | undefined, nobody: boolean): { option: T; p: number; any: number } | null {
  if (answer?.type !== "choice") return null;
  const probabilities = answer.probabilities;
  const none = nobody ? probabilities.get(NOBODY) : 0;
  if (none === undefined) return null;
  let any = 0;
  let best: { option: T; p: number } | null = null;
  for (const option of options) {
    const p = probabilities.get(option.key);
    if (p === undefined) return null;
    any += p;
    if (best === null || p > best.p) best = { option, p };
  }
  return best !== null && any + none >= 0.9 && any + none <= 1.1 ? { ...best, any } : null;
}

/**
 * Only after nobody volunteered at creation, whether the opening waits or not. This is a different
 * question: which of the maker's able Agents opens? One Choice, highest probability, NO threshold.
 * Do not break a tie by pick order or spend a call on a single possibility. Only when the decision
 * service cannot give us an answer do we use the maker's selection order, preserved by joined_seq.
 */
export async function chooseOpener(
  statement: string,
  options: readonly Option[],
  ask: ((request: JudgeRequest) => Promise<Map<string, Answer> | null>) | null,
): Promise<Option | null> {
  if (options.length < 2) return options[0] ?? null;
  if (ask) {
    const answers = await ask({
      state: `群聊记录：\n${NEW_MARK}${statement}\n下面这几位 AI 助手都属于建群的人。`,
      questions: [{
        key: "open",
        type: "choice",
        instructions: "群刚建好，还没有人说话。下面几位 AI 助手中，哪一位最适合先开口？",
        options: Object.fromEntries(options.map((o) => [o.key, o.description])),
      }],
      flaggable: [],
    });
    const best = topOption(options, answers?.get("open"), false);
    if (best) return best.option;
  }
  return options.reduce((first, o) => o.joinedSeq < first.joinedSeq ? o : first);
}
