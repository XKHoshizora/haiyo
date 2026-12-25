import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { formatPoints, MICRO_PER_POINT, pointsBetween } from "../accounts/store.ts";
import { mailNewReport } from "../admin/report-notice.ts";
import { mailPolicy } from "../auth/mailer.ts";
import { PROACTIVE_LEVELS, REASONING_LEVELS } from "../config.ts";
import type { Tx } from "../db.ts";
import { AppError, notFound } from "../errors.ts";
import { perPrincipalLimit, type PrincipalLimit } from "../limits.ts";
import { discardPendingOf } from "../memory/apply.ts";
import { forgetSelf } from "../memory/self.ts";
import { lockSwitchGroups, memorySwitched, SwitchAgain } from "../memory/pipeline.ts";
import { count } from "../memory/stats.ts";
import { chosenModel } from "../models/choice.ts";
import { wireMessageSchema } from "../messages/model.ts";
import { toWireFor } from "../messages/read.ts";
import { modelsUsable } from "../models/resolve.ts";
import { companyOf } from "../conversations/system.ts";
import { externalWire, markOf } from "../messages/principals.ts";
import { avatarBudget, registerAvatarPut, registerRawImagePut, storeAvatar } from "../principals/avatar-upload.ts";
import { socialOnSql } from "../social/reach.ts";
import { parseStanding, type ExternalStanding } from "./external/authority.ts";
import { PRODUCTS, standingSql, type Product } from "./external/kind.ts";
import { detachForDelete } from "./external/pairing.ts";
import { reported, REPORT_NOTE_MAX } from "../social/reports.ts";
import type { LookAudience } from "../sync/hub.ts";
import { NAME_PART_PATTERN, swapAvatarKey } from "../principals/store.ts";
import { drawingOnMessage } from "../images/records.ts";
import { agentName, positiveInt, userText, uuidParam } from "../schemas.ts";
import { requirePrincipal } from "../session.ts";
import { pushWhispers } from "../whispers/routes.ts";
import { expireOfAgent } from "../whispers/store.ts";
import { rememberAbout } from "../memory/about.ts";
import { createAgent, queueConfirmation, resetTopic } from "./conversation.ts";
import { leaveGroupsOfDeleted } from "./group-leave.ts";
import { discardLookFiles, dropLook, LOOK_MAX_BYTES, LOOK_MIME, LOOK_SIZES, lookFileFor, lookViewsOf, readLookFile, saveLookDescription, type LookSize, type LookView } from "./look-store.ts";
import { FIRST_LOOK_STATES, firstLookStatus, inviteFirstLook, lookPrice, requestFirstLook } from "./first-look.ts";
import { ownLook as ownLookOf, setLook } from "./set-look.ts";
import { draftLookDescription } from "./look-writer.ts";
import { reportLook } from "./look-moderation.ts";
import { aboutItem, ABOUT_MAX, agentField, agentIntro, agentPersona, confirmProposal, discardProposal, draftPersona, proposedPersona, recordNotKept } from "./persona.ts";
import { endWhatPauseMissed, interruptRuns, wireRunSchema } from "./runs.ts";
import { leaveAgentGroups, lockGroupsForDeletion, publishGroupChange } from "../social/agent-groups.ts";
import { endFriendshipsOfAgent } from "../social/friendships.ts";
import { hasVerticalSpace } from "./runtime/prompt.ts";
import {
  appellationEntriesOf,
  assertModelChoice,
  GROUP_MENTIONS,
  type LevelAsked,
  listOwnedAgents,
  lockAgent,
  lockOwnedAgent,
  readOwnedAgent,
  removeAppellation,
  setAgentState,
  setAppellation,
  updateAgent,
  type AgentPatch,
  type AgentRow,
  type AppellationEntry,
} from "./store.ts";
import { activityPage, activityParams, ownerActivity } from "./activity.ts";
import { siteOffersWebSearch } from "./tools/web/engine.ts";

const empty = z.object({});
const idParams = z.object({ id: uuidParam });
/**
 * The target is any text here (as long as the router takes a path segment): one that is no id is 404 (`editAppellations`),
 * never 400, which would tell it apart from an id the Agent's owner may not name.
 */
const appellationParams = z.object({ id: uuidParam, principalId: z.string() });

/** An Agent's model, `null` until one is chosen. */
const modelChoice = (providerId: z.ZodType<string>) => chosenModel(providerId).nullable();
const model = modelChoice(uuidParam);
const replyMode = z.enum(["always", "mention"]);
const groupMentions = z.enum(GROUP_MENTIONS);
const reasoning = z.enum(REASONING_LEVELS);
const intro = agentIntro;
const field = agentField;
const persona = agentPersona;
const proposalParams = z.object({ id: uuidParam, proposalId: uuidParam });

/** `chainBudget`'s bounds and default, in micro-points: 1 to 100 000 points, 50 unless its owner says otherwise. */
const CHAIN_BUDGET_MIN = MICRO_PER_POINT;
const CHAIN_BUDGET_MAX = 100_000n * MICRO_PER_POINT;
const DEFAULT_CHAIN_BUDGET = 50n * MICRO_PER_POINT;
/**
 * `chainBudget` as a request gives it: a decimal string of points (no sign, no exponent, at most 6 fraction digits, as
 * money is on the wire) from 1 to 100 000; micro-points once parsed.
 */
const chainBudget = pointsBetween(CHAIN_BUDGET_MIN, CHAIN_BUDGET_MAX);

/**
 * The owner's settings for proactive replies (an Agent answering in a group nobody called it in): `proactive` and how readily
 * (`proactiveLevel`). What they may cost is the owner's one number for others' use (metering/others.ts), never the Agent's own.
 */
const proactiveLevel = z.enum(PROACTIVE_LEVELS);

/**
 * How many times `PATCH /api/agents/:id` runs its transaction when the memory switch has to run it again (memory/pipeline.ts
 * `SwitchAgain`: memory switched by another request since it looked, or the Agent joined a group in between). Each needs a race
 * that ends within milliseconds; the last try waits for a group as for any lock.
 */
const SWITCH_TRIES = 3;

/**
 * 409 `proactive_unavailable` when `proactive` turns on (`on`) while the judgement model is not configured. An Agent
 * that already is proactive stays so when the configuration goes away (it is inert); edits of its other fields, and
 * turning it off, are never refused.
 */
function assertProactiveAvailable(config: { judge: unknown }, on: boolean | undefined): void {
  if (on === true && config.judge === null) throw new AppError(409, "proactive_unavailable");
}

/**
 * What an Agent calls its owner or someone else (`ownerAppellation`, the body of `PUT …/appellations/:principalId`):
 * one-line user text (`userText`: trimmed, 1 to 20 characters, no control character, NUL included, and no lone
 * surrogate), and no other vertical space either (`hasVerticalSpace`: the line and paragraph separators). An empty one
 * is not a way to clear `ownerAppellation`: `null` is.
 */
const appellationSchema = userText(1, 20, { singleLine: true }).refine((s) => !hasVerticalSpace(s), "one line");
const ownerAppellation = appellationSchema.nullable();

/** What an owner may say of an Agent when creating it, and change later (`PATCH`): each optional in both. */
const agentSettings = {
  intro: intro.optional(),
  field: field.optional(),
  persona: persona.optional(),
  replyMode: replyMode.optional(),
  groupMentions: groupMentions.optional(),
  chainBudget: chainBudget.optional(),
  proactive: z.boolean().optional(),
  proactiveLevel: proactiveLevel.optional(),
  memory: z.boolean().optional(),
  memoryAsk: z.boolean().optional(),
  sharedNotes: z.boolean().optional(),
  whisperElsewhere: z.boolean().optional(),
  webSearch: z.boolean().optional(),
  ownerAppellation: ownerAppellation.optional(),
  reasoning: reasoning.optional(),
  /** The level of its replies for others, and of its proactive replies (Owner decision 2026-11-26): any level; the effective one runs. */
  othersReasoning: reasoning.nullable().optional(),
  proactiveReasoning: reasoning.nullable().optional(),
  model: model.optional(),
};

/**
 * The owner's view of the Agent's look (design 2026-12-07 §6): null while there is no picture (and no takedown hold). `description` is
 * shown to the owner alone; `source` says who wrote it (null: none); `job` is the description writer's state for this revision (history:
 * `no_model` says there was no vision model when that picture came); `writer` whether a description can be drafted from the picture now
 * (看图重写: what `POST …/look/draft` can serve, look-writer.ts `lookWriterReady`; review finding 19).
 */
const lookView = z
  .object({
    revision: z.number(),
    state: z.enum(["none", "private", "shown"]),
    description: z.string(),
    source: z.enum(["owner", "writer"]).nullable(),
    job: z.enum(["idle", "queued", "running", "failed", "no_model", "no_budget"]),
    held: z.boolean(),
    writer: z.boolean(),
  })
  .nullable();

const agentView = z.object({
  id: z.string(),
  handle: z.string(),
  name: z.string(),
  avatarVersion: z.number(),
  intro: z.string(),
  field: z.string(),
  persona: z.string(),
  personaVersion: z.number(),
  replyMode,
  groupMentions,
  chainBudget: z.string(),
  proactive: z.boolean(),
  proactiveLevel,
  /** The site's operator turned it off (`agent:disable`): it answers nobody but its owner until it is turned on again. The owner's view only. */
  operatorDisabled: z.boolean(),
  memory: z.boolean(),
  memoryAsk: z.boolean(),
  sharedNotes: z.boolean(),
  whisperElsewhere: z.boolean(),
  /** 联网搜索 (lane websearch): present only while the site offers web search (`GET /api/models` `webSearchAvailable`). */
  webSearch: z.boolean().optional(),
  ownerAppellation: z.string().nullable(),
  appellations: z.array(
    z.object({
      principalId: z.string(),
      kind: z.enum(["human", "agent"]),
      handle: z.string().nullable(),
      name: z.string().nullable(),
      appellation: z.string(),
    }),
  ),
  reasoning,
  /** The owner's view only: the saved levels for others' replies and for proactive ones (the effective level is what runs). */
  othersReasoning: reasoning.nullable(),
  proactiveReasoning: reasoning.nullable(),
  model: modelChoice(z.string()),
  modelUsable: z.boolean(),
  paused: z.boolean(),
  deleted: z.boolean(),
  conversationId: z.string(),
  createdAt: z.string(),
  /**
   * External Agents (design 2026-12-01 §7 `toView`; S8): what the 连接 card shows of an Agent its owner's own product answers for —
   * present only for such an Agent, and only while S8's switch is on (messages/principals.ts `externalWire`).
   */
  external: z
    .object({
      product: z.enum(PRODUCTS),
      mark: z.string(),
      family: z.enum(["local", "hosted"]),
      route: z.enum(["cli", "acp", "plugin", "mcp", "pap"]),
      form: z.enum(["full", "owner_only", "unconfined"]),
      formWhy: z.string().nullable(),
      billing: z.enum(["subscription", "key", "vendor"]),
      billingSeen: z.enum(["subscription", "key", "unknown"]),
      /** §2.2: its connection's generation is live (`canReply`). */
      bound: z.boolean(),
      /** §2.2: bound, and a socket of that generation is authenticated now (the hub's memory, by connectionId). */
      online: z.boolean(),
      /** §3.5 `{公司}`: the company its company line names (conversations/system.ts `companyOf`). */
      processor: z.string(),
      /** §8.4 连接 card: connector / plugin version last reported on the connection; null when none (or hosted). */
      version: z.string().nullable(),
      /** §8.4 连接 card: the machine the owner named at pairing; null for hosted assistants. */
      machine: z.string().nullable(),
      /** §8.4 定时处理: daily times configured on the Agent (empty array when unset). */
      schedule: z.array(z.string()),
      /** Its computer's check of the product failed and no check has passed since: it cannot reply. */
      checkFailed: z.boolean(),
      /** Anthropic did not accept the key its computer's window holds, and no run has answered since (key billing D6): strangers' calls wait. */
      keyRefused: z.boolean(),
      /**
       * The plugin page's own chat is granted on its binding (`external_agents.owner_chat`, docs/design/2026-12-11-dsh-plugin-own-chat.md
       * §How 1): the page on its computer may read and write the owner's chat with it. False for every other Agent.
       */
      ownerChat: z.boolean(),
    })
    .optional(),
  look: lookView,
});

/**
 * The answer of 确认 (fix round, reviews #7 and #8): the Agent, and what was not done as the card said — the 关于你 items not written
 * (`notKept`: `rule`, what the memory writer refuses; `full`, no room) and the 称呼 set in the profile after the card was made, kept in place
 * of the card's (`keptAppellation`). Each absent when there is none.
 */
const confirmedView = agentView.extend({
  notKept: z.array(z.object({ text: z.string(), why: z.enum(["rule", "full"]) })).optional(),
  keptAppellation: z.string().optional(),
});

type ExternalView = NonNullable<z.infer<typeof agentView>["external"]>;

/**
 * SQL (S8): what the owner's view reads of the Agent whose id is the SQL expression `agentId` — S1's standing (agents/external/kind.ts
 * `standingSql`: the one rule of `bound`, form and billing, only the owner's own connection) joined with what the 连接 card shows of its
 * `external_agents` and `external_connections` rows (plus `connectionId`, passed internally to `hub.online(connectionId)` and never sent on
 * the wire); null for an in-site Agent. Spliced as ONE column into the owner query and the locked query the routes make anyway
 * (agents/store.ts `readOwnedAgent`, `lockAgent`), only with S8's switch on.
 */
export const externalViewSql = (agentId: string): string =>
  `(${standingSql(agentId)} || (select jsonb_build_object('product', xv.product, 'family', xv.family, 'route', xv.route, 'formWhy', xv.form_why, 'processor', xv.processor, 'connectionId', xv.connection_id, 'version', xvc.client_version, 'machine', xvc.machine, 'schedule', xv.schedule, 'checkFailed', xvc.check_failed is not distinct from 'self_check_failed', 'keyRefused', xvc.check_failed is not distinct from 'key_refused', 'ownerChat', xv.owner_chat)
      from external_agents xv join principals xvp on xvp.id = xv.agent_id join external_connections xvc on xvc.id = xv.connection_id and xvc.owner_id = xvp.owner_id
     where xv.agent_id = ${agentId}))`;

/**
 * The owner's view of an external Agent from what `externalViewSql` read (`raw`), its standing as the locked row carries it where the
 * route holds that row (`locked`: what is true now under the lock), and whether its computer is connected (`online`, by `connectionId`).
 */
function externalViewOf(raw: unknown, locked: ExternalStanding | null | undefined, online: (connectionId: string) => boolean): ExternalView | undefined {
  // Not external (any more, under the lock): no view.
  if (raw === null || raw === undefined || locked === null) return undefined;
  const r = raw as {
    product: Product;
    family: ExternalView["family"];
    route: ExternalView["route"];
    formWhy: string | null;
    processor: string | null;
    connectionId: string;
    version: string | null;
    machine: string | null;
    schedule: unknown;
    checkFailed: boolean;
    keyRefused: boolean;
    ownerChat?: boolean;
  };
  const s = locked ?? parseStanding(raw)!;
  const schedule = Array.isArray(r.schedule) ? r.schedule.filter((t): t is string => typeof t === "string") : [];
  return {
    product: r.product,
    mark: markOf(r.product),
    family: r.family,
    route: r.route,
    form: s.form,
    formWhy: r.formWhy ?? null,
    billing: s.billing,
    billingSeen: s.billingSeen,
    bound: s.bound,
    online: s.bound && online(r.connectionId),
    processor: companyOf({ product: r.product, processor: r.processor }),
    version: r.version ?? null,
    machine: r.machine ?? null,
    schedule,
    checkFailed: r.checkFailed === true,
    keyRefused: r.keyRefused === true,
    ownerChat: r.ownerChat === true,
  };
}

/**
 * §2.1: what an external Agent is not offered — a model (the site cannot see its product's; `agents_external_no_model`), and the switches
 * that make replies or use the site's tools (`proactive`, `whisper_elsewhere`, `web_search`): naming a model, or turning one of those on,
 * is 409 `not_offered`. Turning them off, and every other setting, is as for any Agent.
 */
function assertOffered(current: AgentRow, body: { model?: unknown; proactive?: boolean; whisperElsewhere?: boolean; webSearch?: boolean }): void {
  const on = (asked: boolean | undefined, now: boolean) => asked === true && !now;
  if ((body.model !== undefined && body.model !== null) || on(body.proactive, current.proactive) || on(body.whisperElsewhere, current.whisperElsewhere) || on(body.webSearch, current.webSearch)) {
    throw new AppError(409, "not_offered");
  }
}

/**
 * An Agent as its owner sees it, with its configuration (persona, model, `groupMentions`, …), which nobody else is shown,
 * what it calls its owner and the people and Agents the owner named (`ownerAppellation`, `appellations`), and whether its
 * model is there to call (`modelUsable`, models/resolve.ts `modelsUsable`). An external Agent's `external` (S8) when given.
 */
const toView = (a: AgentRow, appellations: AppellationEntry[], modelUsable: boolean, web = false, look: z.infer<typeof lookView> = null, external?: ExternalView): z.infer<typeof agentView> => ({
  id: a.id,
  handle: a.handle,
  name: a.name,
  avatarVersion: a.avatarVersion,
  intro: a.intro,
  field: a.field,
  persona: a.persona,
  personaVersion: a.personaVersion,
  replyMode: a.replyMode,
  groupMentions: a.groupMentions,
  chainBudget: formatPoints(a.chainBudgetMicro),
  proactive: a.proactive,
  proactiveLevel: a.proactiveLevel,
  operatorDisabled: a.operatorDisabled,
  memory: a.memory,
  memoryAsk: a.memoryAsk,
  sharedNotes: a.sharedNotes,
  whisperElsewhere: a.whisperElsewhere,
  ...(web ? { webSearch: a.webSearch } : {}),
  ownerAppellation: a.ownerAppellation,
  appellations,
  reasoning: a.reasoning,
  othersReasoning: a.othersReasoning,
  proactiveReasoning: a.proactiveReasoning,
  model: a.model,
  modelUsable,
  paused: a.paused,
  deleted: a.deleted,
  conversationId: a.conversationId,
  createdAt: a.createdAt.toISOString(),
  look,
  ...(external === undefined ? {} : { external }),
});

/** `ownerId`'s Agents as they see them: `GET /api/agents`, and the file of their own data (src/mydata/). */
export async function ownAgents({ db, config, webEngine }: Pick<FastifyInstance["deps"], "db" | "config" | "webEngine">, ownerId: string): Promise<Array<z.infer<typeof agentView>>> {
  const agents = await listOwnedAgents(db, ownerId);
  const ids = agents.map((a) => a.id);
  const named = await appellationEntriesOf(db, ids);
  const usable = await modelsUsable(db, config, ownerId, agents.map((a) => a.model));
  const looks = await lookViewsOf(db, ids);
  // With S8's switch on, attach the owner external view for model-less Agents (every external Agent has model === null by
  // `agents_external_no_model`, so an owner whose Agents all have site/provider models pays zero extra statements).
  const w = externalWire();
  const noModel = w === null ? [] : agents.filter((a) => a.model === null).map((a) => a.id);
  const extBy = new Map<string, ExternalView>();
  if (w !== null && noModel.length > 0) {
    const { rows } = await db.query<{ id: string; external: unknown }>(
      `select p.id, ${externalViewSql("p.id")} as external from principals p where p.id = any($1::uuid[]) and p.owner_id = $2`,
      [noModel, ownerId],
    );
    for (const r of rows) {
      const v = externalViewOf(r.external, undefined, w.online);
      if (v !== undefined) extBy.set(r.id, v);
    }
  }
  return agents.map((a, i) => toView(a, named.get(a.id)!, usable[i]!, siteOffersWebSearch(config, webEngine), ownLookOf(config, looks.get(a.id)), extBy.get(a.id)));
}

const deletedError = () => new AppError(409, "agent_deleted");

/**
 * Every route here is the owner's. Anyone else, and an id that is no Agent, gets the same 404. `draftRuns` holds the run
 * ids of the persona drafts this process is working on (the stale-run sweep leaves them alone); `readLimit` the budget
 * the reads of Agents share with the owner's other reads of their providers and replies. Returns `endDrafts`, for
 * the service's stop: the drafts under way are abandoned, each run ended as recovery would end it (`draftPersona`);
 * resolves once their requests have ended.
 */
export function registerAgentRoutes(
  app: FastifyInstance,
  { draftRuns, readLimit, greeting = true }: { draftRuns: Set<string>; readLimit: PrincipalLimit; greeting?: boolean },
): { endDrafts(): Promise<void> } {
  const { db, config, conversations } = app.deps;
  // Whether the site offers web search now (tools/web/engine.ts `siteOffersWebSearch`): the view shows the Agent's switch only then.
  // Asked at each answer: the engine is there only while it has a key, which the back office may set or clear (app.ts `liveDep`).
  const webNow = (): boolean => siteOffersWebSearch(config, app.deps.webEngine);
  const api = app.withTypeProvider<ZodTypeProvider>();
  /** The owner's view of a look, with whether the writer can draft its description now (read at each answer, as the draft route reads it). */
  const ownLook = (look: LookView | null | undefined): z.infer<typeof lookView> => ownLookOf(config, look);
  /** The owner's view of `agent` (an external one's `external`, S8, as the route read it). */
  const viewOf = async (agent: AgentRow, external?: ExternalView) =>
    toView(
      agent,
      (await appellationEntriesOf(db, [agent.id])).get(agent.id)!,
      (await modelsUsable(db, config, agent.ownerId, [agent.model]))[0]!,
      webNow(),
      ownLook((await lookViewsOf(db, [agent.id])).get(agent.id)),
      external,
    );
  /**
   * `lockOwnedAgent` for the routes that answer the owner's view: with S8's switch off, exactly it. On, its same two statements — the
   * owner query, then `lockAgent` — each with the view's one column (`externalViewSql`): an external Agent's view, its standing as the
   * locked row carries it. Lock order unchanged: the Agent's own conversation's row, then the Agent's.
   */
  const lockOwned = async (t: Tx, ownerId: string, agentId: string): Promise<{ agent: AgentRow; external?: ExternalView }> => {
    const w = externalWire();
    if (w === null) return { agent: await lockOwnedAgent(t, ownerId, agentId) };
    const seen = await readOwnedAgent(t, ownerId, agentId, externalViewSql);
    if (!seen) throw notFound();
    const agent = await lockAgent(t, agentId, undefined, externalViewSql);
    return { agent, external: externalViewOf(seen.external, agent.external, w.online) };
  };

  // Create, edit, pause, resume, delete, avatar, new topics and confirming or discarding a proposal share one budget.
  const writeLimit = perPrincipalLimit(app, 30);
  // Persona drafts (each a model call) have a budget of their own.
  const draftLimit = perPrincipalLimit(app, 5);
  // An Agent's avatar also counts against the avatar budget its owner's own avatar uses (10 a minute).
  const avatarLimit = avatarBudget(app);
  /**
   * The drafts under way, each with what settles once its request has ended: abandoned when the service starts closing
   * (persona.ts `draftPersona`).
   */
  const drafts = new Map<AbortController, Promise<unknown>>();

  api.post(
    "/api/agents",
    {
      schema: {
        params: empty,
        querystring: empty,
        body: z.strictObject({ namePart: z.string().regex(NAME_PART_PATTERN), name: agentName, ...agentSettings, lookPoints: z.string().regex(/^\d{1,9}(\.\d)?$/).optional() }),
        // `greeting`: its first reply, queued (owner, 2026-12-04), so that the chat it lands in shows it from its first frame.
        response: { 201: agentView.extend({ greeting: wireRunSchema.optional(), firstLook: z.enum(FIRST_LOOK_STATES).optional() }) },
      },
    },
    async (req, reply) => {
      const me = await requirePrincipal(req);
      await writeLimit(req, me.id);
      const b = req.body;
      assertProactiveAvailable(config, b.proactive);
      const input = {
        namePart: b.namePart,
        name: b.name,
        intro: b.intro ?? "",
        field: b.field ?? "",
        persona: b.persona ?? "",
        replyMode: b.replyMode ?? "always",
        groupMentions: b.groupMentions ?? "members",
        chainBudgetMicro: b.chainBudget ?? DEFAULT_CHAIN_BUDGET,
        proactive: b.proactive ?? false,
        proactiveLevel: b.proactiveLevel ?? "normal",
        memory: b.memory ?? true,
        memoryAsk: b.memoryAsk ?? false,
        sharedNotes: b.sharedNotes ?? true,
        whisperElsewhere: b.whisperElsewhere ?? true,
        webSearch: b.webSearch ?? true,
        ownerAppellation: b.ownerAppellation ?? null,
        reasoning: b.reasoning ?? "none",
        othersReasoning: b.othersReasoning ?? null,
        proactiveReasoning: b.proactiveReasoning ?? null,
        model: b.model ?? null,
      };
      // 按档案生成: remember the press with the greeting, before the worker can claim it. No call to either model here.
      const { agent, change, greeting: greets, firstLook } = await db.tx(async (t) => {
        const made = await createAgent(t, me.id, input, config, greeting);
        const price = b.lookPoints !== undefined && config.tools.enabled ? lookPrice(app.deps.pictures) : null;
        const firstLook = b.lookPoints === undefined ? undefined : await requestFirstLook(t, made.agent, made.greeting?.run.id, b.lookPoints, price);
        return { ...made, firstLook };
      });
      conversations.publish(change, req.log);
      // Its first reply, queued (it greets its owner): to its owner, and to the worker.
      if (greets) app.agentPort.announce(greets);
      // A new Agent's owner has named nobody. Its greeting's run, queued, with it: the web shows it at once, never waiting for a push
      // that may come before the conversation is held, or for the run's own read.
      const view = toView(agent, [], (await modelsUsable(db, config, me.id, [agent.model]))[0]!, webNow());
      return reply.code(201).send({ ...view, ...(greets ? { greeting: greets.run } : {}), ...(firstLook ? { firstLook } : {}) });
    },
  );

  // A persona written by the model from a name and a line or two (spec 6.7, 2), addressing its owner as they asked when they
  // said (`ownerAppellation`, exactly as on creation: null is not said): returned, never stored (persona.ts).
  api.post(
    "/api/agents/draft-persona",
    {
      schema: {
        params: empty,
        querystring: empty,
        // (`agentId`: the Agent whose form asks, when it is one — persona.ts `DraftInput.agentId`.)
        body: z.strictObject({ name: agentName, intro: intro.optional(), field: field.optional(), ownerAppellation: agentSettings.ownerAppellation, model: chosenModel(uuidParam), agentId: uuidParam.optional() }),
        response: { 200: z.object({ persona: z.string() }) },
      },
    },
    async (req) => {
      const me = await requirePrincipal(req);
      await draftLimit(req, me.id);
      const { name, intro: givenIntro, field: givenField, ownerAppellation: givenAppellation, model: chosen, agentId } = req.body;
      const closing = new AbortController();
      const drafting = draftPersona(
        {
          db,
          config,
          models: app.deps.models,
          log: req.log,
          inFlight: draftRuns,
          release: (runId) => app.agentPort.releaseRun(runId),
          // A reminder about money its settlement recorded, made once committed: pushed to its owner and counted.
          reminded: ({ whisper, metric }) => {
            req.log.info({ metric }, "a reminder about money was made for its owner");
            if (whisper) app.realtime.pushWhisper(whisper);
          },
        },
        me.id,
        { name, intro: givenIntro ?? "", field: givenField ?? "", ownerAppellation: givenAppellation ?? null, model: chosen, ...(agentId === undefined ? {} : { agentId }) },
        closing.signal,
      );
      drafts.set(closing, drafting.catch(() => {}));
      try {
        return { persona: await drafting };
      } finally {
        drafts.delete(closing);
        // Its hold is released (or it never held): a reply held back behind it may be claimed now (port-impl.ts `claimNext`).
        app.agentWorker.wake();
      }
    },
  );

  api.get(
    "/api/agents",
    { schema: { params: empty, querystring: empty, response: { 200: z.object({ agents: z.array(agentView) }) } } },
    async (req) => {
      const me = await requirePrincipal(req);
      await readLimit(req, me.id);
      return { agents: await ownAgents(app.deps, me.id) };
    },
  );

  api.get(
    "/api/agents/:id",
    { schema: { params: idParams, querystring: z.object({ firstLook: z.literal("1").optional() }), response: { 200: agentView.extend({ firstLook: z.enum(FIRST_LOOK_STATES).optional() }) } } },
    async (req) => {
      const me = await requirePrincipal(req);
      await readLimit(req, me.id);
      // With S8's switch on, the same owner query carries the external view's column.
      const w = externalWire();
      const agent = w === null ? await readOwnedAgent(db, me.id, req.params.id) : await readOwnedAgent(db, me.id, req.params.id, externalViewSql);
      if (!agent) throw notFound();
      // The creation page asks until this one drawing ends. Read its outcome first so a successful swap's picture is there too.
      const firstLook = req.query.firstLook ? await firstLookStatus(db, agent.id) : undefined;
      const view = await viewOf(agent, w === null ? undefined : externalViewOf((agent as { external?: unknown }).external, undefined, w.online));
      return firstLook ? { ...view, firstLook } : view;
    },
  );

  api.patch(
    "/api/agents/:id",
    {
      schema: {
        params: idParams,
        querystring: empty,
        // Strict: the name part (so the handle) and the owner are not keys, so naming them is a 400. `catchUp` only with `memory` turned back on.
        // `lookDescription` with `lookRevision`, both or neither: the owner's text for that revision of the look (design 2026-12-07 §4), under
        // the persona's rule and far limit (no shorter cap: the owner's ruling of 2026-12-07); a picture changed since is 409 `look_changed`.
        body: z.strictObject({
          name: agentName.optional(),
          ...agentSettings,
          catchUp: z.boolean().optional(),
          // Whether it may mention what it learned lately (memory/digest.ts; 以后不用说 sets it false, and true takes that back).
          learnedDigest: z.boolean().optional(),
          lookDescription: persona.optional(),
          lookRevision: z.number().int().min(1).max(2_147_483_647).optional(),
        }),
        response: { 200: agentView },
      },
    },
    async (req) => {
      const me = await requirePrincipal(req);
      await writeLimit(req, me.id);
      if ((req.body.lookDescription === undefined) !== (req.body.lookRevision === undefined)) throw new AppError(400, "invalid_request");
      // Turning memory off or on writes rows of the Agent's groups: their rows first, before the Agent's (the lock order;
      // memory/pipeline.ts `lockSwitchGroups`). Only when it switches: a `memory` that is what it already is takes nothing. What it
      // is now is looked at first, outside the transaction. When it switches after all (another request switched it since the look),
      // or the Agent joined a group in between, `memorySwitched` takes the groups it was not given without waiting while the Agent is
      // held; one held by anyone (`SwitchAgain`) runs the transaction again with the groups taken first — at most `SWITCH_TRIES`
      // times, the last one waiting for any group as for any lock.
      const looked = req.body.memory === undefined ? null : await readOwnedAgent(db, me.id, req.params.id);
      let groupsFirst = looked !== null && looked.memory !== req.body.memory;
      // One try: `last`, the switch waits for a group it did not take first as for any lock.
      const once = (last: boolean) => db.tx(async (t) => {
        const groups = groupsFirst ? await lockSwitchGroups(t, me.id, req.params.id) : null;
        const { agent: current, external } = await lockOwned(t, me.id, req.params.id);
        if (current.deleted) throw deletedError();
        if (external !== undefined) assertOffered(current, req.body);
        assertProactiveAvailable(config, req.body.proactive);
        const { chainBudget: budget, catchUp, lookDescription, lookRevision, learnedDigest, ...fields } = req.body;
        // The look's text (the look's row after the Agent's: the lock order of every look write).
        if (lookDescription !== undefined && !(await saveLookDescription(t, current.id, lookRevision!, lookDescription))) throw new AppError(409, "look_changed");
        // Turning memory off or on: what it does to what memory would read, waits for or is waiting on, in this same transaction
        // (memory/pipeline.ts `memorySwitched`). Whether to look back at what was said while it was off is said only when turning it on.
        const switching = req.body.memory !== undefined && req.body.memory !== current.memory;
        if (catchUp !== undefined && !(switching && req.body.memory === true)) throw new AppError(400, "invalid_request");
        const patch: AgentPatch = {
          ...Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)),
          ...(budget === undefined ? {} : { chainBudgetMicro: budget }),
        };
        const next = { ...current, ...patch };
        // The levels this save names, and the Agent's own whenever its model is named: each one the picker offers on the model it
        // will have, or the one stored now sent back unchanged for a model that stays (`assertModelChoice`).
        const sameModel = JSON.stringify(next.model) === JSON.stringify(current.model);
        const asked: LevelAsked[] = [
          ...("model" in patch || "reasoning" in patch ? [{ level: next.reasoning, ...(sameModel ? { saved: current.reasoning } : {}) }] : []),
          ...(["othersReasoning", "proactiveReasoning"] as const).flatMap((key) => {
            const level = key in patch ? next[key] : null;
            return level === null ? [] : [{ level, forOthers: true, ...(sameModel && current[key] !== null ? { saved: current[key] } : {}) }];
          }),
        ];
        if (asked.length > 0) await assertModelChoice(t, me.id, next.model, asked, config, sameModel);
        const updated = await updateAgent(t, current, patch);
        // 以后不用说, or taking it back: its own column, counted (after commit) when it turns off; what it already was changes nothing.
        let muted = false;
        if (learnedDigest !== undefined) {
          const turned = await t.query("update agents set learned_digest = $2 where principal_id = $1 and learned_digest is distinct from $2", [current.id, learnedDigest]);
          muted = (turned.rowCount ?? 0) > 0 && !learnedDigest;
        }
        if (switching) await memorySwitched(t, current, req.body.memory === true, catchUp === true, { groups: groups ?? [], wait: last });
        return { agent: updated, external, muted, renamed: updated.name !== current.name, switched: switching ? { lookBack: req.body.memory === true && catchUp === true } : null };
      });
      let done: Awaited<ReturnType<typeof once>> | undefined;
      for (let attempt = 1; done === undefined; attempt++) {
        try {
          done = await once(attempt === SWITCH_TRIES);
        } catch (err) {
          if (!(err instanceof SwitchAgain) || attempt === SWITCH_TRIES) throw err;
          groupsFirst = true;
        }
      }
      const { agent, external, switched } = done;
      if (done.muted) count(db, "digest_muted");
      // After commit: the reviewer drops what it had waiting for the Agent (and, looking back, reviews its own conversation now).
      if (switched) app.deps.memory?.switched(agent.id, agent.conversationId, switched.lookBack);
      conversations.publish({ messages: [], conversations: [{ conversationId: agent.conversationId, principalIds: [me.id] }] }, req.log);
      app.realtime.pushAgentChanged(me.id, agent.id);
      // Its new name, to everyone it is shown to (a group's members, its friends' owners), as a new avatar is told.
      if (done.renamed) await app.realtime.pushPrincipalChanged(agent.id);
      return viewOf(agent, external);
    },
  );

  /**
   * Pause, resume and delete: under `lockAgent` (the lock `postAsAgent` takes, so no reply is posted once a pause or
   * delete has committed), idempotent, announced to the owner's other tabs when they change something. A resume that
   * changes something ends, before the Agent answers again, the runs its pause could not see (runs.ts
   * `endWhatPauseMissed`), announced and stopped after commit as the pause's are. Once a delete has
   * committed, the Agent leaves every group it is in, a transaction per group (group-leave.ts `leaveGroupsOfDeleted`;
   * also on a repeated delete, which so finishes a leaving that failed), before the answer; a group it could not leave
   * is left by the start-up sweep.
   */
  const stateRoute = (method: "post" | "delete", url: string, change: { paused: boolean } | { deleted: true }) =>
    api[method](
      url,
      // No fields: none, `{}`, or `null`; anything else (an array, a string, text) is a 400.
      { schema: { params: idParams, querystring: empty, body: empty.nullish(), response: { 200: agentView } } },
      async (req) => {
        const me = await requirePrincipal(req);
        await writeLimit(req, me.id);
        // A delete drops the Agent's look in its transaction (store.ts `setAgentState`): the files held there, discarded after commit.
        const droppedFiles: string[] = [];
        // A delete: what each connected person who knows the Agent could see of its look before (read under its lock).
        let lookBefore: LookAudience = new Map();
        const { agent, external, changed, interrupted, whispers, friends, groups } = await db.tx(async (t) => {
          // Agent groups leave in this transaction. Their conversation locks precede the dedicated conversation, the Agent
          // and its friendships. No group run is taken until all those are ours (a pause takes the Agent before the run).
          const leaving = { ownerId: me.id, agentId: req.params.id };
          const groupIds = "deleted" in change ? await lockGroupsForDeletion(t, leaving) : [];
          const { agent: current, external } = await lockOwned(t, me.id, req.params.id);
          // A deleted Agent stays deleted: deleting again is a no-op, anything else is refused.
          if (current.deleted && !("deleted" in change)) throw deletedError();
          // An external Agent is disconnected in the delete's own transaction (external/pairing.ts): a refused delete changes nothing.
          if ("deleted" in change) await detachForDelete(t, req, current.id);
          if ("deleted" in change && !current.deleted) lookBefore = await app.realtime.lookAudience(t, current.id);
          const changed = await setAgentState(t, current, change, droppedFiles);
          // Pausing or deleting ends the Agent's active reply for good, in this transaction (runs.ts); resuming a paused
          // Agent first ends what its pause could not see (`endWhatPauseMissed`). Given the configuration, a pause with errands off
          // reads no errand (runs.ts `interruptRuns`; tests/errands-b-quiet.test.ts counts this route's statements).
          const stopping = "deleted" in change || change.paused;
          // Agent friends (step A §2.3): a deleted Agent is nobody's friend (`gone`) — its friendships' rows after its own row and before
          // any run row (the lock order). A pause ends none.
          const friends = "deleted" in change && changed ? await endFriendshipsOfAgent(t, current.id) : null;
          const groups = await leaveAgentGroups(t, leaving, groupIds);
          const interrupted = stopping
            ? await interruptRuns(t, current, "deleted" in change ? "agent_deleted" : "agent_paused", app.deps.config)
            : changed
              ? await endWhatPauseMissed(t, current)
              : null;
          // A deleted Agent's memory cards that wait for a decision are discarded with it: none is left with buttons that lead nowhere.
          // After the run rows (it takes the owner's account lock): the lock order is agent → run rows → account (runs.ts).
          if ("deleted" in change) await discardPendingOf(t, me.id, current.id);
          // Its appellations go with it: what it called anyone is not kept (rows naming it, another Agent's, stay).
          if ("deleted" in change) await t.query("delete from agent_appellations where agent_id = $1", [current.id]);
          // And so does everything it wrote about itself.
          if ("deleted" in change) await forgetSelf(t, current.id);
          // So are its open whispers, everywhere (src/whispers/): none is left with buttons that lead nowhere.
          const whispers = "deleted" in change ? await expireOfAgent(t, current.id) : [];
          return { agent: { ...current, ...("deleted" in change ? { deleted: true } : change) }, external, changed, interrupted, whispers, friends, groups };
        });
        if (interrupted) {
          // Before answering: from now on nothing of those runs reaches the owner, and their calls are abandoned. A told
          // reply (`告诉他们`) cancelled so: its whisper reads open again, nothing written to it — the run's announcement
          // brings its owner the whisper as it is now (sync/hub.ts).
          app.agentPort.interruptRuns(interrupted.running);
          for (const cancelled of interrupted.cancelled) app.agentPort.announce(cancelled);
          // Errands this pause or delete ended (their lines in the outbox): delivered now, not at the sweep's next pass.
          for (const id of (interrupted as { errands?: string[] }).errands ?? []) app.deps.errands.afterCommit(id);
        }
        if (changed) {
          conversations.publish(
            { messages: [], conversations: [{ conversationId: agent.conversationId, principalIds: [me.id], ...("deleted" in change ? { seatChanged: [me.id] } : {}) }] },
            req.log,
          );
          app.realtime.pushAgentChanged(me.id, agent.id);
        }
        pushWhispers(app.realtime, whispers);
        for (const change of groups) await publishGroupChange(app, change);
        // The pair chats of the friendships its deletion ended shut for both owners, whose friends lists change.
        if (friends && friends.ended > 0) {
          conversations.publish({ messages: [], conversations: friends.chats.map((c) => ({ conversationId: c.conversationId, principalIds: c.ownerIds })) }, req.log);
          app.deps.social.emit([...new Set(friends.chats.flatMap((c) => c.ownerIds))], req.log);
        }
        if (droppedFiles.length > 0) {
          await discardLookFiles(app.deps, droppedFiles, req.log);
          await app.realtime.pushLookChanged(agent.id, lookBefore);
        }
        if ("deleted" in change) {
          // The delete has committed: a failure of the leaving (even of its first query) is not the client's; the start-up sweep finishes it.
          await leaveGroupsOfDeleted({ db, conversations, log: req.log, realtime: app.realtime }, agent.id).catch((err: unknown) =>
            req.log.error({ err, agentId: agent.id }, "a deleted Agent's leaving of its groups failed; the next start finishes it"),
          );
        }
        return viewOf(agent, external);
      },
    );
  stateRoute("post", "/api/agents/:id/pause", { paused: true });
  stateRoute("post", "/api/agents/:id/resume", { paused: false });
  stateRoute("delete", "/api/agents/:id", { deleted: true });

  /**
   * An edit of the owner's appellations for the Agent, under `lockOwnedAgent` (so the count that caps them cannot be
   * outrun): refused for a deleted Agent; a target that is no id at all, whatever its length, is 404 `not_found` — as
   * an id that is nobody's is for a `PUT`, never a 400, which would tell them apart; when `apply` says it changed
   * something, the owner's sockets are told after commit (`agent`) and nobody else is — the people named are not.
   */
  api.get(
    "/api/agents/:id/activity",
    { schema: { params: idParams, querystring: activityParams, response: { 200: activityPage } } },
    async (req) => {
      const me = await requirePrincipal(req);
      const agent = await readOwnedAgent(db, me.id, req.params.id);
      if (!agent || agent.deleted) throw notFound();
      return ownerActivity(db, agent, req.query);
    },
  );

  const editAppellations = async (
    ownerId: string,
    params: { id: string; principalId: string },
    apply: (t: Tx, agent: AgentRow, target: string) => Promise<boolean>,
  ) => {
    const target = uuidParam.safeParse(params.principalId);
    const { agent, external, changed } = await db.tx(async (t) => {
      const { agent: current, external } = await lockOwned(t, ownerId, params.id);
      if (current.deleted) throw deletedError();
      if (!target.success) throw notFound();
      return { agent: current, external, changed: await apply(t, current, target.data) };
    });
    if (changed) app.realtime.pushAgentChanged(ownerId, agent.id);
    return viewOf(agent, external);
  };

  // What the Agent calls someone (store.ts `setAppellation` says who may be named): insert or replace.
  api.put(
    "/api/agents/:id/appellations/:principalId",
    {
      schema: {
        params: appellationParams,
        querystring: empty,
        body: z.strictObject({ appellation: appellationSchema }),
        response: { 200: agentView },
      },
    },
    async (req) => {
      const me = await requirePrincipal(req);
      await writeLimit(req, me.id);
      return editAppellations(me.id, req.params, (t, agent, target) => setAppellation(t, agent, target, req.body.appellation));
    },
  );

  // Takes a name back: 404 when the Agent called them nothing (as an Agent route answers any path that names nothing).
  api.delete(
    "/api/agents/:id/appellations/:principalId",
    { schema: { params: appellationParams, querystring: empty, response: { 200: agentView } } },
    async (req) => {
      const me = await requirePrincipal(req);
      await writeLimit(req, me.id);
      return editAppellations(me.id, req.params, async (t, agent, target) => {
        if (!(await removeAppellation(t, agent.id, target))) throw notFound();
        return true;
      });
    },
  );

  const staleProposal = () => new AppError(409, "stale_proposal");

  /**
   * The one way a proposal changes an Agent (persona.ts `confirmProposal`): the owner's session, under `lockOwnedAgent`.
   * The body may hold the owner's edits of the persona, intro and field, and nothing else (strict: any other key is a
   * 400). A proposal that can no longer be confirmed is 409 `stale_proposal`, answered after its `stale` mark commits.
   * The owner's sockets are told (`agent`) to fetch the Agent, and the proposal cards they show, again.
   */
  api.post(
    "/api/agents/:id/proposals/:proposalId/confirm",
    {
      schema: {
        params: proposalParams,
        querystring: empty,
        body: z
          .strictObject({
            persona: proposedPersona.optional(),
            intro: intro.optional(),
            field: field.optional(),
            appellation: appellationSchema.nullable().optional(),
            about: z.array(aboutItem).max(ABOUT_MAX).optional(),
          })
          .nullish(),
        response: { 200: confirmedView },
      },
    },
    async (req) => {
      const me = await requirePrincipal(req);
      await writeLimit(req, me.id);
      // In one transaction: the Agent changed, its confirmation reply queued (before the account is locked: the lock order), then the
      // card's 关于你 written to the notes as its switches say (memory/about.ts), and what was not written kept on the proposal.
      const done = await db.tx(async (t) => {
        const confirmed = await confirmProposal(t, me.id, req.params.id, req.params.proposalId, req.body ?? {});
        if (!confirmed) return null;
        // Only a site whose judge can read the question and the answer invites at all: nothing is spent on a guess.
        if (app.deps.pictures && config.tools.enabled && app.deps.judge) await inviteFirstLook(t, confirmed.agent);
        const said = await queueConfirmation(t, confirmed.agent, config);
        const { notice, notKept } = await rememberAbout(t, confirmed.agent, confirmed.about, config);
        await recordNotKept(t, confirmed.proposalId, notKept);
        return { agent: confirmed.agent, said, notice, notKept, keptAppellation: confirmed.keptAppellation };
      });
      if (!done) throw staleProposal();
      if (done.notice) {
        conversations.publish({ messages: [done.notice], conversations: [] }, req.log);
        app.deps.memory?.wrote(me.id);
      }
      app.realtime.pushAgentChanged(me.id, done.agent.id);
      if (done.said) app.agentPort.announce(done.said);
      // What 确认 did not do as the card said (fix round, reviews #7 and #8): the 关于你 items not written, and the profile's 称呼 kept.
      return {
        ...(await viewOf(done.agent)),
        ...(done.notKept.length > 0 ? { notKept: done.notKept } : {}),
        ...(done.keptAppellation !== null ? { keptAppellation: done.keptAppellation } : {}),
      };
    },
  );

  // The owner turns a proposal down (persona.ts `discardProposal`): the Agent does not change.
  api.post(
    "/api/agents/:id/proposals/:proposalId/discard",
    { schema: { params: proposalParams, querystring: empty, body: empty.nullish(), response: { 200: z.object({ ok: z.literal(true) }) } } },
    async (req) => {
      const me = await requirePrincipal(req);
      await writeLimit(req, me.id);
      const outcome = await db.tx((t) => discardProposal(t, me.id, req.params.id, req.params.proposalId));
      if (outcome === "stale") throw staleProposal();
      if (outcome === "discarded") app.realtime.pushAgentChanged(me.id, req.params.id);
      return { ok: true as const };
    },
  );

  // A new topic in the Agent's conversation (agents/conversation.ts `resetTopic`): the notice, as a send answers.
  api.post(
    "/api/conversations/:id/topic",
    {
      schema: {
        params: idParams,
        querystring: empty,
        body: empty.nullish(),
        response: { 201: z.object({ message: wireMessageSchema }) },
      },
    },
    async (req, reply) => {
      const me = await requirePrincipal(req);
      await writeLimit(req, me.id);
      const { notice, wire, agentId, made } = await db.tx(async (t) => {
        const { notice, agentId, made } = await resetTopic(t, me.id, req.params.id);
        const [wire] = await toWireFor(t, me.id, [notice], config);
        if (!wire) throw new Error("resetTopic: the owner cannot read the notice just written");
        return { notice, wire, agentId, made };
      });
      if (made) {
        conversations.publish({ messages: [notice], conversations: [] }, req.log);
        // What was said before the new topic is reviewed now, while it is still shown to the reviewer.
        app.deps.memory?.topicReset(agentId, req.params.id);
      }
      return reply.code(201).send({ message: wire });
    },
  );

  // The rules and limits of `PUT /api/me/avatar`, for the Agent's avatar: the avatar budget, and the Agent writes'.
  registerAvatarPut(app, "/api/agents/:id/avatar", idParams, async (req, body) => {
    const me = await requirePrincipal(req);
    await writeLimit(req, me.id);
    await avatarLimit(req, me.id);
    const id = (req.params as { id: string }).id;
    const seen = await readOwnedAgent(db, me.id, id);
    if (!seen) throw notFound();
    if (seen.deleted) throw deletedError();
    await storeAvatar(app, req.log, body, async (t, key) => {
      const current = await lockOwnedAgent(t, me.id, id);
      if (current.deleted) throw deletedError();
      return swapAvatarKey(t, id, key);
    });
    app.realtime.pushAgentChanged(me.id, id);
    await app.realtime.pushPrincipalChanged(id);
  });

  // ── The Agent's look (design docs/design/2026-12-07-agent-look.md; look-store.ts) ─────────────────────────────────────────────────
  const lookAnswer = z.object({ look: lookView });

  // A new picture's budgets, whatever brings it: the avatar budget (10 a minute) and the Agent writes' budget.
  const lookUploadBudgets = async (req: FastifyRequest, principalId: string): Promise<void> => {
    await writeLimit(req, principalId);
    await avatarLimit(req, principalId);
  };
  /** The caller's Agent `id`, read before any work on a new picture: anyone else's (or an id that is no Agent) 404, a deleted one 409. */
  const lookOwnersAgent = async (ownerId: string, id: string): Promise<AgentRow> => {
    const seen = await readOwnedAgent(db, ownerId, id);
    if (!seen) throw notFound();
    if (seen.deleted) throw deletedError();
    return seen;
  };
  // The owner's upload, raw bytes up to 8 MB (`setLook`). Its budgets counted before the body is read (`registerRawImagePut`'s `admit`).
  registerRawImagePut(app, "/api/agents/:id/look", idParams, LOOK_MAX_BYTES, lookAnswer, async (req, body) => {
    const me = await requirePrincipal(req);
    const id = (req.params as { id: string }).id;
    await lookOwnersAgent(me.id, id);
    return setLook(app, req.log, me.id, id, body);
  }, lookUploadBudgets);

  // 设为形象 (design 2026-12-10 slice 1): the message, never bytes — a reply in the Agent's own conversation with its owner that carries
  // a picture recorded as that Agent's drawing (images/records.ts `drawingOnMessage`); its stored file goes through `setLook` exactly as
  // an upload's bytes do, under the upload's budgets. The Agent not the caller's: 404; deleted: 409. Another conversation, or no message
  // there the owner reads: 404. A message there that carries no picture this Agent drew: 400 `invalid_request`.
  api.post(
    "/api/agents/:id/look/from-message",
    { schema: { params: idParams, querystring: empty, body: z.object({ conversationId: uuidParam, seq: positiveInt }), response: { 200: lookAnswer } } },
    async (req) => {
      const me = await requirePrincipal(req);
      await lookUploadBudgets(req, me.id);
      const agent = await lookOwnersAgent(me.id, req.params.id);
      if (req.body.conversationId !== agent.conversationId) throw notFound();
      const drawing = await drawingOnMessage(db, { readerId: me.id, agentId: agent.id, conversationId: agent.conversationId, seq: req.body.seq });
      if (drawing === "no_message") throw notFound();
      if (drawing === "not_drawn") throw new AppError(400, "invalid_request");
      // (Its file gone from the store: there is no picture to set.)
      const bytes = await readLookFile(app.deps.blobs, drawing.key);
      if (bytes === null) throw new AppError(400, "invalid_request");
      return setLook(app, req.log, me.id, agent.id, bytes);
    },
  );

  // The owner takes the look away: the next revision, no files, no text (look-store.ts `dropLook`); the files held in the same
  // transaction and deleted after it. `?rev=N`: the revision the owner was shown — another picture current now (replaced elsewhere
  // since) is 409 `look_changed` and nothing changes. Idempotent: without a look nothing changes and nobody is told.
  api.delete(
    "/api/agents/:id/look",
    { schema: { params: idParams, querystring: z.object({ rev: z.string().regex(/^[1-9][0-9]{0,9}$/) }), response: { 200: lookAnswer } } },
    async (req) => {
      const me = await requirePrincipal(req);
      await writeLimit(req, me.id);
      const { dropped, look, before } = await db.tx(async (t) => {
        const current = await lockOwnedAgent(t, me.id, req.params.id);
        if (current.deleted) throw deletedError();
        const before = await app.realtime.lookAudience(t, current.id);
        const dropped = await dropLook(t, current.id, Number(req.query.rev));
        return { dropped, look: (await lookViewsOf(t, [current.id])).get(current.id) ?? null, before };
      });
      if (dropped) {
        await discardLookFiles(app.deps, dropped, req.log);
        app.realtime.pushAgentChanged(me.id, req.params.id);
        await app.realtime.pushLookChanged(req.params.id, before);
      }
      return { look: ownLook(look) };
    },
  );

  // 看图重写: a new draft of the description from the current picture, under the writer's daily budget, returned and never stored (the
  // owner saves it with the form, `PATCH` `lookDescription`). 5 a minute. Refused 409 `look_draft_unavailable` with `reason`: `no_look`,
  // `no_model` (no vision model to call), `no_budget` (the day's budget is spent); a call that gave nothing usable: 502 `look_draft_failed`.
  // `?rev=N`: the revision on the owner's screen — another picture current now is 409 `look_changed`, nothing spent (review LOOK-16);
  // the answer says the revision it describes.
  const lookDraftLimit = perPrincipalLimit(app, 5);
  api.post(
    "/api/agents/:id/look/draft",
    {
      schema: {
        params: idParams,
        querystring: z.object({ rev: z.string().regex(/^[1-9][0-9]{0,9}$/).optional() }),
        response: { 200: z.object({ description: z.string(), revision: z.number() }) },
      },
    },
    async (req) => {
      const me = await requirePrincipal(req);
      await writeLimit(req, me.id);
      await lookDraftLimit(req, me.id);
      const agent = await readOwnedAgent(db, me.id, req.params.id);
      if (!agent) throw notFound();
      if (agent.deleted) throw deletedError();
      const closing = new AbortController();
      const expected = req.query.rev === undefined ? undefined : Number(req.query.rev);
      const drafting = draftLookDescription({ ...app.deps, log: req.log }, me.id, agent.id, closing.signal, expected);
      drafts.set(closing, drafting.catch(() => {}));
      try {
        const drafted = await drafting;
        if ("refused" in drafted) throw new AppError(409, "look_draft_unavailable", { reason: drafted.refused });
        if ("changed" in drafted) throw new AppError(409, "look_changed");
        if ("failed" in drafted) throw new AppError(502, "look_draft_failed");
        return { description: drafted.text, revision: drafted.revision };
      } finally {
        drafts.delete(closing);
      }
    },
  );

  // 举报这张形象 (design §5): a report of revision `revision` — the one the reporter was shown — of the look, with an optional note (the
  // report's far limit, as POST /api/reports). Whoever may see that revision now may report it, the social switch on or off; anything
  // else (another revision, no look, a look not theirs to see, no Agent) is the same 404, so a report tells nobody a look exists. One
  // open report per reporter, Agent and revision: a repeat adds to the first. Five a minute, as POST /api/reports. Never the note in a log.
  const lookReportLimit = perPrincipalLimit(app, 5);
  api.post(
    "/api/agents/:id/look/report",
    {
      schema: {
        params: idParams,
        querystring: empty,
        body: z.object({ revision: z.number().int().min(1).max(2_147_483_647), note: userText(0, REPORT_NOTE_MAX).optional() }),
        response: { 201: reported },
      },
    },
    async (req, reply) => {
      const me = await requirePrincipal(req);
      await lookReportLimit(req, me.id);
      // As an Agent's report: a new one and the owners' notice commit together (src/admin/report-notice.ts).
      const made = await db.tx(async (t) => {
        const r = await reportLook(t, config, { reporterId: me.id, agentId: req.params.id, revision: req.body.revision, note: req.body.note ?? "" });
        if (r?.fresh) await mailNewReport(t, "look", config, mailPolicy(config, req.log));
        return r;
      });
      if (made === null) throw notFound();
      req.log.info({ metric: "look_reported" }, "a look was reported");
      return reply.code(201).send(made);
    },
  );

  /**
   * `GET/HEAD /api/agents/:id/look/{card|full}?rev=N`: the file of that size of the CURRENT revision N, for whoever may see the look
   * (`lookSeenSql`), signed in. Everything else — another revision, no `rev` or one that is no positive whole number, a size that is
   * neither, an id that is no Agent, a look not theirs to see — is the same 404. `private, no-store`, nosniff, sandboxed: a copy is
   * kept by nobody's cache, and a removed picture is not served again.
   */
  const LOOK_HEADERS = {
    "x-content-type-options": "nosniff",
    "cache-control": "private, no-store",
    "content-security-policy": "default-src 'none'; sandbox",
  } as const;
  // `:size` is one of two fixed words, never anything a person wrote (the request log keeps the path: tests/logging.test.ts). A size
  // the schema refuses is attached, not thrown, so it gets the same 404 as everything else rather than the schema's 400.
  const lookFileSchema = {
    params: z.object({ id: z.string(), size: z.enum(Object.keys(LOOK_SIZES) as [LookSize, ...LookSize[]]) }),
    querystring: z.object({ rev: z.string().optional() }),
  };
  const REVISION = /^[1-9][0-9]{0,9}$/;
  type LookFileRequest = { validationError?: Error; params: { id: string; size: LookSize }; query: { rev?: string | undefined } };
  /** The Agent's id and the key of the file asked for, when `viewerId` may have it now; else null. */
  const lookFileKey = async (req: LookFileRequest, viewerId: string): Promise<{ agentId: string; key: string } | null> => {
    if (req.validationError) return null;
    const id = uuidParam.safeParse(req.params.id);
    const { size } = req.params;
    const rev = req.query.rev;
    if (!id.success || rev === undefined || !REVISION.test(rev) || Number(rev) > 2_147_483_647) return null;
    const key = await lookFileFor(db, { agentId: id.data, viewerId, size, revision: Number(rev), socialOn: socialOnSql(config) });
    return key ? { agentId: id.data, key } : null;
  };
  // Served: the viewer knows the Agent now, so its look's changes reach them, its deletion's 0 included (`Hub.pushLookChanged`).
  const served = (agentId: string, viewerId: string) => app.realtime.noteLookOpened(agentId, viewerId);
  // Declared before the GET, so Fastify does not derive a HEAD from it (that one would read the whole file).
  api.head("/api/agents/:id/look/:size", { schema: lookFileSchema, attachValidation: true }, async (req, reply) => {
    const me = await requirePrincipal(req);
    const file = await lookFileKey(req, me.id);
    if (!file) throw notFound();
    served(file.agentId, me.id);
    return reply.headers(LOOK_HEADERS).type(LOOK_MIME).send();
  });
  api.get("/api/agents/:id/look/:size", { schema: lookFileSchema, attachValidation: true }, async (req, reply) => {
    const me = await requirePrincipal(req);
    const file = await lookFileKey(req, me.id);
    const body = file && (await readLookFile(app.deps.blobs, file.key));
    // The rule is asked again once the file is read, before a byte is sent (review LOOK-3): a block, a replacement or a removal that
    // landed while it was read leaves the viewer nothing. (A file's key is never reused, so the same key is the same picture.)
    if (!file || !body || (await lookFileKey(req, me.id))?.key !== file.key) throw notFound();
    served(file.agentId, me.id);
    return reply.headers(LOOK_HEADERS).type(LOOK_MIME).send(body);
  });

  return {
    async endDrafts() {
      for (const closing of drafts.keys()) closing.abort(new Error("the service is closing"));
      await Promise.all(drafts.values());
    },
  };
}
