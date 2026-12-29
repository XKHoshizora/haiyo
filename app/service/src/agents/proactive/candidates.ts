import type { Config, ProactiveConfig } from "../../config.ts";
import type { Queryable } from "../../db.ts";
import { MAX_CHOICE_OPTIONS, type Question } from "../../judge/client.ts";
import { modelsUsable } from "../../models/resolve.ts";
import { forwardedNote } from "../../messages/forwarded.ts";
import { attachmentsSql, notAcknowledgement, notReport, type Mention, type MessageBody } from "../../messages/model.ts";
import { costsNothing } from "../../metering/prices.ts";
import { anySourceSql } from "../../metering/admit.ts";
import { handleOf } from "../../principals/store.ts";
import { ownerDisabledSql } from "../../social/reach.ts";
import { refusedInGroup } from "../refusal.ts";
import { agentModelOf } from "../store.ts";
import { namesakesHere, sayWhich } from "../names.ts";
import { callName, oneLine, type Namesakes } from "../runtime/prompt.ts";
import { followQuestion, type Follow } from "./follow.ts";
import { heardFromOf, type Listener } from "./listeners.ts";
import { judgedUpTo } from "./state.ts";

/**
 * What a proactive judgement is about (batch 2D, "Who is asked, and how"), read without writing: whether a message is
 * still one to judge (`judgeable`), which Agents may answer it unasked (`optionsFor`), and what the judgement model is
 * shown and asked about them (`requestFor`). The model is shown only the group's last messages that every option may see
 * and each option's name, intro and field — never a persona, never anything of another conversation.
 */

/** The most Agents one judgement offers: a choice holds at most `MAX_CHOICE_OPTIONS` options, and one is `nobody`. */
export const MAX_AGENT_OPTIONS = MAX_CHOICE_OPTIONS - 1;

/** The most characters of an option's description. */
const DESCRIPTION_CHARS = 200;

/** The choice question's key, and its option that is no Agent. */
export const PICK = "pick";
export const NOBODY = "nobody";

/**
 * What a line of the transcript opens with when it is new: sent after the options were last judged in the group with an
 * answer (`judgedUpTo`). The latest message always is.
 */
export const NEW_MARK = "【新】";

const PICK_INSTRUCTIONS = "群里有几个 AI 助手。记录里标着“（Agent）”的是它们说过的话。最新这条消息如果需要某个 AI 助手主动来回答，应该由谁回答？";
const NOBODY_DESCRIPTION = "不需要任何 AI 助手回答：真人之间的闲聊、客套、道谢，已经有人回答了，或者不属于上面任何一位擅长的事";
const quietInstructions = (name: string): string =>
  `群里有一个 AI 助手「${name}」。记录里标着“${name}（Agent）”的是它说过的话。开头标着${NEW_MARK}的是刚发的消息。在这些${NEW_MARK}消息里，有人在让${name}别再说话、安静一点，或者表示它打扰到大家了，而且在那之后没有人又让它继续说。没有标${NEW_MARK}的旧消息不算。`;

const hearsayInstructions = (name: string): string =>
  `群里有一位成员叫「${name}」。在标着${NEW_MARK}的消息里，有人（不是${name}自己）说了一件关于${name}本人的、以后还用得上的事：做过什么、打算做什么、有什么没做完、喜欢或不喜欢什么、安排或情况。只是打招呼、叫他、@ 他、顺口提到名字、开玩笑、泛泛的评价，都不算。消息可能是任何语言。`;
const ownInstructions = (name: string): string =>
  `群里有一位成员叫「${name}」。在标着${NEW_MARK}的消息里，${name}自己说了一件关于自己的、以后还用得上的事：喜欢或不喜欢什么、习惯、安排、情况，或者要别人记住的事。只是闲聊、接话、提问、对别人的事发表看法，都不算。消息可能是任何语言。`;

/** An Agent the judgement may pick. */
export interface Option {
  /** `a1`, `a2`, … in Agent id order. */
  key: string;
  agentId: string;
  /** The seq it joined the group at, in its current stay. */
  joinedSeq: number;
  /** Its option's description, and the name in it (as its lines are said by: `callName`). */
  name: string;
  description: string;
}

/** The same measured question whether the latest line is someone's message or a notice. Keep the
 * descriptions, including nobody's, with the question: only what is in the record changes. */
export function pickQuestion(options: readonly Option[]): Question {
  return {
    key: PICK,
    type: "choice",
    instructions: PICK_INSTRUCTIONS,
    options: Object.fromEntries([...options.map((o) => [o.key, o.description]), [NOBODY, NOBODY_DESCRIPTION]]),
  };
}

/** The key of option `o`'s quiet question. */
export const quietKey = (o: Pick<Option, "key">): string => `q_${o.key}`;

/** The Agents whose judgement state a request reads and a decision stamps: the options' and the listeners', each once, in id order. */
export const judgedAgentIds = (options: readonly Pick<Option, "agentId">[], listeners: readonly Pick<Listener, "agentIds">[]): string[] =>
  [...new Set([...options.map((o) => o.agentId), ...listeners.flatMap((l) => l.agentIds)])].sort();

/** The keys of listener `l`'s two questions: what others said about the owner, and what the owner said about themselves. */
export const hearsayKey = (l: Pick<Listener, "key">): string => l.key;
export const ownKey = (l: Pick<Listener, "key">): string => `${l.key}o`;

/** The first `chars` characters of `text` once it is on one line (`oneLine`). */
const cut = (text: string, chars: number): string => Array.from(oneLine(text)).slice(0, chars).join("");

/** Calibration uses the same transcript as a live question. */
export function groupLine(name: string, agent: boolean, text: string, fresh: boolean, chars: number, quoted = false): string {
  return `${fresh ? NEW_MARK : ""}${quoted ? "【引用】" : ""}${name}${agent ? "（Agent）" : ""}：${cut(text, chars)}`;
}

export const groupRecord = (lines: string[]): string => `群聊记录：\n${lines.join("\n")}`;

/**
 * The sender of the message at `seq` when it is one to judge (design rule 3): the conversation is an open group, the
 * message is its latest that is not a notice, a person sent it, Agents were not halted at or after it (a halt keeps them
 * out until a person writes again, rule 13), its stored mentions mean no Agent (`namesAnAgent`) and it asked no Agent it
 * could not name (`messages.asks_agent`, decided at send by the same reading: a full handle of an Agent elsewhere, a bare
 * name two Agents here share): whoever asks an Agent asked that one, and none other answers in its place; and it still has its
 * words (a message recalled or removed says nothing to answer, though its place is still the latest). Null otherwise.
 */
export async function judgeable(q: Queryable, conversationId: string, seq: number): Promise<{ senderId: string } | null> {
  const { rows } = await q.query<{ type: string; closed: boolean; halted: string | null; seq: string | null; sender_id: string | null; kind: string | null; mentions: Mention[] | null; asks: boolean | null; removed: boolean | null }>(
    `select c.type, c.closed_at is not null as closed, c.agents_halted_seq::text as halted, m.seq::text as seq, m.sender_id, p.kind, m.mentions,
            m.asks_agent as asks, m.removed_at is not null as removed
       from conversations c
       left join lateral (select x.seq, x.sender_id, x.mentions, x.asks_agent, x.removed_at from messages x
                           where x.conversation_id = c.id and x.kind <> 'system' order by x.seq desc limit 1) m on true
       left join principals p on p.id = m.sender_id
      where c.id = $1`,
    [conversationId],
  );
  const r = rows[0];
  if (!r || r.type !== "group" || r.closed || r.seq === null || Number(r.seq) !== seq || r.kind !== "human" || r.sender_id === null) return null;
  if (r.removed || (r.halted !== null && Number(r.halted) >= seq)) return null;
  if (r.asks === true || (await namesAnAgent(q, r.mentions))) return null;
  return { senderId: r.sender_id };
}

/**
 * Whether a message's stored mentions (`messages.mentions`, decided once when it was sent: mentions.ts) mean an Agent —
 * one picked from the @ list, or typed and read at send (its full handle, or its name part where that named it): such a
 * message is no one to judge (`judgeable`, the decision's first read). Its text is never read for it: a message that
 * names nobody (null, as every message from before mentions were stored does) names no Agent, and nor does an `@…`
 * that meant nobody when it was sent (an Agent outside the group, two Agents of one name part). One query, none when it
 * names nobody.
 */
export async function namesAnAgent(q: Queryable, mentions: readonly Mention[] | null): Promise<boolean> {
  const ids = [...new Set((mentions ?? []).map((m) => m.id))];
  if (ids.length === 0) return false;
  const { rowCount } = await q.query("select 1 from principals where id = any($1::uuid[]) and kind = 'agent' limit 1", [ids]);
  return rowCount !== 0;
}

/**
 * SQL: whether Agent `p` (a `principals` alias, with its `agents` row `a` and its `memberships` row `m` in the group) may
 * answer unasked the message at seq `seq` from person `sender` (parameter positions, spliced in): a current member since
 * before that message (an Agent answers nothing from before it joined), with proactive replies on, not paused or deleted,
 * with a model, that the access decision does not refuse for the sender (`refusedSql`: a block, a bar, an ended row; the sender may be the owner). Read when
 * the options are offered (`optionsFor`) and again under their locks (decide.ts).
 */
export const mayAnswerUnasked = (seq: string, sender: string): string =>
  `m.left_seq is null and m.joined_seq < ${seq} and p.kind = 'agent'
   and not m.group_stopped and a.producer <> 'external' and a.disabled_at is null and not ${ownerDisabledSql("a")}
   and a.proactive and not a.paused and a.deleted_at is null and a.model_source is not null
   and not ${refusedInGroup(sender, "p.id")}`;

/**
 * The Agents that may answer unasked `senderId`'s message at `seq` in the group (`mayAnswerUnasked`) and whose model is
 * there to call (models/resolve.ts `modelsUsable`: no judgement is spent on one that could not reply). At most
 * `MAX_AGENT_OPTIONS`: beyond that, those judged here least recently (`agent_group_state.judged_at`, never first) take
 * the places. Keyed and returned in id order. `shared`: the group's namesakes, when whoever decides has read them already.
 */
export async function optionsFor(
  q: Queryable, conversationId: string, seq: number, senderId: string, config: Pick<Config, "siteModels">,
  invitation?: { makerOnly: boolean; day: string; allowanceMicro: bigint },
  shared?: Namesakes,
): Promise<Option[]> {
  // In particular a paid model cannot open on the free allowance, even if the owner still has
  // plenty left of the number for others. Use admission's own rule before offering the options.
  // Neither a provider model nor a site model at zero needs any points. Holds and the final check stay with
  // admission: what the owner can pay may change while the judge answers or an opening waits.
  const source = anySourceSql({
    freeTier: "a.site_model_id = any($4::text[])",
    freeLeft: "$5::bigint - coalesce((select used_micro from free_usage where owner_id = p.owner_id and day = $6::date), 0)",
    balance: "(select balance_micro from accounts where principal_id = p.owner_id)",
  });
  const found = await q.query<
    { id: string; owner_id: string; handle: string; name: string; intro: string; field: string; joined_seq: string } & Parameters<typeof agentModelOf>[0]
  >(
    `select p.id, p.owner_id, ${handleOf("p")} as handle, p.display_name as name, a.intro, a.field, m.joined_seq::text as joined_seq,
            a.model_source, a.site_model_id, a.provider_id, a.provider_model
       from memberships m
       join principals p on p.id = m.principal_id
       join agents a on a.principal_id = p.id
       left join agent_group_state s on s.agent_id = p.id and s.conversation_id = m.conversation_id
      where m.conversation_id = $1 and ${mayAnswerUnasked("$3", "$2::uuid")}${invitation?.makerOnly ? " and p.owner_id = $2" : ""}
        ${invitation ? `and (a.model_source = 'provider' or a.site_model_id = any($7::text[]) or ${source} is not null)` : ""}
      order by s.judged_at nulls first, p.id`,
    [conversationId, senderId, seq, ...(invitation ? [
      config.siteModels.filter((m) => m.tier === "free").map((m) => m.id), invitation.allowanceMicro.toString(), invitation.day,
      config.siteModels.filter(costsNothing).map((m) => m.id),
    ] : [])],
  );
  const usable = new Set<string>();
  for (const ownerId of new Set(found.rows.map((r) => r.owner_id))) {
    const theirs = found.rows.filter((r) => r.owner_id === ownerId);
    (await modelsUsable(q, config, ownerId, theirs.map(agentModelOf))).forEach((ok, i) => ok && usable.add(theirs[i]!.id));
  }
  const rows = found.rows
    .filter((r) => usable.has(r.id))
    .slice(0, MAX_AGENT_OPTIONS)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (rows.length === 0) return [];
  const namesakes = shared ?? await namesakesHere(q, conversationId);
  return rows.map((r, i) => {
    const name = callName(r, namesakes);
    return {
      key: `a${i + 1}`,
      agentId: r.id,
      joinedSeq: Number(r.joined_seq),
      name,
      description: cut(`${name}：${oneLine(r.intro)}；擅长：${oneLine(r.field)}`, DESCRIPTION_CHARS),
    };
  });
}

/** What a listener's question flags when it is answered high enough: the new messages it is about. */
export interface Flaggable {
  key: string;
  kind: "hearsay" | "own";
  listener: Listener;
  seqs: number[];
}

/** What the judgement model is shown (`state`) and asked (`questions`) about the message at `seq`, and what its answers flag. */
export interface JudgeRequest {
  state: string;
  questions: Question[];
  /** The listener questions, each with the seqs of the new messages a high answer flags. */
  flaggable: Flaggable[];
}

/**
 * The request for the message at `seq` (the group's latest that is not a notice): the transcript — the last
 * `transcriptMessages` messages that are not notices and still have their words (none recalled or removed), after the latest
 * join among `options` — only when there are none, among `listeners`
 * (so no option is shown what came before it joined; a listener never narrows what the options are shown, and never
 * receives what came before it joined either: its questions are asked about, and its flags written for, messages after
 * its own join alone) — oldest first, each `{name}：{text}`, opened with
 * `NEW_MARK` when it came after the message they were last judged up to (`judgedUpTo`; the latest always: a request to
 * be quiet that a later message covered is still asked about, and one judged already is not asked about again) (an
 * Agent's `{name}（Agent）：{text}`; a file `[文件] {caption or name}`, an album `[文件×N] {caption or names}`), the name a label's (`labelName`; with
 * the handle where two in the group have it, there, at a mention and in every question about them: `callName`, `sayWhich`), the text on one
 * line and cut at `transcriptChars` characters (a forward: that it is one, and how it begins; never with `NEW_MARK`, for the quiet and the
 * lasting-facts questions read what somebody said in the lines that have it, and that is nothing the forwarder said) — then, when there are options, one choice over them and `nobody` about
 * the latest message, and a quiet question about each option that sent one of the messages shown, asked of the new
 * messages; then, for each listener (an owner whose Agents remember), whether a new message by someone else says
 * something lasting about the owner (`{key}`: asked only when a person with no block with the owner either way sent
 * one) and whether a new message by the owner says something lasting about themselves (`{key}o`: asked only when the
 * owner sent one and an Agent of theirs reviews it, `reviewerId`).
 * `window` (a catch-up, memory/catchup.ts): nothing at or before `after` is shown, and what is new is what came after `newAfter`, not
 * what the group's judgement has judged — the group's position is neither read nor moved; and an Agent's acknowledgement is no line
 * of it (`notAcknowledgement`: the catch-up's lines, memory/catchup.ts `LINES`, are counted without them, so its window shows them all).
 * Null when there is no line to show (nothing is asked about descriptions alone) or nothing to ask.
 */
export async function requestFor(
  q: Queryable,
  conversationId: string,
  seq: number,
  options: readonly Option[],
  P: Pick<ProactiveConfig, "transcriptMessages" | "transcriptChars">,
  listeners: readonly Listener[] = [],
  window?: { after: number; newAfter: number },
  follow?: Follow | null,
  shared?: Namesakes,
): Promise<JudgeRequest | null> {
  if (options.length === 0 && listeners.length === 0 && !follow) return null;
  const after = Math.max(...(options.length > 0 ? options : listeners).map((o) => o.joinedSeq), window?.after ?? 0, follow?.joinedSeq ?? 0);
  const transcript = (through: number, limit: number) => q.query<{ seq: string; sender_id: string; sender_kind: string; name: string; handle: string; kind: string; text: string | null; forwarded: MessageBody | null; mentions: Mention[] | null; files: string[] }>(
    `select m.seq::text as seq, m.sender_id, p.kind as sender_kind, p.display_name as name, ${handleOf("p")} as handle, m.kind,
            m.body ->> 'text' as text, case when m.kind = 'forward' then m.body end as forwarded, m.mentions, (select coalesce(array_agg(f ->> 'name' order by o), '{}') from jsonb_array_elements(${attachmentsSql("m")}) with ordinality as af (f, o)) as files
       from messages m join principals p on p.id = m.sender_id
      where m.conversation_id = $1 and m.seq > $2 and m.seq <= $3 and m.kind in ('text', 'file'${window === undefined ? ", 'forward'" : ""}) and m.removed_at is null and (not $5::boolean or ${notAcknowledgement("m")}) and ${notReport("m")}
      order by m.seq desc
      limit $4`,
    [conversationId, after, through, limit, window !== undefined],
  );
  const { rows } = await transcript(seq, P.transcriptMessages);
  if (rows.length === 0) return null;
  const namesakes = shared ?? await namesakesHere(q, conversationId);
  // Null (never judged with an answer): only the latest message is new, as when each message is judged in turn.
  const judged = window !== undefined ? window.newAfter : Math.min((await judgedUpTo(q, conversationId, judgedAgentIds(options, listeners))) ?? seq - 1, seq - 1);
  rows.reverse();
  const line = (r: (typeof rows)[number], fresh: boolean) => {
    // One file as before albums; an album `[文件×N]` and its caption, or its names when it has none (design 2026-12-01 §8 S18).
    const words = sayWhich(r.text ?? "", r.mentions, namesakes);
    const text = r.forwarded !== null ? forwardedNote(r.forwarded) : r.kind !== "file" ? words : r.files.length > 1 ? `[文件×${r.files.length}] ${words || r.files.join("、")}` : `[文件] ${words || r.files[0] || ""}`;
    return groupLine(callName({ id: r.sender_id, name: r.name, handle: r.handle }, namesakes), r.sender_kind === "agent", text, fresh, P.transcriptChars, follow?.quoted && Number(r.seq) === follow.reply);
  };
  const said = rows.filter((r) => r.forwarded === null);
  const lines = rows.map(r => line(r, r.forwarded === null && Number(r.seq) > judged));
  // Pin the reply even outside the short window, within the same visibility floor.
  // It is context, never an extra line for a listener to flag.
  if (follow && follow.reply > after && follow.reply < Number(rows[0]!.seq)) {
    const pinned = (await transcript(follow.reply, 1)).rows[0];
    if (pinned && Number(pinned.seq) === follow.reply) lines.unshift(line(pinned, false));
  }
  const questions: Question[] = [];
  if (follow) questions.push(followQuestion(callName({ ...follow, id: follow.agentId }, namesakes)));
  if (options.length > 0) {
    const spoke = new Set(rows.map((r) => r.sender_id));
    questions.push(pickQuestion(options));
    // (Every new line is a forward: nobody has asked for quiet.)
    if (said.some((r) => Number(r.seq) > judged)) for (const o of options) if (spoke.has(o.agentId)) questions.push({ key: quietKey(o), type: "noul", instructions: quietInstructions(o.name) });
  }
  const flaggable = await listenerQuestions(q, said, judged, listeners);
  for (const f of flaggable) {
    const owner = callName({ id: f.listener.ownerId, name: f.listener.ownerName, handle: f.listener.ownerHandle }, namesakes);
    questions.push({ key: f.key, type: "noul", instructions: (f.kind === "hearsay" ? hearsayInstructions : ownInstructions)(owner) });
  }
  if (questions.length === 0) return null;
  return { state: groupRecord(lines), questions, flaggable };
}

/**
 * The listener questions worth asking of the transcript `rows` (`judged`: the last seq judged already): per listener,
 * hearsay when a new message came from a person other than the owner who has no block with the owner either way, and
 * the owner's own when the owner sent a new message and an Agent of theirs reviews it — counting only messages one of the
 * Agents it would flag may hear (above its `heardFrom`: any of the owner's Agents for hearsay, the reviewer for the owner's
 * own). What is new is the judgement's, shared by the group; what is heard is each Agent's (listeners.ts `writeFlags` writes
 * a flag only above it).
 */
async function listenerQuestions(
  q: Queryable,
  rows: readonly { seq: string; sender_id: string; sender_kind: string }[],
  judged: number,
  listeners: readonly Listener[],
): Promise<Flaggable[]> {
  if (listeners.length === 0) return [];
  const all = rows.filter((r) => Number(r.seq) > judged && r.sender_kind !== "agent");
  if (all.length === 0) return [];
  const { rows: blocks } = await q.query<{ blocker_id: string; blocked_id: string }>(
    `select blocker_id, blocked_id from blocks
      where (blocker_id = any($1::uuid[]) and blocked_id = any($2::uuid[])) or (blocker_id = any($2::uuid[]) and blocked_id = any($1::uuid[]))`,
    [listeners.map((l) => l.ownerId), [...new Set(all.map((r) => r.sender_id))]],
  );
  const blocked = new Set(blocks.flatMap((b) => [`${b.blocker_id}|${b.blocked_id}`, `${b.blocked_id}|${b.blocker_id}`]));
  const out: Flaggable[] = [];
  for (const l of listeners) {
    // Nothing from before the listener's own (latest) join is asked about or flagged: the window may reach further back.
    const fresh = all.filter((r) => Number(r.seq) > l.joinedSeq);
    const anyHears = Math.min(...l.agentIds.map((id) => heardFromOf(l, id)));
    const others = fresh.filter((r) => Number(r.seq) > anyHears && r.sender_id !== l.ownerId && !blocked.has(`${l.ownerId}|${r.sender_id}`)).map((r) => Number(r.seq));
    if (others.length > 0) out.push({ key: hearsayKey(l), kind: "hearsay", listener: l, seqs: others });
    if (l.reviewerId === null) continue;
    const reviewerHears = heardFromOf(l, l.reviewerId);
    const own = fresh.filter((r) => Number(r.seq) > reviewerHears && r.sender_id === l.ownerId).map((r) => Number(r.seq));
    if (own.length > 0) out.push({ key: ownKey(l), kind: "own", listener: l, seqs: own });
  }
  return out;
}
