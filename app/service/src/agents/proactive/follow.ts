import type { Queryable } from "../../db.ts";
import type { Answer, Question } from "../../judge/client.ts";
import { notReport } from "../../messages/model.ts";
import { postingRun } from "../../messages/read.ts";
import { disabledSql } from "../../principals/active.ts";
import { handleOf } from "../../principals/store.ts";
import { originOnlySql } from "../origin.ts";
import { refusedInGroup } from "../refusal.ts";
import type { RunLimits } from "../runs.ts";
import { labelName } from "../runtime/prompt.ts";

export const FOLLOW = "follow";
export const FOLLOW_WORDING = "en";

export function followQuestion(name: string, wording: "zh" | "en" = FOLLOW_WORDING): Question {
  const instructions = wording === "zh"
    ? `群聊记录的最后一条消息是接着 AI 助手「${name}」的回答对${name}说的，还需要${name}回应。看刚才的对话或标着【引用】的那条。回答${name}的问题、追问、纠正、补充或改要求、让${name}重做都算，哪怕只说了几个字。对别人说、跟大家换个话题、和别人谈论${name}，或只是道谢、说好、笑一笑，不需要再回应的，都不算。消息可以是任何语言。`
    : `The last message in this group chat addresses the AI assistant 「${name}」 and calls for a response, continuing the assistant's reply or the line marked 【引用】. This includes answering a question, following up, correcting, refining or changing the request, or asking for another try, even in a few words. It excludes talking to someone else, changing topics for the group, talking about the assistant, and thanks, acknowledgements or laughter that need no reply. Messages may be in any language.`;
  return { key: FOLLOW, type: "noul", instructions };
}

export const followScore = (answer: Answer | undefined): number | null => answer?.type === "noul" ? answer.p : null;

export interface Follow {
  agentId: string;
  /** Its name as a label shows it (`labelName`), and the handle the question adds where another in the group has that name. */
  name: string;
  handle: string;
  joinedSeq: number;
  reply: number;
  quoted: boolean;
  /** That line of its was one nobody had called for. */
  unasked: boolean;
  kind: "text" | "file";
}

/**
 * What somebody says right after an Agent answered THEM goes on with that Agent, whether they had called it or it had spoken up by itself
 * (or was made to try that again: origin.ts): then the message it answered, its `origin_seq`, is theirs. After an answer to somebody else, or
 * a word to a new group, only the ordinary pick is asked.
 * Only a quote can choose an older line. Otherwise find the last other speaker BEFORE
 * testing who it was. A system notice is nobody's words. Age is measured at send, so
 * neither the debounce nor a slow judgement takes time away from the person.
 * A relay can have the same caller and a retry can have a new one: check the actual call.
 */
export async function followCandidate(q: Queryable, id: string, seq: number, config: RunLimits): Promise<Follow | null> {
  const bound = config.external ? `or (${config.external.standingSql("p.id")} ->> 'bound')::boolean` : "";
  const { rows } = await q.query<{
    agent_id: string; name: string; handle: string; joined: number; reply: number; quoted: boolean; unasked: boolean; kind: Follow["kind"];
  }>(
    `select p.id as agent_id, p.display_name as name, ${handleOf("p")} as handle,
            greatest(person.joined_seq, m.joined_seq)::float8 as joined, prev.seq::float8 as reply,
            h.body ? 'replyToSeq' as quoted, ${originOnlySql("r")} as unasked, h.kind
       from messages h
       join memberships person on person.conversation_id = h.conversation_id and person.principal_id = h.sender_id
       join messages prev on prev.conversation_id = h.conversation_id and prev.seq = coalesce(
         (h.body ->> 'replyToSeq')::bigint,
         (select x.seq from messages x where x.conversation_id = h.conversation_id and x.seq < h.seq
             and x.kind <> 'system' and x.sender_id <> h.sender_id order by x.seq desc limit 1))
       join principals p on p.id = prev.sender_id and p.kind = 'agent'
       join agents a on a.principal_id = p.id
       join memberships m on m.conversation_id = h.conversation_id and m.principal_id = p.id
       left join agent_runs r on ${postingRun("prev", "r")} and prev.client_txn = r.id::text
      where h.conversation_id = $1 and h.seq = $2 and h.kind in ('text','file') and ${notReport("h")}
        and person.left_seq is null and person.joined_seq < h.seq and person.role = 'speaker' and not ${disabledSql("h.sender_id")}
        and prev.kind in ('text','file') and ${notReport("prev")} and prev.seq > person.joined_seq
        and (h.body ? 'replyToSeq' or (prev.created_at >= h.created_at - interval '10 minutes' and r.errand_id is null
          and (${originOnlySql("r")} or (r.caller_id = h.sender_id and r.triggered_by = 'human'))
          and exists (select 1 from messages call where call.conversation_id = r.conversation_id and call.sender_id = h.sender_id
                        and call.kind <> 'system' and call.seq = any(case when ${originOnlySql("r")} then array[r.origin_seq] else r.call_seqs end))))
        and m.left_seq is null and m.joined_seq < h.seq and not m.group_stopped
        and not a.paused and (a.model_source is not null ${bound})
        and (a.group_mentions = 'members' or p.owner_id = h.sender_id)
        and not ${refusedInGroup("h.sender_id", "p.id")}`,
    [id, seq],
  );
  const r = rows[0];
  return r ? { agentId: r.agent_id, name: labelName(r.name, r.handle), handle: r.handle, joinedSeq: r.joined, reply: r.reply, quoted: r.quoted, unasked: r.unasked, kind: r.kind } : null;
}

/** A recognised call has no proactive surcharge. A late note or a concurrent decision
 * must not call twice, or volunteer after the first decision has already made a call. */
export async function alreadyCalled(q: Queryable, id: string, seq: number, config: RunLimits): Promise<boolean> {
  const result = await q.query(
    `select 1 from agent_runs where conversation_id = $1 and covers_seq >= $2 and $2 = any(call_seqs)
     union all select 1 from deferred_calls where conversation_id = $1 and message_seq = $2
     union all select 1 from call_refusals where conversation_id = $1 and seq = $2
     ${config.external ? "union all select 1 from external_waiting where conversation_id = $1 and seq = $2" : ""}
     limit 1`, [id, seq],
  );
  return result.rowCount !== 0;
}
