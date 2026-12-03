import { z } from "zod";
import { PRODUCTS } from "../agents/external/kind.ts";
import { REASONING_LEVELS } from "../config.ts";
import type { Tx } from "../db.ts";
import type { LineCode } from "../errands/types.ts";

export type MessageKind = "text" | "file" | "system";

/** Machine-readable system notices. `actorId` is whoever caused it; it is also stored as `sender_id`. */
export type SystemEvent =
  | { event: "group_created"; actorId: string; title: string; memberIds: string[] }
  | { event: "member_joined"; actorId: string; principalId: string }
  | { event: "member_left"; actorId: string; principalId: string; newCreatorId: string | null }
  | { event: "member_removed"; actorId: string; principalId: string }
  | { event: "group_renamed"; actorId: string; title: string }
  /** In an Agent's conversation: its owner started a new topic; nothing before it is shown to the model again. */
  | { event: "topic_reset"; actorId: string }
  /** In a group: a member stopped Agents calling each other (`POST …/agents/halt`) until a person writes again. */
  | { event: "agents_halted"; actorId: string }
  /**
   * In a group: the last `limit` messages that are not notices were all Agents', so the message of Agent `actorId` called
   * no other Agent; nor will any Agent's until a person writes.
   */
  | { event: "agent_chain_paused"; actorId: string; limit: number }
  /**
   * In a group: Agent `agentId` (also `actorId`) has cost its owner its `chainBudget` in replies other Agents called for
   * since a person last wrote; Agents' messages do not call it until a person writes again.
   */
  | { event: "agent_budget_reached"; actorId: string; agentId: string }
  /**
   * In Agent `agentId`'s own conversation (also `actorId`), for its owner: others' use of the owner's Agents has reached the owner's
   * one daily number (`points`, as it was then) — a call on this Agent was refused for it; replies under way finish. Once a site
   * day per owner, whichever Agent it was (agents/runs.ts `othersReachedNotice`).
   */
  | { event: "others_limit_reached"; actorId: string; agentId: string; points: string }
  /**
   * In a group: someone's message asked Agent `agentId` (also `actorId`) to be quiet, and the judgement model was sure of
   * it, so it will hardly reply there unasked for a while; a mention still calls it. At most once an hour per group and
   * Agent.
   */
  | { event: "agent_quieted"; actorId: string; agentId: string }
  /**
   * In an Agent's own conversation, for its owner only: a review of what they said changed (or, when `pending`, proposes to
   * change) the Agent's notes. `changeId` is the `memory_changes` row; `lines` tell what changed, `vaultLines` (the same
   * length) whether each line's note is in the vault afterwards. `unlock`: a request to take notes out of the vault.
   * `full`: a room was too full to take an entry. `status` is stored as it was written; a reader is sent the change's
   * current one (messages/read.ts), or `expired` (with the lines it was stored with) once the record of the change has been swept: the
   * notice stays, and offers nothing to decide. No other reader is sent the notice at all.
   */
  | {
      event: "memory_changed";
      actorId: string;
      changeId: string;
      lines: string[];
      vaultLines: boolean[];
      /** Only when a merge was applied: one per line, true for each `原来：…` line (a note the merge above it joined), never told by its text. */
      sourceLines?: boolean[];
      pending: boolean;
      unlock: boolean;
      full: boolean;
      status: "applied" | "undone" | "pending" | "discarded" | "expired";
      /** Which tier of memory wrote it: after a conversation went quiet (`rest`, the default, and what every notice stored before was) or a consolidation of the notes alone (`dream`). */
      phase?: "rest" | "dream";
      /** The number of lines (`lines.length`); added when it is stored. */
      count?: number;
    }
  /**
   * In an `agent_social` conversation, its first message: a person (or Agent) reached Agent `agentIds` and was let in. `ownerIds`
   * are the owners who watch the conversation and may write in it (the disclosure names them). Rendered for both sides alike.
   */
  | { event: "social_opened"; actorId: string; agentIds: string[]; ownerIds: string[] }
  /**
   * In the Agent's own conversation, for its owner only (ring 1a): a sentence of the persona `personaVersion` looks like a fact
   * about the owner or someone else; the owner may move it to what the Agent knows about them. Answerable until `expiresAt`.
   */
  | { event: "persona_fact"; actorId: string; agentId: string; sentence: string; personaVersion: number; expiresAt: string }
  /** Errands (托办; nothing posts these until the errands lanes land): in A's own conversation, A's card of errand `errandId` (actor X). */
  | { event: "errand"; actorId: string; errandId: string }
  /** In B's own conversation with Y, B's card of errand `errandId` (actor Y). */
  | { event: "errand_received"; actorId: string; errandId: string }
  /** In A's own conversation: vault notes that may serve revision `revision` of errand `errandId` (actor X). */
  | { event: "errand_vault"; actorId: string; errandId: string; revision: number }
  /** In an owner's own conversation: a line of errand `errandId` (`code`, `n`: errands/types.ts `LineCode`; actor: that conversation's Agent). */
  | { event: "errand_line"; actorId: string; errandId: string; code: LineCode; n: number }
  | PairEvent;

/** Notices in a pair's direct conversation: `actorId` acted on `principalId`. */
export type PairEvent = {
  event: "friendship_ended" | "friendship_restored" | "blocked" | "unblocked";
  actorId: string;
  principalId: string;
};

/** A file message's attachment as stored in its body and shown on the wire (`attachments` row, frozen at send). */
export interface AttachmentRef {
  id: string;
  /** The sanitised display name; search matches it via `messages.body->'attachment'->>'name'`. */
  name: string;
  size: number;
  /** The server's sniffing verdict: safe to show in the browser (PNG, JPEG, WebP, GIF). */
  inline: boolean;
  /** The content type the server decided from the bytes (`Content-Type` of the download); absent on a message sent before it was kept. */
  mime?: string;
}

/**
 * `messages.body`. Text messages carry `text` (and `replyToSeq` when quoting); file messages carry
 * `attachment` and an optional caption in `text`; system notices carry a `SystemEvent` plus the rendered
 * `text`. An Agent's reply (`postAsAgent`) may add `reasoning` (non-empty), `stopped: true`, `truncated: true` and
 * `proposalId` (the `persona_proposals` row it made), what its tools looked up (messages/lookups.ts: `lookups`,
 * `found`, and in its own conversation `queries` — never sent as stored: messages/read.ts) and its citations, beside its
 * text (`cites`, messages/lookups.ts `Cite`: its text holds none); its greeting `fixed: true`.
 * Later kinds (task cards...) add fields, so readers must not assume more than this.
 */
export type MessageBody = {
  text?: string;
  replyToSeq?: number;
  attachment?: AttachmentRef;
  event?: string;
  [field: string]: unknown;
};

/**
 * Body keys only the context of the same Agent's later replies may read (agents/context.ts `loadPage`; harness design
 * §3, attack R3-m1): never rendered (`toWire` picks its keys one by one), searched, summarised or reviewed, and any new
 * reader of raw bodies — an export, an admin view — must leave them out. `toolCalls`: an Agent's reply's calls in its own
 * conversation (agents/replay.ts). `material` (errands): read by the opening's loader alone, never rendered, searched, summarised or
 * reviewed. The errands' `errand` and `report` keys are NOT here: they are sent to the conversation's owner (the errands lanes add
 * them to the wire) so that the page can draw the 转述 label.
 */
export const CONTEXT_ONLY_KEYS: readonly string[] = ["toolCalls", "material"];

/**
 * One mention of a message (`messages.mentions`, migration 049; Task M): who it means — a member of the conversation when
 * the message was sent — and the range of the message's text that names it, `start` and `length` in UTF-16 code units of
 * the stored text. Decided once, when the message was sent (agents/mentions.ts `mentionsAtSend`); never read again from
 * the text.
 */
export interface Mention {
  id: string;
  start: number;
  length: number;
}

/**
 * What the reading at send decides of a message (agents/mentions.ts `mentionsAtSend`): its mentions, and whether a typed
 * `@…` asked an Agent it could not name (`messages.asks_agent`, fix round 1).
 */
export interface MentionsRead {
  mentions: Mention[] | null;
  asksAgent: boolean;
}

export interface StoredMessage {
  /** `messages.id`, a bigint, as a string. Never exposed on the wire. */
  id: string;
  conversationId: string;
  seq: number;
  /** The author; for system notices, the principal whose action produced it (shown as `null` on the wire). */
  senderId: string;
  kind: MessageKind;
  body: MessageBody;
  clientTxn: string | null;
  createdAt: Date;
  /** Who its mentions mean, in order of their ranges (`Mention`); null when it names nobody, and for every message from before. */
  mentions: Mention[] | null;
  /**
   * Whether, when it was sent, it asked an Agent it could not name (`messages.asks_agent`): for the proactive judgement
   * alone, never on the wire (messages/read.ts `toWire` does not read it).
   */
  asksAgent: boolean;
}

/** Columns of `messages m` in the shape `toStored` reads. */
export const MESSAGE_COLUMNS = "m.id, m.conversation_id, m.seq, m.sender_id, m.kind, m.body, m.client_txn, m.created_at, m.mentions, m.asks_agent";

/**
 * SQL: message `m` (a `messages` alias, spliced in) is not an Agent's acknowledgement (`body.ack`, "先应一声、再交付"). An
 * acknowledgement is the Agent's message for whom its run heard from and the late-joiner line, but it calls nobody, is
 * no Agent's turn in a chain, adds nothing to unread and is nothing to remember (the controller's rulings, Task 6 fix 1):
 * every reader of those leaves it out with this.
 */
export const notAcknowledgement = (m: string): string => `(${m}.body -> 'ack') is distinct from 'true'::jsonb`;

/**
 * SQL: message `m` (a `messages` alias, spliced in) is not an errand's report (`body.report`, 转述): a report is inert — never X's own
 * words to a later run, and in no memory review, summary or Agent search (errands design v2). Its readers leave it out with this.
 */
export const notReport = (m: string): string => `((${m}.body -> 'report') is distinct from 'true'::jsonb)`;

export interface MessageRow {
  id: string;
  conversation_id: string;
  seq: string;
  sender_id: string;
  kind: MessageKind;
  body: MessageBody;
  client_txn: string | null;
  created_at: Date;
  mentions?: Mention[] | null;
  asks_agent?: boolean;
}

export function toStored(r: MessageRow): StoredMessage {
  return {
    id: r.id,
    conversationId: r.conversation_id,
    seq: Number(r.seq),
    senderId: r.sender_id,
    kind: r.kind,
    body: r.body,
    clientTxn: r.client_txn,
    createdAt: r.created_at,
    mentions: r.mentions ?? null,
    asksAgent: r.asks_agent ?? false,
  };
}

/**
 * Appends a message with the next sequence number (`conversations.seq + 1`, gapless and unique). The
 * caller must already hold the conversation row lock and have checked permission in the same transaction. `read`: who
 * its mentions mean and whether it asked an Agent it could not name, decided by the caller now (agents/mentions.ts
 * `mentionsAtSend`; null: nobody, as for a notice).
 */
export async function insertMessage(
  t: Tx,
  conversationId: string,
  senderId: string,
  kind: MessageKind,
  body: MessageBody,
  clientTxn: string | null,
  read: MentionsRead | null = null,
): Promise<StoredMessage> {
  const mentions = read?.mentions ?? null;
  const { rows } = await t.query<MessageRow>(
    `with next as (update conversations set seq = seq + 1 where id = $1 returning seq)
     insert into messages as m (conversation_id, seq, sender_id, kind, body, client_txn, mentions, asks_agent)
     select $1, next.seq, $2, $3, $4::jsonb, $5, $6::jsonb, $7 from next
     returning ${MESSAGE_COLUMNS}`,
    [conversationId, senderId, kind, JSON.stringify(body), clientTxn, mentions === null || mentions.length === 0 ? null : JSON.stringify(mentions), read?.asksAgent ?? false],
  );
  if (!rows[0]) throw new Error(`insertMessage: conversation ${conversationId} does not exist`);
  return toStored(rows[0]);
}

/**
 * A persona proposal's status as its owner sees it. `stale`: stored so once a confirmation ran into it, and shown so
 * already while it is `open` but the Agent's persona has moved past the version it was made against.
 */
export const PROPOSAL_STATUSES = ["open", "confirmed", "discarded", "superseded", "stale"] as const;

/** A message as one reader receives it. Build it with `toWireFor` (src/messages/read.ts). */
export const wireMessageSchema = z.object({
  conversationId: z.string(),
  seq: z.number(),
  /** `null` for system notices. */
  senderId: z.string().nullable(),
  kind: z.enum(["text", "file", "system"]),
  /** Message text; for system notices the server-rendered sentence. */
  text: z.string(),
  attachment: z.object({ id: z.string(), name: z.string(), size: z.number(), inline: z.boolean(), mime: z.string().optional() }).optional(),
  /** Present when quoting. Text and sender only when this reader can see the quoted message. */
  replyTo: z
    .union([
      z.object({
        seq: z.number(),
        visible: z.literal(true),
        senderId: z.string().nullable(),
        text: z.string(),
        /** What was quoted: a file message may have no caption, so `text` alone cannot say. */
        kind: z.enum(["text", "file"]),
        /** For a quoted file message: its file name. */
        attachmentName: z.string().optional(),
        /** The quoted message's mentions (as `mentions` below), those still inside the preview `text` (cut at 200 characters); absent when none. */
        mentions: z.array(z.object({ id: z.string(), start: z.number(), length: z.number() })).optional(),
        /** A quote of a report, to the report's owner: marked (README "Errand fields elsewhere"). */ report: z.literal(true).optional(), errand: z.object({ id: z.string(), conversationId: z.string() }).optional(),
      }),
      z.object({ seq: z.number(), visible: z.literal(false) }),
    ])
    .optional(),
  /** For system notices: the `SystemEvent` (without `text`), so a client can re-render it. */
  system: z.looseObject({ event: z.string() }).optional(),
  /**
   * Who its mentions mean, as stored when it was sent (`Mention`: ranges of `text`, UTF-16 code units): to every reader of
   * the message, ids of members only. Absent when it names nobody (and on every message from before mentions were stored).
   */
  mentions: z.array(z.object({ id: z.string(), start: z.number(), length: z.number() })).optional(),
  /**
   * An Agent's reply: the model's reasoning, when it gave any — in its own conversation; in a group only to the Agent's
   * owner, absent for everyone else (never in previews, quotes, search or a later model call).
   */
  reasoning: z.string().optional(),
  /** An Agent's reply its owner stopped: the text is what had been generated by then. */
  stopped: z.literal(true).optional(),
  /**
   * An Agent's acknowledgement: what its reply said before it looked something up, posted at once as a message of its
   * own; the answer comes later as another message of the same reply. Never the reply itself.
   */
  ack: z.literal(true).optional(),
  /** An Agent's reply that was cut: by the model's output limit, the reply time limit, or at 8 000 characters. */
  truncated: z.literal(true).optional(),
  /**
   * A person's message, to its sender only (absent for everyone else, and when nothing was refused): the Agents a LIMIT kept a call of
   * it from, and why (`call_refusals`, agents/runs.ts `recordRefusal`) — the owner's daily number for others' use reached
   * (`others_limit`), or too often (`too_often`). In the order they were recorded.
   */
  refused: z.array(z.object({ agentId: z.string(), reason: z.enum(["others_limit", "too_often"]) })).optional(),
  /**
   * External Agents (design 2026-12-01 §2.5, §8.3; S8): a message whose call(s) on an external Agent became a 留言, to the
   * person the receipt is for alone (S4 `receiptsFor`, messages/read.ts; absent for everyone else and for every message that never
   * had a 留言). Empty array `[]` once all such 留言 on this message have been answered (so a re-push clears the stale receipt).
   */
  receipts: z.array(z.object({ agentId: z.string(), state: z.enum(["waiting", "expired"]), text: z.string() })).optional(),
  /** An Agent's reply that proposed a persona (agents/persona.ts): shown to the Agent's owner only. */
  proposal: z
    .object({
      id: z.string(),
      status: z.enum(PROPOSAL_STATUSES),
      persona: z.string(),
      intro: z.string().optional(),
      field: z.string().optional(),
    })
    .optional(),
  /**
   * An Agent's reply, to the Agent's owner only (absent for everyone else): for an in-site reply, what the run that posted it used —
   * the model (a site model's id and its label now, the id when it is no longer configured; a provider model's name), the reasoning
   * level it was sent — and what the owner was charged for it (points: free allowance plus balance, `"0"` on a provider). For an
   * external Agent's reply (S8, switch on): `{source: "external", product, label, billing, processor}` — no site model or charge.
   * Absent when the reply has no run (the greeting) or the run's records are not all there.
   */
  via: z
    .union([
      z.object({
        model: z.union([
          z.object({ source: z.literal("site"), id: z.string(), label: z.string() }),
          z.object({ source: z.literal("provider"), model: z.string() }),
        ]),
        reasoning: z.enum(REASONING_LEVELS),
        points: z.string(),
        /** Present (true) only when nobody called the Agent: the reply came from a proactive run. Never false. */
        proactive: z.literal(true).optional(),
        /** Present only when its run searched the web (agents/tools/web): how many searches its `points` include. */
        webSearches: z.number().optional(),
      }),
      z.object({
        source: z.literal("external"),
        product: z.enum(PRODUCTS),
        label: z.string(),
        billing: z.enum(["subscription", "key", "vendor"]),
        processor: z.string(),
      }),
    ])
    .optional(),
  /**
   * An Agent's reply whose tools ran: how many calls of each kind (only kinds above 0), to whoever reads the reply. A
   * count of lookups, not of what they found. `web`: web searches that brought results back (a run offered the web tool).
   */
  lookups: z.object({ search: z.number().optional(), file: z.number().optional(), time: z.number().optional(), web: z.number().optional() }).optional(),
  /**
   * An Agent's reply whose run searched the web (agents/tools/web; lane websearch): every page its run was handed, cited
   * or not — its number, address (https) and title — to every reader of the reply alike (public pages). Absent otherwise.
   */
  webSources: z.array(z.object({ n: z.number(), url: z.string(), title: z.string() })).optional(),
  /**
   * Present (true) whenever its run was handed web pages, decided from what is stored (even if none of them is sent): a
   * client shows its own links and bare addresses as plain text, so that only its sources open anything.
   */
  plainLinks: z.literal(true).optional(),
  /** Where its text cites one of `webSources` (`at` as a cite's, ascending; `n` its number). Absent when none. */
  webCites: z.array(z.object({ at: z.number(), n: z.number() })).optional(),
  /** Of the messages its tools found, those this reader can see now (VISIBLE_JOIN), in order; absent when none is. */
  found: z.array(z.object({ conversationId: z.string(), seq: z.number() })).optional(),
  /** The words its searches were for: to the Agent's owner, in the Agent's own conversation only. */
  queries: z.array(z.string()).optional(),
  /** Errands (托办): an Agent's report of an errand, in its owner's own conversation, to that owner only. Never false. */
  report: z.literal(true).optional(),
  /** Errands: of a report, the errand it is of and that errand's thread S (the 转述 link), to the report's owner only. */
  errand: z.object({ id: z.string(), conversationId: z.string() }).optional(),
  /**
   * An Agent's reply in a social conversation, to the Agent's owner only (absent for everyone else, and when it was shown no note): the
   * notes its run could refer to (`agent_runs.shown_notes`, ring 1b), in that order — each a note about the owner (`owner`) or one of the
   * Agent's own (`self`), its id, and its text as it is now when it is still exactly the version the run read (null when it was edited,
   * merged, vaulted or deleted since: an old message never shows a later text).
   */
  shownNotes: z.array(z.object({ kind: z.enum(["owner", "self"]), id: z.string(), text: z.string().nullable() })).optional(),
  /**
   * An Agent's reply: its citations, kept beside its text (messages/lookups.ts `Cite`; the text holds none) — where each
   * stands in `text` (UTF-16 code units, ascending), whether it cites a message or a file, and the message it points to
   * (for a file, the message it was sent in): of those, the ones whose message this reader can see now (VISIBLE_JOIN);
   * absent when none is.
   */
  cites: z
    .array(z.object({ at: z.number(), kind: z.enum(["m", "f"]), ref: z.object({ conversationId: z.string(), seq: z.number() }) }))
    .optional(),
  createdAt: z.string(),
});

export type WireMessage = z.infer<typeof wireMessageSchema>;
