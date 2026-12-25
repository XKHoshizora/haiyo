import type { Config } from "../config.ts";
import type { ProactiveLevel, ReasoningLevel } from "../config.ts";
import { lockConversation } from "../conversations/store.ts";
import type { Queryable, Tx } from "../db.ts";
import { AppError, notFound } from "../errors.ts";
import { handleOf, updateDisplayName } from "../principals/store.ts";
import { providerAbilities, providerContext, providerRoute, siteLevels } from "../models/resolve.ts";
import { processors } from "../site-takeovers.ts";
import { offeredTo } from "../site-models.ts";
import { lockProviderModels } from "../providers/store.ts";
import { dropLook } from "./look-store.ts";
import { forgetSummaries } from "./summary/store.ts";
import { stopTimersOf } from "./timers/store.ts";
import { parseStanding, type WithStanding } from "./external/authority.ts";
import { sentBack } from "../words/lock.ts";

export type ReplyMode = "always" | "mention";

export const GROUP_MENTIONS = ["members", "owner"] as const;
/** Who may call the Agent with `@` in a group it is in: every member, or its owner only. The owner's setting. */
export type GroupMentions = (typeof GROUP_MENTIONS)[number];

/** What the Agent answers with; `null` until the owner has chosen. */
export type AgentModel = { source: "site"; id: string } | { source: "provider"; providerId: string; model: string } | null;

export interface AgentRow {
  id: string;
  ownerId: string;
  /** Its full handle, `<owner's handle>.<name part>` (`handleOf`), read now. */
  handle: string;
  /** Its name part (`principals.handle` of an Agent): unique among its owner's Agents that are not deleted. */
  namePart: string;
  /** `principals.display_name`. */
  name: string;
  /** `principals.avatar_version`. */
  avatarVersion: number;
  intro: string;
  field: string;
  persona: string;
  personaVersion: number;
  replyMode: ReplyMode;
  groupMentions: GroupMentions;
  /**
   * The most its owner pays, in micro-points, for its replies in a group that other Agents' messages called for between
   * two messages from people (`chainBudget`, runs.ts `triggerFromAgent`). The owner's setting.
   */
  chainBudgetMicro: bigint;
  /** Whether it may answer in a group without being called, when the judgement model picks it. The owner's setting. */
  proactive: boolean;
  /** How readily it does (`less`, `normal`, `more`). The owner's setting. */
  proactiveLevel: ProactiveLevel;
  /** Whether it keeps notes (memory.ts); off: it remembers nothing and is shown no notes. The owner's setting. */
  memory: boolean;
  /** Whether a change of its notes waits for its owner's yes. The owner's setting. */
  memoryAsk: boolean;
  /** Whether it uses the notes about its owner that all their Agents share. The owner's setting. */
  sharedNotes: boolean;
  /**
   * Whether, when a search of its reply in a group finds nothing there, it looks in its other conversations and whispers
   * what it finds to its owner (群里没找到时悄悄告诉我, Task 8: tools/elsewhere.ts). The owner's setting; on by default.
   */
  whisperElsewhere: boolean;
  /**
   * Whether its replies may search the web (联网搜索, lane websearch: tools/web/), while the site offers web search. The owner's
   * setting; on by default.
   */
  webSearch: boolean;
  /** Whether it may mention, in passing, what it learned lately (memory/digest.ts); off: its owner said 以后不用说. On by default. */
  learnedDigest: boolean;
  /** What it calls its owner (1–20 characters, one line); null: by name. The owner's setting. */
  ownerAppellation: string | null;
  reasoning: ReasoningLevel;
  /**
   * The level a reply somebody other than its owner called for is made at (a co-member's @, a visitor's message), and the level of a
   * reply nobody asked for (Owner decision 2026-11-26; migration 076). The owner's settings; null, the default: the Agent's own level
   * (`reasoning`; Owner decision 2026-12-24, migrations 184 and 186). A run is made at each
   * one's effective level on the model (models/resolve.ts `callLevel`), and the others' numbers hold for that level.
   */
  othersReasoning: ReasoningLevel | null;
  proactiveReasoning: ReasoningLevel | null;
  model: AgentModel;
  paused: boolean;
  deleted: boolean;
  /** The site's operator turned it off (`agents.disabled_at`): to everyone but its owner it is gone. */
  operatorDisabled: boolean;
  /** The Agent's dedicated conversation with its owner (`agent_conversations`). */
  conversationId: string;
  createdAt: Date;
}

interface AgentDbRow {
  id: string;
  owner_id: string;
  handle: string;
  name_part: string;
  name: string;
  avatar_version: number;
  intro: string;
  field: string;
  persona: string;
  persona_version: number;
  reply_mode: ReplyMode;
  group_mentions: GroupMentions;
  chain_budget_micro: string;
  proactive: boolean;
  proactive_level: ProactiveLevel;
  memory: boolean;
  memory_ask: boolean;
  shared_notes: boolean;
  whisper_elsewhere: boolean;
  web_search: boolean;
  learned_digest: boolean;
  owner_appellation: string | null;
  reasoning: ReasoningLevel;
  others_reasoning: ReasoningLevel | null;
  proactive_reasoning: ReasoningLevel | null;
  model_source: "site" | "provider" | null;
  site_model_id: string | null;
  provider_id: string | null;
  provider_model: string | null;
  paused: boolean;
  deleted: boolean;
  operator_disabled: boolean;
  conversation_id: string;
  created_at: Date;
}

const COLUMNS = `select p.id, p.owner_id, ${handleOf("p")} as handle, p.handle::text as name_part, p.display_name as name, p.avatar_version, a.intro, a.field, a.persona,
       a.persona_version, a.reply_mode, a.group_mentions, a.chain_budget_micro::text,
       a.proactive, a.proactive_level, a.memory, a.memory_ask, a.shared_notes, a.whisper_elsewhere, a.web_search, a.learned_digest, a.owner_appellation, a.reasoning, a.others_reasoning, a.proactive_reasoning, a.model_source, a.site_model_id, a.provider_id, a.provider_model,
       a.paused, a.deleted_at is not null as deleted, a.disabled_at is not null as operator_disabled, ac.conversation_id, a.created_at`;
const FROM = `
  from agents a
  join principals p on p.id = a.principal_id
  join agent_conversations ac on ac.agent_id = a.principal_id`;
const SELECT = `${COLUMNS}${FROM}`;

/** An Agent's model from its `agents` columns (any query that reads them: `model_source`, `site_model_id`, `provider_id`, `provider_model`). */
export const agentModelOf = (r: {
  model_source: "site" | "provider" | null;
  site_model_id: string | null;
  provider_id: string | null;
  provider_model: string | null;
}): AgentModel =>
  r.model_source === "site"
    ? { source: "site", id: r.site_model_id! }
    : r.model_source === "provider"
      ? { source: "provider", providerId: r.provider_id!, model: r.provider_model! }
      : null;

function toAgent(r: AgentDbRow): AgentRow {
  const model = agentModelOf(r);
  return {
    id: r.id,
    ownerId: r.owner_id,
    handle: r.handle,
    namePart: r.name_part,
    name: r.name,
    avatarVersion: r.avatar_version,
    intro: r.intro,
    field: r.field,
    persona: r.persona,
    personaVersion: r.persona_version,
    replyMode: r.reply_mode,
    groupMentions: r.group_mentions,
    chainBudgetMicro: BigInt(r.chain_budget_micro),
    proactive: r.proactive,
    proactiveLevel: r.proactive_level,
    memory: r.memory,
    memoryAsk: r.memory_ask,
    sharedNotes: r.shared_notes,
    whisperElsewhere: r.whisper_elsewhere,
    webSearch: r.web_search,
    learnedDigest: r.learned_digest,
    ownerAppellation: r.owner_appellation,
    reasoning: r.reasoning,
    othersReasoning: r.others_reasoning,
    proactiveReasoning: r.proactive_reasoning,
    model,
    paused: r.paused,
    deleted: r.deleted,
    operatorDisabled: r.operator_disabled,
    conversationId: r.conversation_id,
    createdAt: r.created_at,
  };
}

/** The `agents` columns that say which model, in the order of `modelParams`. */
export function modelParams(model: AgentModel): [string | null, string | null, string | null, string | null] {
  if (model === null) return [null, null, null, null];
  return model.source === "site" ? ["site", model.id, null, null] : ["provider", null, model.providerId, model.model];
}

/**
 * Locks the `agents` rows of `agentIds` in ONE statement, in id order (the lock order: Agents' rows in one statement, in id
 * order; errands plan, Lock order), `for no key update` as conversations/store.ts `lockConversation` says. An empty list does nothing.
 * It takes no conversation row: that is the caller's to take first.
 */
export async function lockAgents(t: Tx, agentIds: readonly string[]): Promise<void> {
  if (agentIds.length === 0) return;
  await t.query("select principal_id from agents where principal_id = any($1::uuid[]) order by principal_id for no key update", [agentIds]);
}

/**
 * The Agents taking part in social conversation `conversationId` (its `social_pairs` row's parties that are Agents), locked as
 * `lockAgents` locks them; their ids in id order. None for a conversation that is not a social one.
 */
export async function lockAgentsOf(t: Tx, conversationId: string): Promise<string[]> {
  const { rows } = await t.query<{ principal_id: string }>(
    `select a.principal_id from agents a
       join principals p on p.id = a.principal_id and p.kind = 'agent'
       join social_pairs sp on sp.conversation_id = $1 and a.principal_id in (sp.a_id, sp.b_id)
      order by a.principal_id
      for no key update of a`,
    [conversationId],
  );
  return rows.map((r) => r.principal_id);
}

/**
 * Locks one conversation row, then the Agent's `agents` row (both `for no key update`): the order every writer uses (pair lock →
 * one conversation → agents → run rows → accounts). One conversation is locked so; a writer that also writes rows
 * pointing at other conversations (groups) takes those rows `for share` before all of it, in id order, in one statement
 * (conversations/store.ts `lockConversationKeys`, memory/pipeline.ts `lockSwitchGroups`: the memory switch, a group's review or
 * hearsay, a dream's split, undo and confirm of a memory change, the hearsay confirm). Share never waits for share, and
 * the one row locked for itself comes after, so several conversation rows are held then without breaking the order: do not
 * "fix" them into it. The conversation is the one the caller acts in — whatever acts for
 * a run passes the run's own (`agent_runs.conversation_id`) — and by default the Agent's dedicated conversation, which
 * the owner's routes on the Agent itself (edit, pause, resume, delete, avatar, proposals) take. Pause, resume, delete
 * and `postAsAgent` go through it, so the row it returns cannot change until the transaction ends. 404 for an unknown
 * Agent (or conversation). Whose Agent it is is not checked here: `lockOwnedAgent` does that for the owner's routes;
 * nor whether the Agent is in that conversation: its caller knows why it acts there.
 * `standingSql` (external Agents, the seam's `standingSql`, S4R fix round 1 R4): the same locked statement also selects the Agent's
 * external standing, parsed (`external`: null for an in-site Agent) — what `standingOf` reads, with no statement more. Without it the
 * statement is exactly as before.
 */
export async function lockAgent(t: Tx, agentId: string, conversationId?: string, standingSql?: (agentId: string) => string): Promise<AgentRow & WithStanding> {
  let target = conversationId;
  if (target === undefined) {
    const found = await t.query<{ conversation_id: string }>("select conversation_id from agent_conversations where agent_id = $1", [agentId]);
    if (!found.rows[0]) throw notFound();
    target = found.rows[0].conversation_id;
  }
  if (!(await lockConversation(t, target))) throw notFound();
  const extra = standingSql === undefined ? "" : `, ${standingSql("p.id")} as external`;
  const { rows } = await t.query<AgentDbRow & { external?: unknown }>(`${COLUMNS}${extra}${FROM} where a.principal_id = $1 for no key update of a`, [agentId]);
  if (!rows[0]) throw notFound();
  return standingSql === undefined ? toAgent(rows[0]) : { ...toAgent(rows[0]), external: parseStanding(rows[0].external ?? null) };
}

/** `lockAgent` for its owner's routes: 404, exactly as for an unknown id, when it is anybody else's. */
export async function lockOwnedAgent(t: Tx, ownerId: string, agentId: string): Promise<AgentRow> {
  const owned = await readOwnedAgent(t, ownerId, agentId);
  if (!owned) throw notFound();
  return lockAgent(t, agentId);
}

/** Agent `agentId` when it is neither paused nor deleted (whoever owns it: background work reads it so); else null. */
export async function liveAgent(q: Queryable, agentId: string): Promise<AgentRow | null> {
  const owner = await q.query<{ owner_id: string }>("select owner_id from principals where id = $1", [agentId]);
  if (!owner.rows[0]) return null;
  const agent = await readOwnedAgent(q, owner.rows[0].owner_id, agentId);
  return agent && !agent.paused && !agent.deleted ? agent : null;
}

/**
 * Agent `agentId` when it is `ownerId`'s, else null. `standingSql` (external Agents, the seam's `standingSql`): the same one statement
 * also selects the Agent's external standing (raw, `external`: null for an in-site Agent) — so a route that has the seam knows whether
 * the Agent is external with no statement more. Without it the statement is exactly as before.
 */
export async function readOwnedAgent(q: Queryable, ownerId: string, agentId: string): Promise<AgentRow | null>;
export async function readOwnedAgent(q: Queryable, ownerId: string, agentId: string, standingSql: (agentId: string) => string): Promise<(AgentRow & { external: unknown }) | null>;
export async function readOwnedAgent(q: Queryable, ownerId: string, agentId: string, standingSql?: (agentId: string) => string): Promise<(AgentRow & { external?: unknown }) | null> {
  const extra = standingSql === undefined ? "" : `, ${standingSql("p.id")} as external`;
  const { rows } = await q.query<AgentDbRow & { external?: unknown }>(`${COLUMNS}${extra}${FROM} where a.principal_id = $2 and p.owner_id = $1`, [ownerId, agentId]);
  const r = rows[0];
  if (!r) return null;
  return standingSql === undefined ? toAgent(r) : { ...toAgent(r), external: r.external ?? null };
}

/** The owner's Agents, deleted ones included (flagged), oldest first. */
export async function listOwnedAgents(q: Queryable, ownerId: string): Promise<AgentRow[]> {
  const { rows } = await q.query<AgentDbRow>(`${SELECT} where p.owner_id = $1 order by a.created_at, p.id`, [ownerId]);
  return rows.map(toAgent);
}

/**
 * How many Agents an account of `tier` may have that are not deleted: what `AGENT_TIERS` gives it, and for a tier the
 * configuration does not name (an own key of it, so no name an object inherits counts) the `free` number. The one
 * definition: Agent creation and `GET /api/usage` both use it.
 */
export function agentLimit(config: Pick<Config, "agentTiers">, tier: string): number {
  return Object.hasOwn(config.agentTiers, tier) ? config.agentTiers[tier]! : config.agentTiers.free!;
}

/**
 * How many Agents the owner has that are not deleted: what counts against `agentLimit`. In a transaction (creation
 * counts under the owner's account lock) or on the pool (`GET /api/usage`).
 */
export async function countLiveAgents(q: Queryable, ownerId: string): Promise<number> {
  const { rows } = await q.query<{ n: number }>(
    `select count(*)::int as n from agents a join principals p on p.id = a.principal_id where p.owner_id = $1 and a.deleted_at is null`,
    [ownerId],
  );
  return rows[0]!.n;
}

/**
 * 400 `invalid_request` unless the model exists for this owner and the reasoning level suits it: a site model
 * must be in `config.siteModels` and allows its own `reasoning` levels. A provider model must be
 * listed by a provider of this owner (providers/store.ts; a malformed `models` value lists nothing) and routed to one of its
 * interfaces (models/resolve.ts `providerRoute`: an unavailable model is no choice; its levels are those of that interface), with a context
 * larger than the output limit its calls get (`providerDefaultMaxOutputTokens`; a site model's is checked when the
 * configuration loads), and allows `none` only, unless its `reasoning` flag is set: then its
 * resolved levels (`providerAbilities`). With no model chosen yet any level is accepted (it is checked when
 * a model is chosen). A run does not check again and never fails for it: it is made at the Agent's effective level
 * (models/resolve.ts `callLevel`) — the saved one when the model still lists it, else the nearest listed level below it or, failing that, the lowest.
 *
 * A save accepts the levels the picker offers. Older clients and drafts can still ask for the default
 * (`none`). Return the lowest level so a new Agent can start there without reading the model twice.
 * The picker uses what the protocol sends (models/resolve.ts `sendableLevels`: a Gemini model that
 * lists `max` offers `xhigh`, and `max` itself is no choice). Each of `levels` is held to that: the Agent's own level and its two
 * levels for others (`othersReasoning`, `proactiveReasoning`). One exception, so that nothing saved before stops being saveable:
 * a level sent back UNCHANGED for an Agent whose model is unchanged (`saved`) is accepted as it stands — the Agent's own when the
 * model's own list has it (`max` there: it runs as `xhigh`), a level for others always (they were not held to the model before).
 *
 * A site model the back office offers to no new people, or only to someone else (src/site-config.ts: 不给新的人选, 先只给我自己试), is no
 * NEW choice for the owner; `kept` — the caller's word that
 * `model` is the one already saved there (an Agent's model sent back unchanged, the memory model as it is, a persona draft for the form
 * of the caller's Agent that uses it: persona.ts `usedBy`) — accepts it as it stands: what uses it goes on.
 */
export async function assertModelChoice(
  q: Queryable,
  ownerId: string,
  model: AgentModel,
  levels: ReasoningLevel | readonly LevelAsked[],
  config: Pick<Config, "siteModels" | "providerDefaultMaxOutputTokens"> & Partial<Pick<Config, "providerDefaultContextTokens">>,
  kept = false,
): Promise<ReasoningLevel> {
  if (model === null) return "none";
  let listed: readonly ReasoningLevel[];
  let offered: ReasoningLevel[];
  if (model.source === "site") {
    const site = config.siteModels.find((m) => m.id === model.id);
    if (!site || (!offeredTo(site, ownerId) && !kept)) throw new AppError(400, "invalid_request");
    // (Not the stand-in of this minute: what may be chosen does not flip with a rest; the call fits the level to who answers.)
    const called = processors(config.siteModels, site)[0]!;
    listed = called.reasoning;
    offered = siteLevels(called);
  } else {
    // Locked `for key share` (in the caller's transaction): a concurrent delete of the provider waits or has happened. The lock is
    // taken first, in a statement of its own, and the models and interfaces read after it in a new one (a new snapshot under read
    // committed): a save that waited behind an edit routes the model by what that edit wrote, never by the interfaces it removed.
    await q.query("select 1 from providers where id = $1 and owner_id = $2 for key share", [model.providerId, ownerId]);
    const provider = await lockProviderModels(q, ownerId, model.providerId);
    const entry = provider?.models.find((m) => m.name === model.model);
    // Through the interface it is called through (design §3); one no interface can call (unavailable) is no choice.
    const route = provider && entry ? providerRoute(entry, provider.interfaces) : null;
    if (!entry || route === null || providerContext(config, entry) <= config.providerDefaultMaxOutputTokens) throw new AppError(400, "invalid_request");
    const abilities = providerAbilities(entry, route.via);
    listed = abilities.levels;
    offered = abilities.allowed;
  }
  for (const asked of typeof levels === "string" ? [{ level: levels } as LevelAsked] : levels) {
    if (asked.level === "none" || offered.includes(asked.level)) continue;
    if (asked.saved === asked.level && (asked.forOthers === true || (kept && model.source === "site") || listed.includes(asked.level))) continue;
    throw new AppError(400, "invalid_request");
  }
  return offered[0]!;
}

/** A level a save names (`assertModelChoice`). */
export interface LevelAsked {
  level: ReasoningLevel;
  /** The level stored now, for an Agent whose model this save does not change: sent back unchanged it is accepted. */
  saved?: ReasoningLevel;
  /** One of the two levels for others (accepted unchanged whatever the model lists). */
  forOthers?: boolean;
}

export interface AgentPatch {
  name?: string;
  intro?: string;
  field?: string;
  persona?: string;
  replyMode?: ReplyMode;
  groupMentions?: GroupMentions;
  chainBudgetMicro?: bigint;
  proactive?: boolean;
  proactiveLevel?: ProactiveLevel;
  memory?: boolean;
  memoryAsk?: boolean;
  sharedNotes?: boolean;
  whisperElsewhere?: boolean;
  webSearch?: boolean;
  learnedDigest?: boolean;
  ownerAppellation?: string | null;
  reasoning?: ReasoningLevel;
  othersReasoning?: ReasoningLevel | null;
  proactiveReasoning?: ReasoningLevel | null;
  model?: AgentModel;
}

/**
 * Applies an edit to a locked, undeleted Agent, and is the one place that writes a persona: one that differs from the stored one is a new
 * version, and so is one its owner `confirmed` as it was. What the Agent wrote of itself is asked about beside a new version within the hour
 * (memory/self-writer.ts). The words of the Agent that the edit does not change are not written again: one that did not open (words/lock.ts)
 * stays as it lies, and holds up no other setting.
 */
export async function updateAgent(t: Tx, current: AgentRow, patch: AgentPatch, confirmed = false): Promise<AgentRow> {
  const next = { ...current, ...patch };
  const newWords = (of: "intro" | "field" | "persona") => (sentBack(next[of], current[of]) ? null : next[of]);
  const newCall = !sentBack(next.ownerAppellation, current.ownerAppellation);
  const personaVersion = current.personaVersion + Number(confirmed || newWords("persona") !== null);
  await t.query(
    `update agents set intro = coalesce($2, intro), field = coalesce($3, field), persona = coalesce($4, persona), persona_version = $5, reply_mode = $6, group_mentions = $7,
            reasoning = $8, model_source = $9, site_model_id = $10, provider_id = $11, provider_model = $12, chain_budget_micro = $13,
            owner_appellation = case when $24::boolean then $14 else owner_appellation end, proactive = $15, proactive_level = $16, memory = $17, memory_ask = $18, shared_notes = $19,
            whisper_elsewhere = $20, web_search = $21, others_reasoning = $22, proactive_reasoning = $23, learned_digest = $25,
            self_next_at = case when persona_version = $5 then self_next_at else least(self_next_at, now() + interval '1 hour') end
      where principal_id = $1`,
    [
      current.id,
      newWords("intro"),
      newWords("field"),
      newWords("persona"),
      personaVersion,
      next.replyMode,
      next.groupMentions,
      next.reasoning,
      ...modelParams(next.model),
      next.chainBudgetMicro.toString(),
      newCall ? next.ownerAppellation : null,
      next.proactive,
      next.proactiveLevel,
      next.memory,
      next.memoryAsk,
      next.sharedNotes,
      next.whisperElsewhere,
      next.webSearch,
      next.othersReasoning,
      next.proactiveReasoning,
      newCall,
      next.learnedDigest,
    ],
  );
  const avatarVersion = next.name !== current.name ? await updateDisplayName(t, current.id, next.name) : current.avatarVersion;
  return { ...next, personaVersion, avatarVersion };
}

/**
 * Sets `paused` or deletes (`deleted_at`, irreversible) on a locked Agent; true when something changed. A delete also deletes
 * its rolling summary of its own conversation (agents/summary/; its groups' go as it leaves them, group-leave.ts), and its look
 * (look-store.ts `dropLook`: the picture and the description; the files held in `pending_blobs` in this transaction, their keys pushed
 * onto `droppedFiles` for the caller to discard after commit — the sweep deletes them if it does not); and it stops the Agent's timers.
 */
export async function setAgentState(t: Tx, agent: AgentRow, change: { paused: boolean } | { deleted: true }, droppedFiles: string[] = []): Promise<boolean> {
  if ("deleted" in change) {
    if (agent.deleted) return false;
    await t.query("update agents set deleted_at = now() where principal_id = $1", [agent.id]);
    await forgetSummaries(t, agent.conversationId, [agent.id]);
    await stopTimersOf(t, agent.id);
    droppedFiles.push(...((await dropLook(t, agent.id)) ?? []));
    return true;
  }
  if (agent.paused === change.paused) return false;
  await t.query("update agents set paused = $2 where principal_id = $1", [agent.id, change.paused]);
  return true;
}

/** How many people and Agents one Agent may have an appellation for. */
export const MAX_APPELLATIONS = 100;

/**
 * SQL: principal `target` and Agent `agent` (expressions) are both current members of one open group now — one of the
 * ways a target may be named (`setAppellation`), and the only way an Agent's is shown (`appellationEntriesOf`).
 */
const inAGroupWith = (target: string, agent: string): string =>
  `exists (select 1 from memberships tm
             join memberships am on am.conversation_id = tm.conversation_id
             join conversations c on c.id = tm.conversation_id
            where tm.principal_id = ${target} and tm.left_seq is null and am.principal_id = ${agent} and am.left_seq is null
              and c.type = 'group' and c.closed_at is null)`;

/**
 * An appellation as the owner's view lists it: its target as they are now. A deleted Agent's name and handle are null;
 * so are those of someone else's Agent (its owner's to change) while it is in no group with this Agent. A person, and
 * the owner's own other Agents, are always shown. A row stays when blanked, and can be removed.
 */
export interface AppellationEntry {
  principalId: string;
  kind: "human" | "agent";
  handle: string | null;
  name: string | null;
  appellation: string;
}

/**
 * The appellations of each of `agentIds`, by target handle (every row: a target that no longer qualifies stays listed;
 * an Agent's shown as `AppellationEntry` says); an Agent without any has an empty list. Memberships are read only when
 * someone else's Agent (not deleted) is among the targets — most views name none, and an Agent's view never waits on
 * the group tables for nothing.
 */
export async function appellationEntriesOf(q: Queryable, agentIds: readonly string[]): Promise<Map<string, AppellationEntry[]>> {
  const found = new Map<string, AppellationEntry[]>(agentIds.map((id) => [id, []]));
  if (agentIds.length === 0) return found;
  const { rows } = await q.query<AppellationEntry & { agent_id: string; gone: boolean; theirs: boolean }>(
    `select aa.agent_id, p.id as "principalId", p.kind, ${handleOf("p")} as handle, p.display_name as name, aa.appellation,
            ta.deleted_at is not null as gone, p.kind = 'agent' and p.owner_id <> a.owner_id as theirs
       from agent_appellations aa
       join principals p on p.id = aa.principal_id
       join principals a on a.id = aa.agent_id
       left join agents ta on ta.principal_id = p.id
      where aa.agent_id = any($1::uuid[])
      order by handle, p.id`,
    [agentIds],
  );
  // Someone else's Agent is shown only while it is in a group with this one.
  const toCheck = rows.filter((r) => r.theirs && !r.gone);
  const together = new Set<string>();
  if (toCheck.length > 0) {
    const met = await q.query<{ agent_id: string; principal_id: string }>(
      `select aa.agent_id, aa.principal_id from agent_appellations aa
        where aa.agent_id = any($1::uuid[]) and aa.principal_id = any($2::uuid[]) and ${inAGroupWith("aa.principal_id", "aa.agent_id")}`,
      [agentIds, toCheck.map((r) => r.principalId)],
    );
    for (const r of met.rows) together.add(`${r.agent_id} ${r.principal_id}`);
  }
  for (const { agent_id, gone, theirs, ...entry } of rows) {
    const hidden = gone || (theirs && !together.has(`${agent_id} ${entry.principalId}`));
    found.get(agent_id)?.push(hidden ? { ...entry, handle: null, name: null } : entry);
  }
  return found;
}

/**
 * Sets (or replaces) what the locked, undeleted `agent` calls `targetId`. The target is a person or an Agent that is
 * neither the Agent nor its owner and is the owner's friend or a current member of a group (not closed) the Agent is
 * in; anything else, a principal that does not exist included, is 404 `not_found`. 409 `too_many` for a target that
 * would be the 101st; replacing one of the 100 is fine. False when it was called so already: nothing changed.
 */
export async function setAppellation(t: Tx, agent: AgentRow, targetId: string, appellation: string): Promise<boolean> {
  const qualifies = await t.query(
    `select 1 from principals p
      where p.id = $1 and p.id <> $2 and p.id <> $3
        and (exists (select 1 from friendships f where f.a_id = least($3::uuid, p.id) and f.b_id = greatest($3::uuid, p.id))
             or ${inAGroupWith("p.id", "$2")})`,
    [targetId, agent.id, agent.ownerId],
  );
  if (!qualifies.rowCount) throw notFound();
  const { rows } = await t.query<{ n: number; now: string | null }>(
    `select (select count(*)::int from agent_appellations where agent_id = $1) as n,
            (select x.appellation from agent_appellations x where x.agent_id = $1 and x.principal_id = $2) as now`,
    [agent.id, targetId],
  );
  const { n, now } = rows[0]!;
  if (now === appellation) return false;
  if (now === null && n >= MAX_APPELLATIONS) throw new AppError(409, "too_many");
  await t.query(
    `insert into agent_appellations (agent_id, principal_id, appellation) values ($1, $2, $3)
     on conflict (agent_id, principal_id) do update set appellation = excluded.appellation`,
    [agent.id, targetId, appellation],
  );
  return true;
}

/** Removes what `agentId` calls `targetId`; false when there was no such row. */
export async function removeAppellation(t: Tx, agentId: string, targetId: string): Promise<boolean> {
  const { rowCount } = await t.query("delete from agent_appellations where agent_id = $1 and principal_id = $2", [agentId, targetId]);
  return (rowCount ?? 0) > 0;
}
