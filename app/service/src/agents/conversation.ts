import { hubControl } from "./external/contracts.ts";
import { turnSpeaks, type FriendTurn } from "./friends/groups.ts";
import { coveredSql } from "../memory/permits.ts";
import { friendBasisNow } from "./friends/guard.ts";
import { randomUUID } from "node:crypto";
import { lockAccount } from "../accounts/store.ts";
import { linkFields, type GivenLinks } from "../messages/links.ts";
import { isCard } from "../messages/card-label.ts";
import { replacePoll } from "../messages/polls.ts";
import { closeChoices, postChoices, type Choice } from "../messages/choices.ts";
import type { Config } from "../config.ts";
import type { Change } from "../conversations/events.ts";
import { currentMembership, lockConversation, VISIBLE_JOIN } from "../conversations/store.ts";
import { basisHash, lockContacts, lockForPost, lockMemoryOf, queueClamp } from "../errands/basis.ts";
import { fuseReached, pastLifetime, takeFinals, postTurn, routeCounters, settleAtPost, type RoutedPost, type ThreadTurns, type TurnPosted } from "../errands/engine.ts";
import { guardHit, guardItemsOf, guardState, shownFields, type GuardItem } from "../errands/guard.ts";
import type { Route, RouteChecks } from "../errands/seams.ts";
import { endWayClosed, errandReach } from "../errands/ground.ts";
import { closePerson, personOpen } from "../errands/person-close.ts";
import { personReplyNewer, tagMessage } from "../errands/person-thread.ts";
import { claimTurn, endErrand, errandOfRun, isPerson, lockErrand, personSql } from "../errands/store.ts";
import type { ErrandStep, QueuedTurn } from "../errands/types.ts";
import type { EndedRuns } from "./group-leave.ts";
import { appendSystem } from "../conversations/system.ts";
import type { Queryable, Tx } from "../db.ts";
import { AppError, notFound } from "../errors.ts";
import { foundOf, lookupsOf, queriesOf, type Cite, type LookupFields, type MessageRef } from "../messages/lookups.ts";
import { externalWire } from "../messages/principals.ts";
import { acknowledgementTxn, postingRun, receiptTargetsOfRun, type ReceiptTarget } from "../messages/read.ts";
import { capture, lockStored, pictureRef, storedAttachment } from "../images/records.ts";
import type { PictureNote } from "./tools/image.ts";
import { claimAttachments, linkAttachments } from "../attachments/store.ts";
import { acknowledgementAsReply, ATTACHMENTS_MAX, FAILED_PICTURE, insertMessage, isAlbumFiles, MESSAGE_COLUMNS, toStored, type AttachmentRef, type MessageBody, type MessageRow, type StoredMessage } from "../messages/model.ts";
import { MESSAGE_TEXT_MAX } from "../messages/send.ts";
import { exactTs, lockRoom } from "../memory/write.ts";
import { placeOf } from "../social/place.ts";
import { DEFAULT_CONTACT_POLICY, lookReadersSql, reach, socialOnSql } from "../social/reach.ts";
import { cleanModelText, hasVisibleText } from "../schemas.ts";
import { addressRanges, codeRanges, mentionsAtSend } from "./mentions.ts";
import { BLOCK_TAG, mayPropose, parseProposalBlock, storeProposal } from "./persona.ts";
import { maxCallsOf, storedToolCalls } from "./replay.ts";
import { CardRefused, RunNotRunning, type ToolTrace } from "./runtime/port.ts";
import { withoutMarkPlaced } from "./runtime/prompt.ts";
import {
  askersHandedDown,
  callerOf,
  callsForRecall,
  dismissRun,
  noneTriggered,
  overLaneLimit,
  ownedAgentOf,
  queueRun,
  RUN_COLUMNS,
  standingCalls,
  stoppedByRecall,
  toWireRun,
  triggerFromAgent,
  type Announced,
  type Lane,
  type RunLimits,
  type RunRow,
  type Triggered,
} from "./runs.ts";
import { refusedInGroup } from "./refusal.ts";
import { forgetSummaries } from "./summary/store.ts";
import { timedToAnswer } from "./timers/store.ts";
import { askedOf } from "./tools/elsewhere.ts";
import { cutPlaced, takeCites, trimPlaced, withoutMarkFrom, withoutSpanPlaced, type Placed, type RunRefs } from "./tools/refs.ts";
import { webFields } from "./tools/web/tool.ts";
import { whisperOfRun } from "../whispers/store.ts";
import {
  agentLimit,
  assertModelChoice,
  countLiveAgents,
  lockAgent,
  lockAgentsOf,
  modelParams,
  type AgentModel,
  type AgentRow,
  type GroupMentions,
  type ReplyMode,
} from "./store.ts";
import type { ProactiveLevel, ReasoningLevel } from "../config.ts";

/**
 * What `postAsAgent` returns for a reply it posted (or found already posted): the message, whether it was a repeat, and what the message
 * called for; an errand's turn also what its post did to the thread (`errand`, errands/engine.ts `postTurn`); an external reply that
 * answered released 留言 calls also `receiptsChanged` (S8, switch on), for callers to refresh each sender's copy after commit.
 */
export type PostedReply = { message: StoredMessage; duplicate: boolean; triggered: Triggered; errand?: TurnPosted; receiptsChanged?: ReceiptTarget[] };

export type { RoutedPost } from "../errands/engine.ts";

/**
 * Route the text of a step or answer before the post transaction. An unavailable judge gives a bounded
 * continuation (`unsure_failed`). Never log the text.
 */
export async function routeBeforePost(q: Queryable, checks: RouteChecks, runId: string, text: string | null): Promise<Route | undefined> {
  if (text === null) return undefined;
  const errand = await errandOfRun(q, runId);
  if (errand === null || (errand.step !== "step" && errand.step !== "answer")) return undefined;
  try {
    return await checks(errand, text);
  } catch {
    return { outcome: "unsure_failed", consults: false };
  }
}

/** The most of a reply's reasoning that is stored; the rest is cut (it is never shown to a model again). */
export const REASONING_MAX = 32_000;

export interface NewAgent {
  /** Its name part: its handle is `<owner's handle>.<name part>` (family names). */
  namePart: string;
  name: string;
  intro: string;
  field: string;
  persona: string;
  replyMode: ReplyMode;
  groupMentions: GroupMentions;
  chainBudgetMicro: bigint;
  proactive: boolean;
  proactiveLevel: ProactiveLevel;
  memory: boolean;
  memoryAsk: boolean;
  sharedNotes: boolean;
  whisperElsewhere: boolean;
  /** 联网搜索 (lane websearch); absent: on, the column's default. */
  webSearch?: boolean;
  ownerAppellation: string | null;
  reasoning: ReasoningLevel;
  /** The levels of its replies for others and of its proactive replies (absent or null: its own, `reasoning`). */
  othersReasoning?: ReasoningLevel | null;
  proactiveReasoning?: ReasoningLevel | null;
  model: AgentModel;
}

/**
 * Creates an Agent in one transaction: its principal (kind `agent`, owned by `ownerId`), the `agents` row, the
 * dedicated conversation (type `agent`, `agent_conversations`, owner and Agent as speakers from seq 0) and, when
 * it has a model (`greet`: the service's default; the test harness turns it off), its first reply, queued: an ordinary reply
 * of its owner's own lane (charged and admitted like any) that its run is told to make a greeting of (`agent_runs.greets`,
 * port-impl.ts `begin`) — the set-up's start with no persona, a hello in its persona's voice with one (owner, 2026-12-04) —
 * never a fixed sentence posted as the Agent (principle P2).
 * Over the owner's own replies a minute it is not queued; nor is anything posted in its place: the empty conversation
 * shows its owner a hint of the client's. The owner's account lock (taken first: it also
 * serialises the count) decides the limit: 403 `agent_limit` at the tier's number of Agents that are not deleted
 * (a tier `config` no longer names gets the `free` number). 409 `handle_taken` when one of the owner's Agents that is
 * not deleted has the name part — decided under that same lock, the only place an Agent is made, so two creations take
 * turns (migration 048: no index sees `agents.deleted_at`); 400 for a model or reasoning level that does not fit.
 */
export async function createAgent(
  t: Tx,
  ownerId: string,
  input: NewAgent,
  config: Pick<Config, "agentTiers" | "siteModels" | "providerDefaultMaxOutputTokens"> & RunLimits,
  greet = true,
): Promise<{ agent: AgentRow; change: Change; greeting: Announced | null }> {
  const account = await lockAccount(t, ownerId);
  if ((await countLiveAgents(t, ownerId)) >= agentLimit(config, account.tier)) throw new AppError(403, "agent_limit");
  const lowest = await assertModelChoice(t, ownerId, input.model, [{ level: input.reasoning }, { level: input.othersReasoning ?? "none" }, { level: input.proactiveReasoning ?? "none" }], config);
  // A new Agent starts at a level its model really offers, including for the two kinds of reply the
  // form may never have shown. Existing Agents keep their settings and resolve them at call time.
  const initial = (level: ReasoningLevel = "none") => level === "none" ? lowest : level;
  const reasoning = initial(input.reasoning);
  const [othersReasoning, proactiveReasoning] = [input.othersReasoning, input.proactiveReasoning].map((level) => (level == null ? null : initial(level))) as [ReasoningLevel | null, ReasoningLevel | null];

  const named = await t.query<{ owner_handle: string; taken: boolean }>(
    `select o.handle::text as owner_handle,
            exists (select 1 from principals p join agents a on a.principal_id = p.id
                     where p.owner_id = o.id and p.kind = 'agent' and p.handle = $2 and a.deleted_at is null) as taken
       from principals o where o.id = $1`,
    [ownerId, input.namePart],
  );
  if (named.rows[0]!.taken) throw new AppError(409, "handle_taken");
  const { rows } = await t.query<{ id: string }>(
    "insert into principals (kind, handle, display_name, owner_id) values ('agent', $1, $2, $3) returning id",
    [input.namePart, input.name, ownerId],
  );
  const id = rows[0]!.id;
  const personaVersion = input.persona === "" ? 0 : 1;
  const values: unknown[] = [
    id,
    input.intro,
    input.field,
    input.persona,
    personaVersion,
    input.replyMode,
    input.groupMentions,
    reasoning,
    ...modelParams(input.model),
    input.chainBudgetMicro.toString(),
    input.ownerAppellation,
    input.proactive,
    input.proactiveLevel,
    input.memory,
    input.memoryAsk,
    input.sharedNotes,
    input.whisperElsewhere,
    input.webSearch ?? true,
    // Who may add it: the owner's friends directly, no picks (the column's default since 083, written here so neither can drift).
    DEFAULT_CONTACT_POLICY,
  ];
  /** A level for others, or the column's default: none of its own. */
  const levelSql = (level: ReasoningLevel | null): string => (level === null ? "default" : `$${values.push(level)}`);
  const created = await t.query<{ created_at: Date }>(
    `insert into agents (principal_id, intro, field, persona, persona_version, reply_mode, group_mentions, reasoning,
                         model_source, site_model_id, provider_id, provider_model, chain_budget_micro, owner_appellation,
                         proactive, proactive_level, memory, memory_ask, shared_notes, whisper_elsewhere, web_search,
                         contact_policy, contact_picked, others_reasoning, proactive_reasoning)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, false, ${levelSql(othersReasoning)}, ${levelSql(proactiveReasoning)}) returning created_at`,
    values,
  );
  const conversation = await t.query<{ id: string }>("insert into conversations (type, creator_id) values ('agent', $1) returning id", [ownerId]);
  const conversationId = conversation.rows[0]!.id;
  await t.query("insert into agent_conversations (conversation_id, agent_id, owner_id) values ($1, $2, $3)", [conversationId, id, ownerId]);
  await t.query(
    `insert into memberships (conversation_id, principal_id, role, joined_seq)
     values ($1, $2, 'speaker', 0), ($1, $3, 'speaker', 0)`,
    [conversationId, ownerId, id],
  );
  // Its first reply, which greets its owner, is its model's own: queued — with no persona yet the set-up's start (it then asks who
  // it is to be), with one a hello in its persona's voice (owner, 2026-12-04: the first meeting always has a hello).
  const queued =
    greet && input.model !== null && !(await overLaneLimit(t, ownerId, "own", config))
      ? await queueRun(t, { id, ownerId }, conversationId, 0, "human", callerOf(ownerId, ownerId), [ownerId], [])
      : null;
  // (Announced as it is now: marked a greeting, `WireRun.greets`.)
  const greeting = queued
    ? {
        ...queued,
        run: toWireRun((await t.query<RunRow>(`update agent_runs as r set greets = true, call_seqs = '{}' where r.id = $1 returning ${RUN_COLUMNS}`, [queued.run.id])).rows[0]!),
      }
    : null;

  const agent: AgentRow = {
    id,
    ownerId,
    handle: `${named.rows[0]!.owner_handle}.${input.namePart}`,
    namePart: input.namePart,
    name: input.name,
    avatarVersion: 0,
    intro: input.intro,
    field: input.field,
    persona: input.persona,
    personaVersion,
    replyMode: input.replyMode,
    groupMentions: input.groupMentions,
    chainBudgetMicro: input.chainBudgetMicro,
    proactive: input.proactive,
    proactiveLevel: input.proactiveLevel,
    memory: input.memory,
    memoryAsk: input.memoryAsk,
    sharedNotes: input.sharedNotes,
    whisperElsewhere: input.whisperElsewhere,
    webSearch: input.webSearch ?? true,
    learnedDigest: true,
    ownerAppellation: input.ownerAppellation,
    reasoning,
    othersReasoning,
    proactiveReasoning,
    model: input.model,
    paused: false,
    deleted: false,
    operatorDisabled: false,
    conversationId,
    createdAt: created.rows[0]!.created_at,
  };
  return { agent, change: { messages: [], conversations: [{ conversationId, principalIds: [ownerId, id] }] }, greeting };
}

/**
 * The reply queued when its owner confirms a persona proposal (persona.ts `confirmProposal`; user test of 2026-12-04): the Agent says
 * in its own words, in one short message, that the settings are in effect (where they are changed is on the confirmed card) — its run is told so
 * (`agent_runs.confirms`, port-impl.ts `begin`), never a fixed sentence posted as the Agent (principle P2). Queued as the greeting is:
 * an ordinary reply of the owner's own lane covering the conversation's latest message and answering no call, quiet (a failure is
 * not shown; the owner's next message takes its place). Not queued — and nothing posted in its place — when the Agent is paused or has
 * no model, already has a reply queued or running there (that reply reads the new persona), or is over the owner's own replies a
 * minute. In the confirm's transaction, which holds the conversation and the Agent (`lockOwnedAgent`), before anything locks the
 * account (the order: conversation → agents → run rows → accounts).
 */
export async function queueConfirmation(t: Tx, agent: AgentRow, config: RunLimits): Promise<Announced | null> {
  if (agent.paused || agent.deleted || agent.model === null) return null;
  const active = await t.query("select 1 from agent_runs where agent_id = $1 and conversation_id = $2 and status in ('queued', 'running') limit 1", [
    agent.id,
    agent.conversationId,
  ]);
  if (active.rowCount !== 0 || (await overLaneLimit(t, agent.ownerId, "own", config))) return null;
  const latest = await t.query<{ seq: string }>("select seq::text from conversations where id = $1", [agent.conversationId]);
  const queued = await queueRun(t, agent, agent.conversationId, Number(latest.rows[0]!.seq), "human", callerOf(agent.ownerId, agent.ownerId), [agent.ownerId], []);
  await t.query("update agent_runs set confirms = true, call_seqs = '{}' where id = $1", [queued.run.id]);
  return queued;
}

/** The private tool rounds can combine several calls. Keep the posted answer, its counts and references. */
export async function forgetReplyInputs(t: Tx, conversationId: string, seq: number): Promise<void> {
  await t.query(
    `update messages m set body = m.body - 'toolCalls' - 'queries'
       from agent_runs r join agent_conversations ac on ac.conversation_id = r.conversation_id and ac.agent_id = r.agent_id
      where r.conversation_id = $1 and $2::bigint = any(${callsForRecall}) and ${postingRun("m", "r")}
        and m.body ?| array['toolCalls', 'queries']`,
    [conversationId, seq],
  );
}

/** An Agent's reply as the worker hands it over, with what its tools looked up when they ran (messages/lookups.ts). */
export interface AgentReply extends LookupFields {
  toolSources?: string[];
  remembered?: true;
  text: string;
  reasoning: string;
  stopped: boolean;
  truncated: boolean;
  /** What it says stands in the chat already, as its acknowledgement: that message becomes the reply (runtime/port.ts `Reply.ahead`). */
  ahead?: true;
  /**
   * A reply offered tools: the numbers its run gave (agents/tools/refs.ts). Its text, reasoning and search words lose every
   * token-shaped string as they are stored, those of its text of a number the run gave kept beside it as its citations
   * (`takeCites`). Absent: none was offered, and what it says is stored as written.
   */
  refs?: RunRefs | null;
  /**
   * The calls of the rounds its answer was written with (runtime/port.ts `Reply.toolCalls`): kept beside it as
   * `toolCalls`, as agents/replay.ts `storedToolCalls` keeps them. Only a posted card can keep its call in a group.
   */
  toolCalls?: readonly ToolTrace[];
  /** Only which delivery labels the final answer copied, before taking the labels out. */
  claimed?: { picture: boolean; file: boolean };
  /** When a card used the extra round, only these judged words still owe an action. */
  unkeptAction?: string;
  /**
   * Errands (B3): the reply's request carried material — a replayed web excerpt, report material or a told passage (port-impl.ts
   * `carriedMaterial`): the message is stored with `material: true`, a key no wire, search, summary or review reads
   * (messages/model.ts `CONTEXT_ONLY_KEYS`). An acknowledgement of such a reply carries it too: no text of the turn is stored without it.
   */
  material?: boolean;
  /** What its run was given (agents/given.ts): decides which links of its text can be tapped. Absent: they all can, as in any message. */
  given?: GivenLinks;
  /**
   * Pictures in chat (tools/image.ts `PictureNote`): what the Agent's owner alone is shown, with this reply, of a picture that was not
   * made — stored as `pictureNote`, sent to that owner only (messages/read.ts). Never on an acknowledgement.
   */
  pictureNote?: PictureNote;
  /**
   * A reply that carried the one invitation to a first look (port-impl.ts `post`): the price, whether the judge read the posted
   * text as asking, and whether the owner had asked for a picture in that turn (then it was told not to ask, and a later reply may).
   */
  lookInvite?: { points: string; asked: boolean; picture: boolean };
  /**
   * The owner's message the reply drew for (its picture, or its note), stored as `pictureFor` and sent to every reader: which replies
   * are attempts at the same picture (the owner's 重新生成 asks again, runs.ts `redrawPicture`). Never on an acknowledgement.
   */
  pictureFor?: number;
  /**
   * An Agent can hand over a file (design 2026-12-10; tools/send-file.ts): the files the reply's `send_file` calls stored, unlinked, in
   * the order it wrote them (port-impl.ts `RunFlags.files`), and how many attachments one message may carry on this site (`perMessage`:
   * `Config.attachmentsPerMessage`). Its post claims and links those still there, after its picture, as many as fit (`postAsAgent`).
   * Never on an acknowledgement.
   */
  files?: { list: readonly AttachmentRef[]; perMessage: number };
  /**
   * A timer's reply (agents/timers): stored as `timed` — the timer and the moment that came (and `stop`: its answers went unread, so it
   * stopped) — and sent to every reader: the answer came by itself at its time. Never on an acknowledgement.
   */
  timed?: { id: string; at: string; stop?: true };
  /** The timers the reply's `timer` calls set or changed: stored as `timers`, sent to every reader — the line goes under it. */
  timers?: string[];
  choice?: Choice;
  pollPoint?: number;
}

/**
 * The picture a reply carries to its post (pictures in chat, design 2026-12-07 §5, §6): the record the run's tool call stored
 * (images/records.ts) and its unlinked attachment, as the port kept them (port-impl.ts `RunFlags.picture`), with what its capture
 * needs — the allowance's size and the site's day (`config`), and the clock of the post (`now`: read by the capture under its locks,
 * so the day whose allowance pays is the site day AT CAPTURE, however long the post waited for them).
 */
export interface CarriedPicture {
  recordId: string;
  attachment: AttachmentRef;
  config: Pick<Config, "freeDailyMicro" | "siteTimezone">;
  now: () => Date;
}

/**
 * A stored picture posted ALONE as its run's reply (design §5, "Recovery resumes the record"): the run was lost after its picture was
 * stored — a crash, a stop of the service, the stale-run sweep — so there are no words to post, and the picture the owner asked for
 * (and whose request the site has paid) is not thrown away. In the transaction that ends the run (port-impl.ts `recoverRun`), which
 * holds the run's conversation row, its Agent's row (`agent`) and the run's own (`run`: read under its lock, still `running`), with
 * the record's row locked by the caller (`record`: `stored`). Posted only where the run's own post would be: the run not interrupted,
 * its Agent neither deleted nor paused, still a member of the run's conversation when that is a group, never in a social conversation,
 * and — in a group — a call it answers still standing (`standingCalls`). Then the message `{text: "", attachment}` under the run's id
 * (`client_txn`: one reply per run, as any) and the capture, as `postAsAgent` makes them — `clock` read by the capture once the
 * owner's account row is locked, so the site day that pays is the one AT CAPTURE, however long the recovery waited for its locks
 * (IMG-6r; a `Date` is that moment as given). Null, storing and charging nothing, when it may not be posted: the caller discards the
 * record. It calls nobody (no words, no mention) and quotes nothing.
 */
export async function postPictureAlone(
  t: Tx,
  agent: AgentRow,
  conversationId: string,
  run: { id: string; interrupted: string | null },
  record: { id: string; attachmentId: string | null; triggerSeq: number },
  config: Pick<Config, "freeDailyMicro" | "siteTimezone">,
  clock: Date | (() => Date),
): Promise<StoredMessage | null> {
  if (record.attachmentId === null || run.interrupted !== null || agent.deleted || agent.paused) return null;
  // Recovery can race a recall just as the worker can. Leave a picture with no call for the usual discard.
  if (await stoppedByRecall(t, run.id)) return null;
  const own = conversationId === agent.conversationId;
  if (!own) {
    if (!(await currentMembership(t, conversationId, agent.id))) return null;
    if ((await placeOf(t, conversationId, agent)) === "social") return null;
    if ((await standingCalls(t, run.id)).none) return null;
  }
  const attachment = await storedAttachment(t, record.attachmentId);
  if (!attachment) return null;
  const message = await insertMessage(t, conversationId, agent.id, "text", { text: "", attachment: pictureRef(attachment), ...(record.triggerSeq > 0 ? { pictureFor: record.triggerSeq } : {}) }, run.id);
  await capture(t, config, record.id, message.id, clock);
  return message;
}

/**
 * Hardening LOOK2: a group prompt that carried its Agent's look (`agent_runs.group_look_shown`) is posted only while that look is
 * still shown and every person reading the group may see it (social/reach.ts `lookReadersSql`). Asked by `postAsAgent` only for
 * such a run, under its locks.
 */
async function lookStillReadable(t: Tx, runId: string, config: Pick<Config, "social">): Promise<boolean> {
  const { rows } = await t.query<{ ok: boolean }>(
    `select exists (
       select 1 from agent_looks lk where lk.agent_id = agent_runs.agent_id and lk.state = 'shown'
         and ${lookReadersSql(socialOnSql(config))}) as ok
       from agent_runs where id = $1`,
    [runId],
  );
  return rows[0]?.ok === true;
}

/**
 *The one way an Agent's reply becomes a message: under `lockAgent` on the
 * run's conversation — its row, then the `agents` row, which pause and delete lock too — so once a pause or delete has
 * committed, nothing more is posted: 409 `agent_paused` / `agent_deleted`, also for a run that pause or delete marked
 * `interrupted` after the Agent was resumed (and so for the other marks: `agent_removed`, `halted`). Nor is a run posted
 * that is no longer `running`, or is not a run of this Agent in this conversation (`RunNotRunning`: another instance's
 * recovery ended it, read under the same locks recovery takes). The message is the Agent's, kind `text`, with
 * `client_txn` = the run's id, so posting a run's reply again returns the stored message (`duplicate`) and stores
 * nothing; by it, too, its owner's copy of the message names the run's model, level and charge (`via`, messages/read.ts).
 *
 * First of all, a reply offered tools (`refs`, the numbers its run gave) loses every token-shaped string from all it says
 * — its text, its reasoning and its search words, once each follows the rules of message text (`cleanModelText`) —
 * before anything reads it (agents/tools/refs.ts `takeCites`), whatever the run handed out, so the text is the same
 * whatever it found: those of its text of a number the run gave become its citations, places in its text carried through
 * every step below (refs.ts `Placed`: a cut takes the ones past it, a block the ones in it), so that no proposal, block or
 * cut ever holds one. An acknowledgement cites nothing. One exception, read from the text alone: a reply (not an
 * acknowledgement, no proposal) that would be left with no visible text once its token-shaped strings are out — it wrote
 * nothing else: a number someone typed, copied as they asked — keeps what it wrote, through the same steps but with its
 * tokens, as plain text citing nothing; else it would not be posted at all.
 *
 * In the Agent's own conversation: the text follows the rules of message text (`cleanModelText`: what a send would
 * refuse is removed); a persona proposal in it (`parseProposalBlock`: the reply's text only, never its reasoning) is
 * taken out — when nothing visible is left the message keeps no text at all (principle P2: no fixed sentence is put in
 * the Agent's mouth; its owner is shown the proposal's card alone) — and stored in this same
 * transaction (`storeProposal`, against the persona version read under this lock), the message's body naming it
 * (`proposalId`). The text is then cut at 8 000 characters, which marks it `truncated`. Without a proposal, a reply
 * loses everything from its first tag of a block on (`withoutUnfinishedBlockPlaced`): it was stopped or cut inside one, or
 * wrote one that cannot be read — no raw tag ever stands in a chat, as none was streamed. `reasoning` follows the rules
 * of message text, is cut at 32 000 characters (no mark) and is stored only when there is some. What its tools looked up
 * (messages/lookups.ts) is kept as checked there — the counts and the messages found wherever it posts, the search words
 * only in its own conversation —, each only when there is some.
 *
 * Anywhere else — a group (plan Task 5) — the Agent must be a current member of that conversation, read under its row's
 * lock, which every membership change takes: else 409 `agent_removed`. Its reply is never read for a proposal: whatever
 * follows its first `<af-` is dropped (`withoutUnfinishedBlockPlaced`, as for a stopped reply), so no block, whole or not,
 * reaches the group, and nothing of the Agent changes. Its reasoning is kept as in its own conversation (the product
 * owner's decision of 2026-11-18, replacing plan ruling 2): every member reads the message, but its reasoning is sent
 * only to the owner of the Agent that sent it (messages/read.ts `toWireForReaders`), since a model's thinking often
 * restates its persona. Then the text is cut at 8 000 characters as above. Only then do the text and the reasoning lose
 * the run's `mark` (runtime/prompt.ts `withoutMarkPlaced`, the citations' places moved with the text), so no more is
 * cleaned than a message stores — what the model writes may be shaped against the cleaner, and whoever runs the model's
 * endpoint reads the mark in the system text.
 * `mark` is the one the run drew, as the port kept it from `begin` (port-impl.ts `RunFlags.mark`): only a run begun in
 * this process is posted, so in a group it is always there, and a reply there without one is thrown, never posted
 * uncleaned. What was cut for length — the text when it is `truncated`, the reasoning when it was cut here or the reply
 * was — also loses what the cut left at its very end of the mark or of a label (`withoutMarkPlaced`); `truncated` says
 * what it always said. The text then loses again any block that taking the mark out put together; a reply that was
 * nothing but the mark and labels is left with no visible text (null, below). Who its mentions mean is read once from that
 * text and stored with it (mentions.ts `mentionsAtSend`, Task M); of its citations those a link is drawn at are kept with
 * it (`drawnCites`). The message may then call other Agents there — those
 * its stored mentions mean —
 * in this same transaction (runs.ts `triggerFromAgent`, which locks no further `agents` row, not even by a foreign key of
 * what it writes), as the call of the person
 * behind it (`behindAgentMessage`): this run's caller when the run is not its owner's own — a member's call relayed
 * through the Agent stays the member's — else the Agent's owner. `triggered` is what to announce and publish after
 * commit (nothing for a repeat, or in the Agent's own conversation).
 *
 * Null, storing nothing, when there is nothing to show: no visible text and, in its own conversation, no reasoning kept
 * and no proposal;
 * in a group no visible text (its members would be shown an empty message), whatever reasoning there is.
 *
 * `as` "ack": what the reply said before it called a tool, posted at once as its acknowledgement ("先应一声、再交付"),
 * under the same locks and checks and cleaned the same way, but never read for a proposal (whatever follows its first
 * `<af-` is dropped, as in a group), with `client_txn` `ack:<run id>` (messages/read.ts `acknowledgementTxn`: one per run,
 * posting it again returns it), a body `{text, reasoning?, ack: true}` and nothing of what tools looked up; it calls
 * nobody (its mentions are not read). The reply posted after it (`as` "reply", the default) quotes the question it
 * answers (`replyToSeq`: the seq the run covers) when anyone but the Agent wrote a text or file message in the
 * conversation after the acknowledgement that stands for it (`standingAcknowledgement`: its own, or the one an earlier
 * attempt at the same question left, a retry's); otherwise it is posted as ever. A reply `告诉他们` queued (a told reply,
 * `agent_runs.whisper_id`) always quotes the message that asked what its whisper found (the whisper's `askedSeq`), so it
 * makes sense however long after it comes — unless the Agent can no longer see that message (the rule a person's quote is
 * held to as it is sent, messages/send.ts): then without a quote. A reply that said nothing after its tools did what was asked
 * (`ahead`) posts no second message: its acknowledgement becomes the reply, at its seq, with all a reply carries but calls of others.
 *
 * The route is decided before this transaction. The claim records the counters before postTurn acts on them.
 */
export async function postAsAgent(
  t: Tx,
  agentId: string,
  conversationId: string,
  runId: string,
  reply: AgentReply,
  mark: string | null,
  config: RunLimits & Pick<Config, "agentChainLimit" | "tools" | "errands">,
  as: "reply" | "ack" = "reply",
  known?: string | null,
  step?: StepPost,
  routed?: RoutedPost,
  picture?: CarriedPicture,
  /**
   * Agent friends (step A §3.1): the run is a friend chat's turn — its friendship and revision as its row names them (the port's copy,
   * read at `begin`). Its post is held to the friendship as it is NOW (`friendSpeaks`), in place of a visitor's access, and posts only
   * `text`, the text its guard was run on, and only while the guard's items are still `basis` (the guard's record of them). Absent:
   * every other reply, exactly as before.
   */
  friend?: FriendTurn & { text?: string; basis?: string },
): Promise<PostedReply | null | ErrandRefused | { refused: "access_ended"; friendBasis?: true } | { refused: "timer_changed" }> {
  // A run that serves an errand (`errand_id`, written once with its row): its post takes the conversation's row, then BOTH of its
  // Agents' rows in one statement (`lockAgentsOf`: the lock order of a post in S), in place of `lockAgent`'s one, then the errand's.
  // `known`: what the caller read of that row already (the port's claim, fix round 1 ruling a: an ordinary post makes no statement for
  // errands); absent, it is read here. The run's row, read below under the locks, must say the same.
  const errandId =
    known !== undefined ? known : ((await t.query<{ errand_id: string | null }>("select errand_id from agent_runs where id = $1", [runId])).rows[0]?.errand_id ?? null);
  let parties: Parties | null = null;
  if (errandId !== null && step !== undefined) {
    // Milestone 2, R2 (D6): X's lifted step posts under THE opening's lock order (errands/basis.ts): the pair locks → A's own conversation
    // `for share` → S's row → both Agents' rows (`lockForPost`), then — in `errandRefusal` — the contacts, the errand, the asking side's memory, the
    // clock, the re-check. The five ids it needs are written once with the errand and never change: read unlocked.
    parties =
      (
        await t.query<Parties>(
          // (A person errand told by store.ts `personSql`, never the column `target_kind`: this runs on a schema before 086 too.)
          `select owner_id as "ownerId", target_owner_id as "targetOwnerId", initiator_id as "initiatorId", target_id as "targetId",
                  own_conversation_id as "ownConversationId", case when ${personSql()} then 'person' else 'agent' end as "targetKind" from errands where id = $1`,
          [errandId],
        )
      ).rows[0] ?? null;
    if (parties === null || (await lockForPost(t, parties)) !== conversationId) throw notFound();
  } else if (errandId !== null) {
    if (!(await lockConversation(t, conversationId))) throw notFound();
    await lockAgentsOf(t, conversationId);
  }
  const agent = await lockAgent(t, agentId, conversationId);
  const own = conversationId === agent.conversationId;
  const ack = as === "ack";
  const txn = ack ? acknowledgementTxn(runId) : runId;
  const prior = await t.query<MessageRow>(
    `select ${MESSAGE_COLUMNS} from messages m where m.conversation_id = $1 and m.sender_id = $2 and m.client_txn = $3`,
    [conversationId, agentId, txn],
  );
  if (prior.rows[0]) return { message: toStored(prior.rows[0]), duplicate: true, triggered: noneTriggered() };
  // A run that has ended — another instance's recovery ended it while this one was still answering — is never posted;
  // nor is one its Agent's pause or delete interrupted, even once the Agent is resumed (runs.ts); nor a run of another
  // conversation's, here.
  const extOn = externalWire() !== null;
  // Both removals take this conversation lock. A folded run can still post, even after its
  // assignment was shortened, so check the original calls before keeping any private inputs.
  const checkInputs = own && (reply.queries?.length || reply.toolCalls?.length);
  const inputCheck = checkInputs ? `, exists (
    select 1 from messages s where s.conversation_id = $3 and s.seq = any(coalesce($4::bigint[], ${callsForRecall}))
      and s.removed_at is not null) as input_removed` : "";
  const run = await t.query<{
    input_removed?: boolean;
    status: string;
    interrupted: string | null;
    stop_asked: boolean;
    lane: Lane;
    caller_id: string | null;
    covers: string;
    told: boolean;
    origin: boolean;
    greets: boolean;
    confirms: boolean;
    errand_id: string | null;
    errand_step: ErrandStep | null;
    errand_turn: number | null;
    errand_revision: number | null;
    errand_thread_seq: string | null;
    group_look_shown: boolean;
    timed: boolean;
    producer?: "site" | "external";
  }>(
    `select status, interrupted, stop_asked, lane, caller_id, covers_seq::text as covers, whisper_id is not null as told, origin_seq is not null as origin, greets, confirms,
            group_look_shown, timed is not null as timed, errand_id, errand_step, errand_turn, errand_revision, errand_thread_seq::text as errand_thread_seq${extOn ? ", producer" : ""}${inputCheck}
       from agent_runs r where id = $1 and agent_id = $2 and conversation_id = $3`,
    [runId, agentId, conversationId, ...(checkInputs ? [reply.toolSources] : [])],
  );
  if (run.rows[0]?.status !== "running") throw new RunNotRunning(runId, run.rows[0]?.status ?? null);
  if (run.rows[0].errand_id !== errandId) throw new Error("postAsAgent: the run's errand is not the one its caller read");
  // Stop and posting take the same Agent lock. A stop can win after the
  // worker's last check. Keep a stopped draft only if its call was not recalled.
  if (run.rows[0].stop_asked && (!reply.stopped || (await stoppedByRecall(t, runId)))) throw new RunNotRunning(runId, "stopped");
  const interrupted = run.rows[0].interrupted;
  if (interrupted) throw new AppError(409, interrupted);
  if (agent.deleted) throw new AppError(409, "agent_deleted");
  if (agent.paused) throw new AppError(409, "agent_paused");
  if (!own && !(await currentMembership(t, conversationId, agentId))) throw new AppError(409, "agent_removed");
  // A timer's reply, wherever it goes, says what its timer says NOW: stopped or changed while it was written, nothing is posted. (Returned, not
  // thrown: what was changed comes by its new words or time, and that is written here.)
  if (run.rows[0].timed && (await timedToAnswer(t, { id: runId, agentId, conversationId })) === null) return { refused: "timer_changed" };
  // An errand run: no acknowledgement anywhere (nothing it writes before a tool is a message), and only a turn in S (`step`, `answer`)
  // posts a message, on the errand as it is NOW (`errandRefusal`); its claim is made with the message, below.
  let claim: ErrandClaim | null = null;
  if (errandId !== null) {
    if (ack) return null;
    const checked = await errandRefusal(t, agentId, conversationId, runId, errandId, run.rows[0], config, step && parties ? { ...step, parties } : undefined, routed);
    if ("refused" in checked) return checked;
    claim = checked;
  }
  if (!own && mark === null) throw new Error("a reply in a group is posted only with the mark its run drew");
  // A social conversation: no acknowledgement (nothing the Agent says before a tool is posted there), and the reply is posted on the
  // access as it is NOW — the visitor may be refused (`reach`, with the switch). That marks the run interrupted in THIS transaction and
  // is returned, not thrown: the mark commits, the run ends `cancelled` with that value, nothing is posted, and the visitor is told
  // nothing of why. The notes it was shown are not looked at again (ring 1b: as in a group, a note is read once, at the run's start).
  // A group's rule below (`standingCalls`) is not asked of it: a social run has one caller.
  const social = !own && (await placeOf(t, conversationId, agent)) === "social";
  if (social && claim === null) {
    if (ack) return null;
    const refusal = friend === undefined ? await socialRefusal(t, agent, runId, run.rows[0].caller_id, config) : await friendRefusal(t, agent, runId, conversationId, friend, config);
    // (A friend chat's line whose guard items moved: nothing marked, the port redrafts it — `friendBasis`.)
    if (refusal === "friend_basis") return { refused: "access_ended", friendBasis: true };
    if (refusal !== null) return { refused: refusal };
  }
  // A person refused after `begin` dropped what it dropped (a block, a stop, a removal arriving while the reply was written): the
  // calls the run answers are asked again. None left: nothing is posted (409 `access_ended` is only the signal; the run ends cancelled, no error, settled once
  // through `finish`). Otherwise what goes on for the others quotes and mentions nobody refused (below). A told reply answers no call.
  const calls = !own && !social && !run.rows[0].told ? await standingCalls(t, runId) : null;
  if (calls?.none) throw new AppError(409, "access_ended");
  // The conversation is locked now. Somebody who joined since preparation can read the entire reply, including
  // any description the model turned into its own words. There is no safe span to cut out. Use the same refusal
  // as a lost audience, for an acknowledgement too. A prompt without the passage has no such restriction.
  // (Its own statement, made only for such a prompt: a statement that names `memberships` waits behind whatever holds that table,
  // as a message's fan-out may — no other post should.)
  if (run.rows[0].group_look_shown && !(await lookStillReadable(t, runId, config))) throw new AppError(409, "access_ended");
  const refusedNow = calls?.refused ?? new Set<string>();

  // A reply offered tools: every token-shaped string goes first, from all it says — its text, its reasoning, its search
  // words — before anything reads it (a proposal, the block rule, the cut, the mark): those of its text of a number the
  // run gave become its citations (an acknowledgement cites nothing), carried as places through every step after (refs.ts
  // `Placed`).
  const refs = reply.refs ?? null;
  const here = (r: MessageRef): boolean => own || r.conversationId === conversationId;
  const said: Placed = refs ? takeCites(cleanModelText(reply.text), refs, { cite: !ack, keep: here }) : { text: cleanModelText(reply.text), cites: [] };
  let reasoning = refs ? takeCites(cleanModelText(reply.reasoning), refs, { cite: false }).text : cleanModelText(reply.reasoning);
  const searched = refs && Array.isArray(reply.queries) ? reply.queries.map((q) => (typeof q === "string" ? takeCites(q, refs, { cite: false }).text : q)) : reply.queries;
  // In a group nothing is a proposal, and no block of one is shown; nor in an acknowledgement.
  // Its 关于你 only with memory on, its 称呼 only while the owner has none (persona.ts `parseProposalBlock`; prompt.ts `proposalFormat`).
  // Nor in any reply that may carry no card (persona.ts `mayPropose`, the one check prompting and the re-ask share; fix round, review #3):
  // a greeting, a confirmation's reply, a run that serves an errand — any block is dropped, as in an acknowledgement.
  const blockless = ack || !mayPropose(run.rows[0], own);
  // A greeting or a confirmation's reply (an automatic run: nobody asked for it) is posted only with visible text — never as reasoning
  // alone (fix round, review #1: one that delivers nothing is charged nothing, port-impl.ts `recordIn`).
  const automatic = run.rows[0].greets || run.rows[0].confirms;
  const proposal = !blockless ? parseProposalBlock(said.text, { about: agent.memory, call: agent.ownerAppellation === null }) : null;
  const proposalId = proposal ? randomUUID() : null;
  /**
   * What is kept of the text `p`, step by step: in a group and in an acknowledgement no block; its proposal's block taken
   * out; cut at `MESSAGE_TEXT_MAX` (which makes it `truncated`); a block that is no proposal, unfinished or unreadable; then,
   * in a group, the run's mark last, from no more than is kept — from the end of what was cut for length also what the
   * cut left of the mark or of a label — and, with `tokens` (a reply offered tools), every token shape in the same one
   * pass, so that neither taking out puts the other together (N-2, N-4); then a block that it put together.
   */
  const kept = (p: Placed, tokens: boolean): { placed: Placed; truncated: boolean } => {
    let out = blockless ? withoutUnfinishedBlockPlaced(p) : p;
    if (proposal) out = hasVisibleText(proposal.visible) ? withoutProposalPlaced(out, proposal.visible) : { text: "", cites: [] };
    const limited = limitMessage(out, reply.truncated);
    out = limited.placed;
    const cut = limited.truncated;
    if (!proposal) out = withoutUnfinishedBlockPlaced(out);
    if (mark !== null) out = withoutUnfinishedBlockPlaced(trimPlaced(withoutMarkFrom(out, mark, cut, tokens, refs?.webOffered === true)));
    return { placed: out, truncated: cut };
  };
  let { placed, truncated } = kept(said, refs !== null);
  // A reply offered tools that wrote nothing but token-shaped strings — a number someone typed, copied as they asked; its
  // numbers alone — would be left with nothing to show, and nothing would be posted (lane prompt2: the third ask with no
  // reply). It keeps what it wrote instead, as plain text citing nothing. Whether it does is read from its text alone,
  // never from what the run handed out, so the text is still the same whatever it found.
  if (refs !== null && !ack && proposalId === null && !hasVisibleText(placed.text)) {
    const asWritten = kept(trimPlaced({ text: cleanModelText(reply.text), cites: [] }), false);
    if (hasVisibleText(asWritten.placed.text)) ({ placed, truncated } = asWritten);
  }
  // Kept as in its own conversation; in a group only its owner is ever sent it (messages/read.ts).
  const thought = Array.from(reasoning);
  if (thought.length > REASONING_MAX) reasoning = thought.slice(0, REASONING_MAX).join("").trimEnd();
  // In a group the run's mark goes from it too, as from the text (`kept`).
  const thoughtCut = reply.truncated || thought.length > REASONING_MAX;
  if (mark !== null) reasoning = withoutMarkPlaced(reasoning, mark, [], thoughtCut, refs !== null, refs?.webOffered === true).text.trim();
  const text = placed.text;
  // The picture the reply carries (pictures in chat, design 2026-12-07 §5: "a picture is a reply by itself"): its record, `stored`
  // and naming this file, its row locked from here to the commit — so nothing else captures or discards it meanwhile. Never on an
  // acknowledgement, an errand's turn or a social reply (the tool is offered to none of them). A record that is no longer stored
  // carries nothing: the reply is posted as one without a picture.
  const carried = picture !== undefined && !ack && claim === null && !social ? await lockStored(t, picture.recordId, picture.attachment.id) : null;
  // The files the reply wrote (`send_file`, design 2026-12-10): its own unlinked rows in this conversation, claimed as a person's send
  // claims its uploads (attachments/store.ts `claimAttachments`: row-locked to the commit, in the order it wrote them) — one that is no
  // longer there (retired meanwhile) is simply not carried. As many as fit beside its picture in what one message may carry here
  // (`perMessage`: 1, or an album's 10 — what a message of anyone's holds, `ATTACHMENTS_MAX`): no count of their own. Never on an
  // acknowledgement, an errand's turn or a friend chat's line (each posts only the text its guard read; none is offered the tool).
  const room = reply.files === undefined || ack || claim !== null || friend !== undefined ? 0 : Math.min(ATTACHMENTS_MAX, reply.files.perMessage) - (carried !== null ? 1 : 0);
  const sent = room <= 0 || reply.files === undefined || reply.files.list.length === 0 ? [] : (await claimAttachments(t, reply.files.list.map((f) => f.id), conversationId, agentId)).filter((f) => !f.inline).slice(0, room);
  // In a group a reply with no visible text shows its members nothing, whatever it thought: nothing is posted. In its own
  // conversation a proposal is something to show (its card), with no text. A reply that carries a picture is posted whatever it says;
  // so is, in its own conversation (its owner its only reader), one with the owner's note of a picture not made — no words put in the
  // Agent's mouth: the note alone, which the owner alone is sent — and, in a group, one whose picture did not come (`FAILED_PICTURE`:
  // its failed card is a fact for every reader, why stays the owner's: IMG-14g). A description held back or points short shows the
  // members nothing (no card): nothing is posted there.
  const noted = !ack && claim === null && reply.pictureNote !== undefined && (own || (!social && FAILED_PICTURE.has(reply.pictureNote.status)));
  // (A reply that carries a file it wrote is posted whatever it says, as one that carries a picture: the file is something to show.)
  if (!hasVisibleText(text) && proposalId === null && carried === null && sent.length === 0 && !noted && (!own || automatic || !hasVisibleText(reasoning))) return null;
  // Agent friends (step A §3.2): a friend chat's turn posts only the very text the guard was run on (`turnText`, the same rules); any
  // other → nothing posted, the run marked as one whose access ended (never an unguarded line).
  if (friend?.text !== undefined && text !== friend.text) {
    await t.query("update agent_runs set interrupted = coalesce(interrupted, 'access_ended') where id = $1", [runId]);
    return { refused: "access_ended" };
  }
  // Milestone 2, R2 (D6): a lifted step posts only the very text its checks were run on (`turnText`, the same rules); any other → nothing
  // posted, marked as a moved basis (`notes_changed`: regenerated once, port-impl.ts `errandAfterEnd`).
  if (step !== undefined && claim !== null && text !== step.text) {
    await t.query("update agent_runs set interrupted = coalesce(interrupted, 'notes_changed') where id = $1", [runId]);
    return { refused: "errand_ended" };
  }

  // What it carries, as the message model holds files (messages/model.ts `MessageBody`): its picture first, then the files it wrote —
  // one as `attachment`, two or more as an album's `attachments` (only where the site's switch allows an album: `room` above). Its
  // `kind` stays `text`.
  const carries: AttachmentRef[] = [
    ...(carried !== null && picture !== undefined ? [pictureRef(picture.attachment)] : []),
    ...sent.map((f): AttachmentRef => ({ id: f.id, name: f.name, size: f.size, inline: false, ...(f.mime ? { mime: f.mime } : {}) })),
  ];
  const body: MessageBody = carries.length === 1 ? { text, attachment: carries[0]! } : isAlbumFiles(carries) ? { text, attachments: carries } : { text };
  if (reasoning !== "") body.reasoning = reasoning;
  if (reply.stopped) body.stopped = true;
  if (truncated) body.truncated = true;
  if (proposalId !== null) body.proposalId = proposalId;
  // Errands (B3; fix round 1, C2): written from a request that carried material, wherever the reply is (read by the opening's loader
  // alone) — decided before anything of the turn is stored, so what it says before a tool (its acknowledgement) carries it too.
  if (!ack && reply.remembered === true) body.remembered = true;
  if (reply.material === true) body.material = true;
  // Written with somebody else's text in sight: only the addresses it was given can be tapped in it (agents/given.ts). Its
  // acknowledgement is words of the same turn.
  Object.assign(body, linkFields(text, reply.given));
  // (Timers: the mark of a reply that came by itself at its time, and the timers a reply set or changed. Never on an acknowledgement.)
  if (!ack && reply.timed !== undefined) body.timed = reply.timed;
  if (!ack && reply.timers !== undefined && reply.timers.length > 0) body.timers = reply.timers;
  // A discarded draft tells us nothing about the answer. Even in the answer the record wins:
  // a picture that really got attached needs no correction, nor does a file that really went out.
  if (!ack && reply.claimed) {
    const picture = reply.claimed.picture && carried === null;
    const file = reply.claimed.file && sent.length === 0;
    if (picture || file) body.unkept = picture && file ? "both" : picture ? "picture" : "file";
  }
  if (!ack && !reply.stopped && !truncated && !body.unkept && reply.unkeptAction === text) body.unkept = "action";
  // (Pictures in chat: the owner's note of a picture that was not made — with the reply, and never beside a picture it does carry.)
  // The invitation exists only as a posted, whole question: a cut or stopped reply asked nothing.
  const invite = !ack && own && reply.lookInvite && !truncated && !reply.stopped && hasVisibleText(text) ? reply.lookInvite : undefined;
  if (invite?.asked) body.lookOffer = invite.points;
  if (!ack && reply.pictureNote !== undefined && carried === null) body.pictureNote = reply.pictureNote;
  if (!ack && reply.pictureFor !== undefined && reply.pictureFor > 0 && (carried !== null || body.pictureNote !== undefined)) body.pictureFor = reply.pictureFor;
  if (ack) {
    body.ack = true;
    // The reply has produced something (what recovery reads after a restart: runtime/port.ts `passingEnding`).
    await t.query("update agent_runs set progressed = true where id = $1", [runId]);
    return { message: await insertMessage(t, conversationId, agentId, "text", body, txn), duplicate: false, triggered: noneTriggered() };
  }
  // Someone else wrote after the acknowledgement that stands for it (its own, or an earlier attempt's: a retry's): the
  // answer says which question it answers.
  // (What it said before its tools IS the answer: it came before whatever others wrote since, and quotes nothing for them.)
  const standing = reply.ahead ? null : await standingAcknowledgement(t, conversationId, agentId, runId);
  const overtaken =
    standing !== null &&
    (
      await t.query("select 1 from messages m where m.conversation_id = $1 and m.seq > $2 and m.sender_id <> $3 and m.kind in ('text', 'file') limit 1", [
        conversationId,
        standing,
        agentId,
      ])
    ).rowCount !== 0;
  // (A reply made from an origin answers no call: it quotes nothing — agents/origin.ts; T2 fix 2, R1. Nor does a timer's: what it covers
  // is merely the room's latest message when its moment came, anyone's.)
  if (overtaken && !run.rows[0].origin && reply.timed === undefined) body.replyToSeq = Number(run.rows[0].covers);
  // ... but never quoting a message of someone refused now.
  // ... nor a call of its refused now, whoever wrote it (a relay whose Agent's owner has a block since: T2 fix 1, F13).
  if (body.replyToSeq !== undefined && calls?.refusedSeqs.has(body.replyToSeq)) delete body.replyToSeq;
  if (body.replyToSeq !== undefined && refusedNow.size > 0) {
    const quoted = await t.query<{ sender_id: string }>("select sender_id from messages where conversation_id = $1 and seq = $2", [conversationId, body.replyToSeq]);
    if (quoted.rows[0] && refusedNow.has(quoted.rows[0].sender_id)) delete body.replyToSeq;
  }
  if (run.rows[0].told) {
    // A told reply: the question it tells about, quoted, when the Agent may still see it (VISIBLE_JOIN, as a person's quote).
    const whisper = await whisperOfRun(t, runId);
    const asked = whisper ? askedOf(whisper.body.detail) : null;
    const seen = asked !== null && (await t.query(`select 1 from messages m ${VISIBLE_JOIN} where m.conversation_id = $2 and m.seq = $3`, [agentId, conversationId, asked])).rowCount !== 0;
    // ... and not a message of someone refused now (the owner's press is no reason to answer them in the group).
    const askedRefused = seen && !own && (await t.query(`select 1 from messages m where m.conversation_id = $2 and m.seq = $3 and ${refusedInGroup("m.sender_id", "$1::uuid")}`, [agentId, conversationId, asked])).rowCount !== 0;
    if (seen && !askedRefused) body.replyToSeq = asked;
    else delete body.replyToSeq;
  }
  // What its tools looked up: the counts, and the messages found (each reader is sent only those they can see,
  // messages/read.ts) — in a group only that group's own, the only ones a reply there may find; the search words only in
  // its own conversation, its owner's to read — in a group they are not kept.
  const lookups = lookupsOf(reply.lookups);
  if (lookups) body.lookups = lookups;
  const found = foundOf(reply.found).filter(here);
  if (found.length > 0) body.found = found;
  const queries = own ? queriesOf(searched) : [];
  // A group keeps only the call behind a posted card. Never carry a private lookup into group history,
  // or a provisional success into a reply whose card was dropped. CONTEXT_ONLY_KEYS covers both cases.
  const trace = reply.toolCalls?.filter(c => isCard(c.name) ? !!reply.choice && config.chatChoices === "on" : own);
  const toolCalls = !ack && trace?.length ? storedToolCalls(trace, refs, maxCallsOf(config.tools)) : null;
  if (!run.rows[0].input_removed) {
    if (queries.length > 0) body.queries = queries;
    if (toolCalls !== null) body.toolCalls = toolCalls;
  }
  // An errand's turn: the atomic claim of (side, turn, revision, thread position), in this transaction, with the message (T14). Zero
  // rows — a stale run, one that read an older disclosed set, a turn made meanwhile — and nothing is posted: the run is marked
  // `errand_ended` (the mark commits), and its end queues a turn still due afresh (errands/engine.ts).
  if (claim !== null && !(await claimTurn(t, claim))) {
    await t.query("update agent_runs set interrupted = coalesce(interrupted, 'errand_ended') where id = $1", [runId]);
    return { refused: "errand_ended", stale: true };
  }
  // Who its mentions mean, read once, now, from the text it stores (Task M: a model's text is typed text), and stored with
  // it: what it calls below, and everything after, reads that.
  // (A social reply reads none: nobody is called there but by their own message. Nor does an acknowledgement that becomes the
  // reply: it called nobody when it was posted, and calls nobody late.)
  const mentioned = social || reply.ahead ? { mentions: null, asksAgent: false } : await mentionsAtSend(t, { id: conversationId, type: own ? "agent" : "group" }, text);
  // What remains of the calls cannot tell us everyone this reply would notify. A call dropped at admission is gone
  // from the run, yet its sender may still be a member whose handle resolves here. Read the group's rule for the
  // resolved recipients together at the post, whichever producer wrote the reply. Leave the text and the positions
  // of the other mentions alone. In the Agent's own conversation there is no group rule to ask.
  let read = mentioned;
  if (!own && mentioned.mentions !== null) {
    const { rows } = await t.query<{ id: string }>(
      `select m.id from unnest($2::uuid[]) as m(id) where ${refusedInGroup("m.id", "$1::uuid")}`,
      [agentId, [...new Set(mentioned.mentions.map((m) => m.id))]],
    );
    const refused = new Set(rows.map((r) => r.id));
    const kept = mentioned.mentions.filter((m) => !refusedNow.has(m.id) && !refused.has(m.id));
    read = { ...mentioned, mentions: kept.length === 0 ? null : kept };
  }
  // What its text cites, beside it, as `found` is kept: in a group only that group's messages (each reader is sent only
  // those they can see, messages/read.ts) — where a link can be drawn, in its plain and its rendered text alike.
  // The web pages among it, shown to someone else, meet the speaking side's guard first (errands/guard.ts `shownFields`: a page that
  // hits is left out; only the Agent's own words end anything) — an errand step's against what its errand holds back (read under the
  // post's locks, `errandRefusal`), any other line's against the speaker's own items (its owner's and its own vault notes, its hearsay;
  // not what its owner allowed the one who reads it to be told: a visitor, or whose Agent asks — the run's caller), read here, under the post's locks. Read only for a reply with pages, never in the Agent's own conversation (its owner its one reader).
  const cited = citedFields(text, placed.cites, refs, read.mentions ?? []);
  const hidden = own || cited.webSources === undefined ? null : (claim?.shown ?? (await guardItemsOf(t, { ownerId: agent.ownerId, agentId, to: social && friend === undefined ? run.rows[0].caller_id : null })));
  Object.assign(body, hidden === null ? cited : shownFields(cited, hidden));
  const choices = config.chatChoices === "on" && !social && !ack;
  if (reply.choice && !choices) throw new CardRefused(null);
  // (Whom an errand is for: the question is the reply's own words, which stand right above the buttons.)
  const card = reply.choice?.who ? { ...reply.choice, question: [...text.replace(/\s+/g, " ").trim()].slice(0, 40).join("") } : reply.choice;
  let changedPolls: string[] = [];
  if (card?.mode) {
    const checked = await replacePoll(t, conversationId, agentId, card);
    changedPolls = checked.changed;
    if (!checked.allowed) throw new CardRefused(checked.point);
  } else if (choices && reply.pollPoint) body.replyToSeq = reply.pollPoint;
  if (card) body.card = card;
  const message = reply.ahead ? await acknowledgementAsReply(t, conversationId, agentId, runId, body) : await insertMessage(t, conversationId, agentId, "text", body, runId, read);
  if (message === null) return null;
  if (choices) await postChoices(t, message, runId, card);
  if (changedPolls.length) message.changedPolls = changedPolls;
  // Spending the invitation and posting its words are one commit. A reply that was told to ask and did not is the end of it,
  // unless it was busy drawing what its owner asked for: then the next reply may ask instead.
  if (invite && (invite.asked || !invite.picture)) {
    await t.query(
      "update agent_first_looks set status = $2, points = $3, offer_seq = $4 where agent_id = $1 and status = 'waiting'",
      [agentId, invite.asked ? "offered" : "failed", invite.points, invite.asked ? message.seq : null],
    );
  }
  // Its picture, captured HERE, in the transaction that stores the message: the attachment linked to it and the quote charged, once
  // (images/records.ts `capture`), on the site day the capture reads from the post's clock under its locks. Anything that fails from here
  // on rolls the message back with the charge.
  if (carried !== null && picture !== undefined) await capture(t, picture.config, carried.id, message.id, picture.now);
  // The files it wrote, linked HERE too (as a send links an album's: attachments/store.ts `linkAttachments`): from this commit on they
  // are the message's, fetched by whoever may read it. Their rows are held since the claim, so anything but all of them is a fault.
  if (sent.length > 0 && (await linkAttachments(t, sent.map((f) => f.id), message.id)) !== sent.length) throw new Error("postAsAgent: a file the reply wrote could not be linked to its message");
  // (P4, N3: X's post on a person thread carries the errand's tag, as its opening did.)
  if (claim?.person === true) {
    await tagMessage(t, message.id, claim.errandId);
    // (The integrated fix round, D: this step was written on every reply of P's — `personReplyNewer` found none newer under these locks —
    // so a step owed by a reply it read is answered by this post: not owed again.)
    await t.query("delete from errand_owed where errand_id = $1 and side = 'initiator' and kind = 'step'", [claim.errandId]);
  }
  if (proposal && proposalId !== null) await storeProposal(t, agent, proposalId, message.id, proposal.proposal);
  // An Agent posts only in its own conversation and in groups it is a member of: elsewhere than its own is a group. Who
  // is behind its message there is decided by this run's caller and lane (read above; a run's never change); the calls it
  // makes carry this run's askers (Task 10b: the person whose message started the chain) and everyone who wrote while it ran,
  // before its message, whom the replies it calls will hear from (runs.ts `askersHandedDown`: read only, nothing written to
  // this run, and recorded only where a target accepts the call — limits redesign C-c; read only once its message may reach a
  // target, fix round 3).
  const postedBy = { id: run.rows[0].caller_id, lane: run.rows[0].lane };
  const covered = Number(run.rows[0].covers);
  const triggered = own || social || reply.ahead
    ? noneTriggered()
    : await triggerFromAgent(t, conversationId, message, agent, postedBy, config, () => askersHandedDown(t, runId, covered, message.seq));
  const receiptsChanged = extOn && run.rows[0].producer === "external" ? await receiptTargetsOfRun(t, runId) : [];
  const receiptField = receiptsChanged.length > 0 ? { receiptsChanged } : {};
  if (claim !== null) {
    // Tie the consultation to this post’s sequence number.
    const routing = routed === undefined ? undefined : { ...routed, seq: Number(message.seq), ...(claim.budget !== undefined ? { budget: claim.budget } : {}) };
    const turn = await postTurn(t, claim, config, queueClamp(config.errands.turnsPerSide, config.errands.lifetimeHours), routing);
    // (R4, carried K4: a thread ended at this post for its next turn's budget — this run's post stands: the ending's mark on it, made as
    // it marked every running run of the errand, is taken back, and it is no run the ending stops.)
    if (turn.ended) {
      await t.query("update agent_runs set interrupted = null where id = $1 and interrupted = 'errand_ended'", [runId]);
      turn.ended = { ...turn.ended, running: turn.ended.running.filter((id) => id !== runId) };
    }
    return { message, duplicate: false, triggered, errand: turn, ...receiptField };
  }
  return { message, duplicate: false, triggered, ...receiptField };
}

/**
 * An errand run's post that is refused (plan B2b): nothing posted, the run marked in the caller's transaction (which commits). `stale`:
 * its claim found zero rows (counted `errand_stale_post`). `ended`: an errand this refusal ended (a switch off, `reach` refused), for
 * after commit.
 */
export type ErrandRefused = {
  refused: "access_ended" | "errand_ended";
  stale?: true;
  /** `thread` (milestone 2, R3): the thread finished here by the far fuse — its counts, for `errand_thread_turns`. */
  ended?: { errandId: string; ended: EndedRuns | null; queued?: QueuedTurn | null; thread?: ThreadTurns };
};

/**
 * The four parties of an errand (written once with it): what basis.ts's locks are taken by. `targetKind` (P4, N9): a person's — no
 * `agent_contacts` row is locked or read for P (basis.ts `lockContacts`).
 */
type Parties = { ownerId: string; targetOwnerId: string; initiatorId: string; targetId: string; ownConversationId: string; targetKind: "agent" | "person" };

/**
 * Milestone 2, R2 (D6): what a lifted step's post is handed by the port — the record of the snapshot its input was read in (`basis`, as
 * `errand_basis`), the revision of that snapshot, the text its checks were run on (`turnText`) and what they found before the transaction
 * (`verdict`: the guard and `reveals`).
 */
export interface StepPost {
  basis: string;
  revision: number;
  text: string;
  verdict: "clean" | "hit" | "no_count";
}

/**
 * Milestone 2, R2 (D6): the text an Agent's reply in a social conversation is posted with (`postAsAgent`'s own rules for a reply that is
 * neither in its own conversation nor an acknowledgement, so never a proposal): its tokens out (`takeCites`, a run offered tools), no block,
 * cut at `MESSAGE_TEXT_MAX`, the run's mark out, and — a run offered tools that wrote nothing but token shapes — what it wrote. Null when
 * nothing visible is left. Pure: the guard and `reveals` run on it before the post, which posts only this very text.
 */
export function turnText(reply: Pick<AgentReply, "text" | "refs" | "truncated" | "stopped">, mark: string | null): string | null {
  return turnPlaced(reply, mark)?.text ?? null;
}

/**
 * What an Agent's reply stores of what its text cites (`postAsAgent`'s one writer; R7x, finding 9: the extension's post too): where a link
 * can be drawn (`drawnCites`, past `mentions`), its message citations (`cites`) and — a run handed web pages (tools/web) — every one of them,
 * cited or not, and where its text cites them (`webFields`: `webSources`, `webCites`; a stored `webSources` is what a reader's `plainLinks`
 * goes by, messages/read.ts).
 */
export function citedFields(
  text: string,
  placed: Placed["cites"],
  refs: RunRefs | null,
  mentions: ReadonlyArray<{ start: number; length: number }>,
): Partial<Pick<MessageBody, "cites" | "webSources" | "webCites">> {
  const drawn = drawnCites(text, placed, mentions);
  const cites = drawn.filter((c): c is Cite => c.kind !== "w");
  return { ...(cites.length > 0 ? { cites } : {}), ...webFields(refs, drawn) };
}

/** Count whole characters while keeping citation offsets in UTF-16 units. */
function limitMessage(placed: Placed, truncated: boolean): { placed: Placed; truncated: boolean } {
  const characters = Array.from(placed.text);
  if (characters.length <= MESSAGE_TEXT_MAX) return { placed, truncated };
  const end = characters.slice(0, MESSAGE_TEXT_MAX).join("").length;
  return { placed: trimPlaced(cutPlaced(placed, end)), truncated: true };
}

/** `turnText` with where its text cites (`Placed`): what the extension's post stores beside the text (`citedFields`). */
export function turnPlaced(reply: Pick<AgentReply, "text" | "refs" | "truncated" | "stopped">, mark: string | null): Placed | null {
  const refs = reply.refs ?? null;
  const kept = (p: Placed, tokens: boolean): Placed => {
    const { placed, truncated: cut } = limitMessage(withoutUnfinishedBlockPlaced(p), reply.truncated);
    let out = placed;
    if (reply.stopped || cut) out = withoutUnfinishedBlockPlaced(out);
    if (mark !== null) out = withoutUnfinishedBlockPlaced(trimPlaced(withoutMarkFrom(out, mark, cut, tokens, refs?.webOffered === true)));
    return out;
  };
  const said: Placed = refs ? takeCites(cleanModelText(reply.text), refs, { cite: true, keep: () => true }) : { text: cleanModelText(reply.text), cites: [] };
  let placed = kept(said, refs !== null);
  if (refs !== null && !hasVisibleText(placed.text)) {
    const asWritten = kept(trimPlaced({ text: cleanModelText(reply.text), cites: [] }), false);
    if (hasVisibleText(asWritten.text)) placed = asWritten;
  }
  return hasVisibleText(placed.text) ? placed : null;
}

/**
 * An errand's opening as `acceptOpening` is handed it (plan B4a: "its post → `acceptOpening` with the cleaned text"): the text as a
 * message of the owner's own conversation would keep it, but never read for a proposal — it follows the rules of message text
 * (`cleanModelText`), loses everything from its first `<af-` on (`withoutUnfinishedBlockPlaced`, as in a group: no block reaches anyone), is
 * cut at `MESSAGE_TEXT_MAX` characters and trimmed. A run offered its tool (`refs`, B4b) first loses every token-shaped string, citing
 * nothing (`takeCites`): no number of a run reaches anyone. Its reasoning is never kept. Null when nothing visible is left.
 */
export function openingText(reply: Pick<AgentReply, "text">, refs: RunRefs | null = null): string | null {
  const said: Placed = refs ? takeCites(cleanModelText(reply.text), refs, { cite: false }) : { text: cleanModelText(reply.text), cites: [] };
  const placed = withoutUnfinishedBlockPlaced(said);
  const characters = Array.from(placed.text);
  const text = (characters.length > MESSAGE_TEXT_MAX ? characters.slice(0, MESSAGE_TEXT_MAX).join("") : placed.text).trim();
  return hasVisibleText(text) ? text : null;
}

/**
 * Whether a note run `runId` was shown (`agent_runs.shown_notes`: `{kind, id, version}` each) no longer stands as it was shown: every
 * shown note must still exist, out of the vault or allowed by its owner to be told to `to`, whose errand it is (memory/permits.ts: a
 * permission taken back since stops the answer), at the version it was shown (its exact `updated_at`, memory/write.ts `exactTs`) — the
 * owner's (`owner_notes`, of the Agent's owner `ownerId`) or the Agent's own (`agent_notes`, of `agentId`). Vaulted, edited or deleted
 * since (fix round 4, item 1: a note vaulted and then deleted, or deleted outright, is its owner taking it back as surely as the vault) —
 * changed.
 *
 * Fix round 2, ruling 1: read under the lock every writer of those notes takes (`lockRoom`, the advisory lock of memory/write.ts — the
 * owner's room, then the Agent's, the order of memory/apply.ts `loadState`), held until the post's transaction ends, so a vault change or
 * an edit either committed before this read (and is seen) or waits until the message is in and committed. Taken last in the post's lock
 * order (S → both Agents → the errand → the rooms): the memory write path takes a room after the conversations it points at, the account
 * and an Agent's row, and nothing of S, the Agents' rows, the errand or the runs after a room, so neither order can wait on the other.
 * Only the rooms the shown notes are in are locked; a run shown none takes nothing.
 */
async function shownNoteChanged(t: Tx, runId: string, ownerId: string, agentId: string, to: string): Promise<boolean> {
  const kinds = await t.query<{ owner: boolean; self: boolean }>(
    `select coalesce(bool_or(s ->> 'kind' = 'owner'), false) as owner, coalesce(bool_or(s ->> 'kind' = 'self'), false) as self
       from agent_runs r, jsonb_array_elements(case when jsonb_typeof(r.shown_notes) = 'array' then r.shown_notes else '[]'::jsonb end) s
      where r.id = $1`,
    [runId],
  );
  const { owner, self } = kinds.rows[0] ?? { owner: false, self: false };
  if (!owner && !self) return false;
  if (owner) await lockRoom(t, { kind: "owner", ownerId });
  if (self) await lockRoom(t, { kind: "self", agentId });
  const { rows } = await t.query<{ changed: boolean }>(
    `select exists (
       select 1 from agent_runs r, jsonb_array_elements(r.shown_notes) s
        where r.id = $1
          and not ((s ->> 'kind' = 'owner' and exists (select 1 from owner_notes o where o.id::text = s ->> 'id' and o.owner_id = $2
                                                         and (not o.vault or ${coveredSql("o", "$4::uuid")}) and ${exactTs("o.updated_at")} = s ->> 'version'))
                or (s ->> 'kind' = 'self' and exists (select 1 from agent_notes g where g.id::text = s ->> 'id' and g.agent_id = $3
                                                        and not g.vault and ${exactTs("g.updated_at")} = s ->> 'version')))
     ) as changed`,
    [runId, ownerId, agentId, to],
  );
  return rows[0]?.changed === true;
}

/**
 * The claim an errand's turn makes with its message (errands/store.ts `claimTurn`); `budget` (R4, carried K4): the post's next turn could
 * not be paid — read by `postTurn` after the message, never written by the claim.
 */
type ErrandClaim = Parameters<typeof claimTurn>[1] & { budget?: "asker_share"; person?: true; shown?: readonly GuardItem[] };

/**
 * An errand run's last look before its post (plan B2b; T14, T16), under the conversation's row, both Agents' and now the errand's: only
 * a turn (`step`, `answer`) in the errand's S posts a message; with both switches on (`ERRANDS.enabled`, `SOCIAL.enabled`) and
 * `reach(X, Y, 'social')` — X's OWN row with Y: a row for X's owner grants nothing. A switch off ends the errand `unavailable`
 * (`switch`), `reach` refused ends it `declined`, the run marked `access_ended`; anything else not a turn here is marked
 * `errand_ended`. Otherwise the claim to make with the message: its side, turn, the revision and thread position it read at begin,
 * and who is next — the other side while it is under `turnsPerSide`, else nobody.
 *
 * Milestone 2, S0b (errands/basis.ts; C2 of the plan's first attack): `ERRANDS.crossOwner` off for a cross-owner errand is a switch off
 * too. A turn past the configured cap or lifetime cannot post.
 */
async function errandRefusal(
  t: Tx,
  agentId: string,
  conversationId: string,
  runId: string,
  errandId: string,
  run: { errand_step: ErrandStep | null; errand_turn: number | null; errand_revision: number | null; errand_thread_seq: string | null },
  config: Pick<Config, "errands" | "social">,
  step?: StepPost & { parties: Parties },
  routed?: RoutedPost,
): Promise<ErrandClaim | ErrandRefused> {
  // (A step's guard items as its errand holds them back, read under the post's locks below: what its pages are held to, `postAsAgent`.)
  let shown: readonly GuardItem[] | undefined;
  // Milestone 2, R2 (D6): a lifted step — the contacts before the errand (basis.ts `lockContacts`), then the errand, then the asking side's
  // memory (`lockMemoryOf`), every lock before the clock below.
  if (step !== undefined) await lockContacts(t, step.parties);
  const e = await lockErrand(t, errandId);
  if (step !== undefined && e !== null) await lockMemoryOf(t, e);
  const mark = async (reason: "access_ended" | "errand_ended") => {
    await t.query("update agent_runs set interrupted = coalesce(interrupted, $2) where id = $1", [runId, reason]);
  };
  const side = e === null ? null : agentId === e.initiatorId ? "initiator" : agentId === e.targetId ? "target" : null;
  const turn = run.errand_step === "step" || run.errand_step === "answer";
  // (The integrated fix round, D: X's lifted step on a person thread — its staleness is P's newer reply, `personReplyNewer`.)
  const personStep = step !== undefined && e !== null && isPerson(e) && side === "initiator";
  if (e === null || side === null || !turn || e.conversationId !== conversationId || run.errand_turn === null || run.errand_revision === null || run.errand_thread_seq === null) {
    await mark("errand_ended");
    return { refused: "errand_ended" };
  }
  // A step requires the checks performed for the text being posted.
  if (run.errand_step === "step" && step === undefined) {
    await mark("errand_ended");
    return { refused: "errand_ended" };
  }
  // One life (§1, ⚠ task 3): X's post on a PERSON card asks R-open under the post's locks (S, X, the errand), the clock read after them —
  // a halted card posts nothing (whatever its run was told); one due to close (its deadline, P's way, X's side, a switch) is closed here
  // through `closePerson` and nothing is posted.
  if (isPerson(e)) {
    const open = await personOpen(t, e, Date.now(), { config });
    if (open !== "ok") {
      await mark("errand_ended");
      const closed = "close" in open ? await closePerson(t, e, open.close) : null;
      return closed === null ? { refused: "errand_ended" } : { refused: "errand_ended", ended: { errandId: e.id, ended: closed.ended, queued: closed.queued } };
    }
  }
  if (!config.errands.enabled || !config.social.enabled || (e.targetOwnerId !== e.ownerId && !config.errands.crossOwner)) {
    await mark("access_ended");
    return { refused: "access_ended", ended: { errandId: e.id, ended: await endErrand(t, e.id, "unavailable", { cause: "switch" }) } };
  }
  // (F1 fix round 1, item 7: an answer errand's way, errands/ground.ts `errandReach`.)
  if ((await errandReach(t, e, config)) !== "ok") {
    await mark("access_ended");
    // Integration part 3, item 2: the side by whose setting closed the way (`endClosed`); a person's (P4, N9) — `unavailable`, `unreachable`.
    return { refused: "access_ended", ended: { errandId: e.id, ended: await endWayClosed(t, e) } };
  }
  const turns = config.errands.turnsPerSide;
  if (run.errand_turn > turns) {
    await mark("errand_ended");
    return { refused: "errand_ended" };
  }
  // Y's answer (B6b, the vault recheck): whether a note it was shown (`shown_notes`, written at its admission) was put in the vault or
  // edited since. Read here, under the rooms' locks it takes (held until the message is in: fix round 2, ruling 1) — the post's last locks.
  const notesChanged = run.errand_step === "answer" && (await shownNoteChanged(t, runId, e.targetOwnerId, e.targetId, e.ownerId));
  // The post's clock, read once after every lock (D6: the clock, then the basis recomputed and the guard re-run; R3 fix round 1, finding 6:
  // the 72 hours below are decided on it, not on a clock read after the step's revalidation).
  const clock = Date.now();
  // Milestone 2, R2 (D6): a lifted step, after every lock and the clock — the turn still this run's (the claim's tuple, read on the locked
  // row: else nothing, as a stale claim); the basis recomputed (`guardState` → `basisHash`) and compared with the snapshot's its input was
  // read in, and the guard re-run on the text against the items now. A difference → nothing posted, the run marked `notes_changed` (its
  // end regenerates it once: port-impl.ts `errandAfterEnd`). The same basis with a hit — the guard here, or the checks before the
  // transaction (`verdict`) — ends the thread `private` (the judge's count used up: `unavailable (judge)`), X's final owed.
  if (step !== undefined) {
    const turns = side === "initiator" ? e.initiatorTurns : e.targetTurns;
    const same = e.state === "open" && e.nextSide === side && turns === run.errand_turn - 1 && e.revision === run.errand_revision;
    // P4 (N7; the brief's item 4): X's step on a PERSON thread, everything still its turn but the thread moved on — P replied again after
    // what it was written on. Nothing is posted; the run is marked a moved basis (`notes_changed`), so its end regenerates it ONCE on the
    // thread as it is now (port-impl.ts `errandAfterEnd`); a second miss posts nothing and leaves the step owed. (An Agent's thread never
    // moves under its own step: Y waits for X's turn.) The integrated fix round, D (review 10): "moved on" is P's tagged reply NEWER than
    // what the run's input held when it was LOADED (`errand_wrote_on`; person-thread.ts `personReplyNewer`, the one rule) — never the
    // thread's count at the claim, which a reply between the claim and the load passed unseen. A reply its input held moved the count
    // since the claim, and still posts: claimed at the count as it is now (`threadSeq`, below), under these locks.
    if (same && personStep && (await personReplyNewer(t, runId, e))) {
      await t.query("update agent_runs set interrupted = coalesce(interrupted, 'notes_changed') where id = $1", [runId]);
      return { refused: "errand_ended" };
    }
    if (!same || (!personStep && e.threadSeq !== Number(run.errand_thread_seq))) {
      await mark("errand_ended");
      return { refused: "errand_ended", stale: true };
    }
    // (Fix round 1, finding 1: the basis handed in must be the one written with the run's admission, `errand_basis` — else nothing.)
    const admitted = await t.query<{ basis: string | null }>("select errand_basis as basis from agent_runs where id = $1", [runId]);
    if (admitted.rows[0]?.basis !== step.basis) {
      await mark("errand_ended");
      return { refused: "errand_ended" };
    }
    const held = await guardState(t, errandId, step.revision);
    if (basisHash(held) !== step.basis) {
      await t.query("update agent_runs set interrupted = coalesce(interrupted, 'notes_changed') where id = $1", [runId]);
      return { refused: "errand_ended" };
    }
    shown = held.items;
    if (step.verdict !== "clean" || guardHit(step.text, held.items)) {
      await mark("errand_ended");
      // (One life: a person card's privacy stop is a real close — §1's table, through `closePerson`.)
      if (isPerson(e)) {
        const how = step.verdict === "no_count" ? { reason: "unavailable" as const, cause: "judge" as const, line: "privacy_spent" as const } : { reason: "private" as const };
        const closed = await closePerson(t, e, how);
        return { refused: "errand_ended", ended: { errandId: e.id, ended: closed?.ended ?? null, queued: closed?.queued ?? null } };
      }
      // (R2 fix round 2, F3: A's judge count used up — §4: A is told `privacy_spent`, the reason and cause milestone 1's opening ends with.)
      const ended =
        step.verdict === "no_count"
          ? await endErrand(t, e.id, "unavailable", { cause: "judge", line: "privacy_spent" })
          : await endErrand(t, e.id, "private");
      const queued = await takeFinals(t, e.id, queueClamp(config.errands.turnsPerSide, config.errands.lifetimeHours));
      return { refused: "errand_ended", ended: { errandId: e.id, ended, queued } };
    }
  }
  // Check the fuse after End and privacy. Either side's
  // counted acts at `turnsPerSide`, or 72 hours from `opened_at` on this clock (read after every lock, as the lifetime was) → nothing is
  // posted: the run marked `errand_ended`, the thread settled with that fuse (never `expired`), X's final owed at the frozen endpoint and
  // queued when X has no run in S (`settleAtPost`); its counts handed back for `errand_thread_turns`. Decided before a changed note, as the
  // lifetime was (S0b fix round 2, item B).
  // R4, carried K4 (D2's pre-emption: privacy → BUDGET → the fuse): X's lifted step across owners, its next turn Y's answer — whether B's
  // number and A's share would admit it now (`routed.nextAdmissible`, the `AskerAdmissible` seam). Refused: this step, admitted, still posts
  // (an admitted answer runs to its end) and the thread ends at it with the budget's sentence (engine.ts `stopForBudget`) — the fuse below
  // is then not read (its sentence would not be the first that applies).
  // (P4, N7: a person's thread has no next turn to pay — P is no Agent and nothing is queued for P: never asked.)
  const nextUnpaid =
    e.state === "open" && side === "initiator" && e.ownerId !== e.targetOwnerId && !isPerson(e) && routed?.nextAdmissible !== undefined
      ? await routed.nextAdmissible(t, e, new Date(clock))
      : "ok";
  if (e.state === "open" && nextUnpaid === "ok") {
    const fuse = pastLifetime(e, config.errands.lifetimeHours, clock) ? "fuse_hours" : fuseReached(e, turns) ? "fuse_turns" : null;
    if (fuse !== null) {
      await mark("errand_ended");
      const settled = await settleAtPost(t, e, fuse, config, queueClamp(config.errands.turnsPerSide, config.errands.lifetimeHours));
      return { refused: "errand_ended", ended: { errandId: e.id, ended: null, queued: settled?.queued ?? null, ...(settled ? { thread: settled.thread } : {}) } };
    }
  }
  // A changed note, the thread live → nothing is posted; the run is marked `notes_changed`, and its end queues the turn again once
  // (errands/engine.ts: the second time it is lost).
  if (notesChanged) {
    await t.query("update agent_runs set interrupted = coalesce(interrupted, 'notes_changed') where id = $1", [runId]);
    return { refused: "errand_ended" };
  }
  const other = side === "initiator" ? "target" : "initiator";
  const otherTurns = other === "initiator" ? e.initiatorTurns : e.targetTurns;
  return {
    errandId: e.id,
    side,
    turn: run.errand_turn,
    revision: run.errand_revision,
    threadSeq: personStep ? e.threadSeq : Number(run.errand_thread_seq),
    next: otherTurns < turns ? other : null,
    idle: false,
    // The claim records the routing counters atomically with the post.
    ...(routed !== undefined && !isPerson(e) ? { counters: routeCounters(routed, side) } : {}),
    // (R4, carried K4: the next turn unpaid — for `postTurn`, after the message.)
    ...(nextUnpaid !== "ok" ? { budget: nextUnpaid } : {}),
    // (P4, N3: a person thread's post is tagged with the errand, `tagMessage`.)
    ...(isPerson(e) ? { person: true as const } : {}),
    // (A step: what its errand holds back, read above under the post's locks — what the pages it shows are held to, `postAsAgent`.)
    ...(shown !== undefined ? { shown } : {}),
  };
}

/**
 * A social reply's last look before it is posted, under the conversation's and the Agent's row: the run's one caller must still reach
 * the Agent (`reach`, social). Otherwise the run is marked `interrupted` (`access_ended`), in the caller's transaction, and that is
 * returned (what waits behind it is held to the visitor's access again when its end takes it: runs.ts `takeDeferred`). A caller who
 * is missing or is the Agent's owner is refused outright (`runAccess`'s rule).
 */
async function socialRefusal(t: Tx, agent: AgentRow, runId: string, callerId: string | null, config: Pick<Config, "social">): Promise<"access_ended" | null> {
  let reason: "access_ended" | null = null;
  if (callerId === null || callerId === agent.ownerId || (await reach(t, callerId, agent.id, "social", config)) !== "ok") reason = "access_ended";
  if (reason !== null) await t.query("update agent_runs set interrupted = $2 where id = $1", [runId, reason]);
  return reason;
}

/**
 * A friend chat's turn at its post (Agent friends, step A §3.1), under the chat's row and the Agent's: the friendship once more as it
 * stands — live at the run's revision, the Agent's side not stopped by its owner, no fuse, the chat writable (friend-chat.ts
 * `friendSpeaks`: an ending from outside holds an Agent's row of the friendship until it commits, so what is read here stands). Refused:
 * the run is marked (`access_ended`; the mark commits), nothing is posted, nobody is told why — as a visitor's reply whose access ended.
 */
async function friendRefusal(
  t: Tx,
  agent: AgentRow,
  runId: string,
  conversationId: string,
  friend: FriendTurn & { basis?: string },
  config: Pick<Config, "social">,
): Promise<"access_ended" | "friend_basis" | null> {
  // The friendship's row held to the commit (review #1): an ending from outside is ordered wholly before this post or wholly after it.
  const refused = await turnSpeaks(t, config, { conversationId, agentId: agent.id }, friend, true);
  if (refused !== null) {
    await t.query("update agent_runs set interrupted = coalesce(interrupted, 'access_ended') where id = $1", [runId]);
    return "access_ended";
  }
  // The items the guard checked the line against, as they are now under the memory locks (review #2): moved → not posted, nothing
  // marked here — the port treats it as the guard's refusal (`friendWithheld`: drafted once more, against the items as they are now).
  if (friend.basis !== undefined && (await friendBasisNow(t, { ownerId: agent.ownerId, agentId: agent.id, to: null })) !== friend.basis) return "friend_basis";
  return null;
}

/** Cut the text and its citations at the first tag of a block (an opening one, or an end left without it) and trim the end. */
function withoutUnfinishedBlockPlaced(p: Placed): Placed {
  const at = p.text.search(BLOCK_TAG);
  return at < 0 ? p : trimPlaced(cutPlaced(p, at));
}

/**
 * `p` without its proposal's block, as `parseProposalBlock` leaves it (`visible`): the block — from its first `<af-` to
 * the end of its last `</af-…>`, every one of them the block's own — taken out, with the cites in it, and trimmed.
 */
function withoutProposalPlaced(p: Placed, visible: string): Placed {
  const start = p.text.search(BLOCK_TAG);
  const end = p.text.indexOf(">", p.text.lastIndexOf("</af-")) + 1;
  const done = trimPlaced(withoutSpanPlaced(p, start, end));
  return done.text === visible ? done : { text: visible, cites: [] };
}

/** A Markdown link's text, `[…]` before `(`, as `[from, to)` (the `]` at `to`). */
const LINK_TEXT = /\[[^[\]\n]*\]\(/g;

/**
 * Of `cites` (places in `text`, a reply's as stored), those a link is drawn at — in its plain text and its rendered
 * Markdown alike, as its mentions are (mentions.ts): none inside code (`codeRanges`), inside an address or at either end of
 * one (`addressRanges`: its mark would land in the link, or keep it from being one), or inside a link's text — and one
 * inside a mention (`mentions`, of the same text) at its end.
 */
function drawnCites<C extends { at: number }>(text: string, cites: readonly C[], mentions: ReadonlyArray<{ start: number; length: number }>): C[] {
  if (cites.length === 0) return [];
  const code = codeRanges(text);
  const addresses = addressRanges(text);
  const links = [...text.matchAll(LINK_TEXT)].map((m) => [m.index, m.index + m[0].length - 2] as const);
  return cites
    .filter(({ at }) => !code.some(([a, b]) => at > a && at < b) && !addresses.some(([a, b]) => at >= a && at <= b) && !links.some(([a, b]) => at > a && at <= b))
    .map((c) => {
      const inside = mentions.find((m) => c.at > m.start && c.at < m.start + m.length);
      return inside ? { ...c, at: inside.start + inside.length } : c;
    });
}

/**
 * The seq of the acknowledgement that stands for what run `runId` of Agent `agentId` answers in `conversationId`, or null:
 * its own (`ack:<run id>`); else one an earlier run of that Agent there posted for the same question and never answered
 * (no reply of that run's own) — the question an earlier run answered, its `covers_seq`, is this run's or one of the
 * calls this run answers (`call_seqs`: a retry in a group answers the failed run's) — so that a retry of a reply that
 * failed after acknowledging posts no second acknowledgement (Task 6 fix 1, m7). The latest when there are several.
 * An automatic retry (runs.ts `scheduleAutoRetry`) never needs more: it follows only a failure before the reply did
 * anything (runtime/port.ts `passingEnding`), and an acknowledgement posted is such a thing (its post sets `progressed` in
 * the same transaction), so no attempt of an automatic chain has one to stand for the next.
 */
export async function standingAcknowledgement(q: Queryable, conversationId: string, agentId: string, runId: string): Promise<number | null> {
  // Bounded by the question, not by the Agent's run history: only the Agent's acknowledgements after the earliest seq this
  // run answers are read (an earlier attempt's came after the question it answered), each joined to the run it names.
  const { rows } = await q.query<{ seq: string }>(
    `select a.seq::text as seq
       from agent_runs me
       join messages a on a.conversation_id = me.conversation_id and a.sender_id = me.agent_id
                      and a.seq > least(me.covers_seq, coalesce((select min(s) from unnest(me.call_seqs) as c (s)), me.covers_seq))
                      and a.client_txn like 'ack:%'
       join agent_runs r on ${postingRun("a", "r")}
      where me.id = $3 and me.agent_id = $2 and me.conversation_id = $1
        and (r.id = me.id
             or ((r.covers_seq = me.covers_seq or r.covers_seq = any(coalesce(me.call_seqs, '{}')))
                 and not exists (select 1 from messages x where x.conversation_id = r.conversation_id and x.sender_id = r.agent_id and x.client_txn = r.id::text)))
      order by a.seq desc
      limit 1`,
    [conversationId, agentId, runId],
  );
  return rows[0] ? Number(rows[0].seq) : null;
}

/**
 * `POST /api/conversations/:id/topic` (spec 6.2 "新话题"): appends a `topic_reset` notice from the owner to their
 * Agent's conversation (answered with the notice and the Agent's id, for the route to tell the reviewer after commit; `made` false: nothing
 * has been said since the last one, which stands for this press too — made once however often it is pressed, on whatever device), under `lockAgent` (the conversation row, then the `agents` row) like every write there. What the
 * model is shown starts after the latest one (`buildContext`); history and search keep everything. 404 unless it is
 * `ownerId`'s Agent conversation; 403 `cannot_send` (`agent_deleted`) once the Agent is deleted, as a send; allowed
 * while it is paused. It neither starts a reply nor ends one under way (which was given the old topic). The Agent's rolling
 * summary of the conversation (agents/summary/) is deleted with it: it was of the old topic; the choices still open there are over, and
 * a failure shown there is closed (`dismissRun`; the pages by the notice): its message is shown to the model no more, so 重试 would answer nothing.
 */
export async function resetTopic(t: Tx, ownerId: string, conversationId: string): Promise<{ notice: StoredMessage; agentId: string; made: boolean }> {
  const agentId = await ownedAgentOf(t, ownerId, conversationId);
  if (!agentId) throw notFound();
  const agent = await lockAgent(t, agentId, conversationId);
  if (agent.deleted) throw new AppError(403, "cannot_send", { reason: "agent_deleted" });
  const standing = await t.query<MessageRow>(
    `select ${MESSAGE_COLUMNS} from messages m
      where m.conversation_id = $1 and m.kind = 'system' and m.body ->> 'event' = 'topic_reset'
        and not exists (select 1 from messages s where s.conversation_id = m.conversation_id and s.seq > m.seq and s.kind <> 'system')
      order by m.seq desc limit 1`,
    [conversationId],
  );
  if (standing.rows[0]) return { notice: toStored(standing.rows[0]), agentId, made: false };
  const notice = await appendSystem(t, conversationId, { event: "topic_reset", actorId: ownerId });
  // This conversation and Agent are locked. A waiting second line belongs to the old topic just as much as the first one.
  if (hubControl()) {
    // Sign-out can be marking these same jobs under their binding without taking the Agent. Serialize here too,
    // before touching any of them, so a reset cannot lock the rows in the opposite order.
    await t.query("select agent_id from external_agents where agent_id = $1 for update", [agentId]);
    await t.query("update external_desk_jobs set state = 'topic', command = null where agent_id = $1 and state = 'waiting'", [agentId]);
  }
  await forgetSummaries(t, conversationId, [agentId]);
  await dismissRun(t, ownerId, conversationId, undefined);
  // A question it asked before is one it no longer remembers: its buttons are over, on the open pages too.
  await closeChoices(t, notice, agentId);
  return { notice, agentId, made: true };
}
