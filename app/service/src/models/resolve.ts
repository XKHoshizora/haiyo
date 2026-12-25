import type { AgentRow } from "../agents/store.ts";
import { REASONING_LEVELS, type Config, type ReasoningAllowance, type ReasoningLevel, type SiteModel } from "../config.ts";
import type { Queryable } from "../db.ts";
import { catalogue } from "../providers/catalogue.ts";
import { KeyUnreadableError } from "../providers/crypto.ts";
import { contextByPrefix, modelHints, officialPriceUpTo } from "../providers/hints.ts";
import { effectiveBaseUrl, keyMaySend, modelRoute, type ProviderInterfaces, type RouteBasis } from "../providers/interfaces.ts";
import { listProviders, loadProviderForCall, ProviderKeyUnreadable, providerInterfaces, toolsOf, type ProviderModel } from "../providers/store.ts";
import { siteKey, siteModelSlot, type WithSiteKeys } from "../site-keys.ts";
import { answering, siteAudio, siteKeyOrigins, siteUpstream, termsOf } from "../site-takeovers.ts";
export { siteAudio, siteKeyOrigins } from "../site-takeovers.ts";
import { takesAudio } from "./audio.ts";
import type { ModelCall } from "./gateway.ts";

/** An Agent's model, ready to call: where and how, what it can take, and (site models) what it costs. */
export interface Resolved {
  source: "site" | "provider";
  /** What usage records (and `GET /api/usage`) call the model: a site model's id, a provider model's name. */
  name: string;
  /**
   * Everything of a `ModelCall` that comes from the model, the key in plaintext included: hand it to the gateway only.
   * Its `maxOutputTokens` is `outputLimit` at `reasoning`: what the call is sent, and what admission holds for.
   */
  call: Omit<ModelCall, "system" | "messages" | "signal" | "reasoning">;
  contextTokens: number;
  vision: boolean;
  pdf: boolean;
  audioIn?: true;
  /** The levels the model lists (a provider model's saved list, else its current catalogue or protocol levels). */
  reasoningAllowed: readonly ReasoningLevel[];
  /** The Agent's effective level (`callLevel`): what the call is sent at and its output limit is sized for. */
  reasoning: ReasoningLevel;
  /** Site models only. `cachedInputMicroPerToken`: input read from a prompt cache, when the model has a price of its own for it. */
  price?: { inputMicroPerToken: number; outputMicroPerToken: number; cachedInputMicroPerToken?: number };
  tier?: SiteModel["tier"];
  /** Present when a different physical model answered. The saved choice and pot stay with the owner. */
  choiceId?: string;
  sitePrice?: Resolved["price"];
  /** Provider models only (always set for them): the `providers` row the model is on — what its learned ratio is kept under (metering/tokens.ts `ratioKey`). */
  providerId?: string;
  /** The sealed key generation at resolution. Held by the run, never part of the request or of agent_runs.route. */
  keyStamp?: string;
  /**
   * Provider models only (always set for them): the interface the model is called through (providers/interfaces.ts `modelRoute`;
   * `call.protocol` is the same), and why. What was learned of it and its ratio are kept by it (design §8).
   */
  via?: ModelCall["protocol"];
  basis?: RouteBasis | "audio";
  /**
   * Whether its replies may be offered tools (agents/port-impl.ts `begin`): a site model's `tools` (configuration, the
   * operator's); a provider model's unless its entry says `tools: false` (absent: not known yet — offered until a reply
   * finds it unable, `markToolsOff`).
   */
  tools: boolean;
  /** Provider models only: its entry says nothing of tools yet — what a reply whose tool call ran may store (`markToolsOn`). */
  toolsUnknown?: boolean;
}

/**
 * The site model `id` as it can be called: configured, with a key for its use — the one kept in the back office for its slot (its
 * connection's, or that of its `apiKeyEnv`), else the deployment variable of that name (src/site-keys.ts `siteKey`, read now) —, and that
 * key; null when it cannot be. The one statement of a site model's being there (`resolveModel`, `modelsUsable`).
 */
export function siteCallable(config: Pick<Config, "siteModels"> & WithSiteKeys, id: string) {
  const choice = config.siteModels.find(m => m.id === id);
  const found = answering(config, id);
  // A key is never sent to an address on no origin it was entered for: such a model cannot be called (until its key is entered again).
  const site = found && keyMaySend(found.baseUrl, siteKeyOrigins(found)) ? found : undefined;
  // (Its key's use: the slot of ITS connection or variable — models that name one variable share the slot, and so the key.)
  const apiKey = site ? siteKey(config, siteModelSlot(site)) : null;
  return choice && site && apiKey !== null ? { choice, site, apiKey } : null;
}

/** A plan may outlive a publication or a rest. Recheck both tariffs before using prepared attachments or taking a hold. */
export function currentSitePlan(config: Pick<Config, "siteModels"> & WithSiteKeys, plan: Resolved): boolean {
  const now = siteCallable(config, plan.choiceId ?? plan.name);
  if (!now) return false;
  const { choice, site, apiKey } = now;
  const samePrice = (a: Resolved["price"], b: Resolved["price"]) => a?.inputMicroPerToken === b?.inputMicroPerToken &&
    a?.outputMicroPerToken === b?.outputMicroPerToken && a?.cachedInputMicroPerToken === b?.cachedInputMicroPerToken;
  return site.id === plan.name && site.model === plan.call.model && site.baseUrl === plan.call.baseUrl &&
    site.protocol === plan.call.protocol && apiKey === plan.call.apiKey && siteWindow(site) === plan.contextTokens &&
    choice.tier === plan.tier && choice.vision === plan.vision && choice.pdf === plan.pdf && choice.tools === plan.tools &&
    (siteAudio(choice) && siteAudio(site)) === !!plan.audioIn &&
    samePrice(plan.price, termsOf(choice, site)) && samePrice(plan.sitePrice ?? plan.price, termsOf(site, site));
}

/** The model `name` on a provider's list, or undefined: the one statement of a provider model's being there (as above). */
const listedOn = <M extends { name: string }>(models: readonly M[], name: string): M | undefined => models.find((m) => m.name === name);

/**
 * The interface a listed provider model is called through, why, and that interface's effective address (design §2, §3:
 * providers/interfaces.ts `modelRoute`, `effectiveBaseUrl`); null when it cannot be called through any (`unavailable`:
 * declared only on interfaces the provider does not have, or not on an address that listed it). The one statement of a
 * provider model's route, for `resolveModel`, `modelsUsable` and agents/store.ts `assertModelChoice`.
 */
export function providerRoute(model: ProviderModel, interfaces: ProviderInterfaces): { via: ModelCall["protocol"]; basis: RouteBasis; baseUrl: string } | null {
  const route = modelRoute(model, interfaces);
  if (route.via === undefined) return null;
  const endpoint = interfaces.endpoints.find((e) => e.protocol === route.via)!;
  return { via: route.via, basis: route.basis, baseUrl: effectiveBaseUrl(interfaces.baseUrl, interfaces.baseAsTyped, route.via, endpoint.baseUrl) };
}

/**
 * The saved key was not entered for the origin of the address a model would be called at (design §2, §12: interfaces.ts
 * `keyMaySend`), so nothing is called. A `KeyUnreadableError` too: every caller that cannot open a key already stops there
 * and calls nothing, and its owner's way out is the same — save the key again (for that address). A reply ends
 * `address_not_allowed` (agents/port-impl.ts), an owner call (a persona draft, a memory call) is refused 400 `address_not_allowed`
 * (metering/owner-call.ts). Says nothing of the key or the address.
 */
export class KeyOriginError extends KeyUnreadableError {
  constructor() {
    super();
    this.name = "KeyOriginError";
    this.message = "the provider's saved key was not entered for the origin of the address the model is called at: it is not sent there";
  }
}

type RouteConfig = Pick<Config, "siteModels"> & Partial<Pick<Config, "providerDefaultContextTokens" | "providerDefaultMaxOutputTokens">> & WithSiteKeys;

/**
 * Whether each of `models` (models of `ownerId`'s Agents) is there to call, by what `resolveModel` needs besides opening
 * the key (`siteCallable`, `listedOn`, `providerRoute`): a site model still configured with its key variable set, a model
 * still on the list of a provider of the owner's and routed to one of its interfaces (an unavailable one is not: design §3).
 * False with no model chosen: nothing can be called, as `resolveModel` finds too. The
 * owner's view of an Agent (`modelUsable`), whether its failed replies may be tried again (runs.ts `retryable`) and
 * whether it is offered for a reply nobody asked for (proactive/candidates.ts); a reply on a model that is not fails
 * `model_gone`. A provider's saved key that cannot be opened is not looked at (no key is opened here): such an Agent says
 * usable, and its replies fail `provider_rejected` until the key is saved again. One read of the owner's providers when
 * any model is a provider's.
 */
export async function modelsUsable(q: Queryable, config: RouteConfig, ownerId: string, models: ReadonlyArray<AgentRow["model"]>): Promise<boolean[]> {
  return (await modelRoutes(q, config, ownerId, models)).map((route) => route !== null);
}

/** `modelsUsable` of one Agent's model. */
export async function modelUsable(q: Queryable, config: RouteConfig, agent: Pick<AgentRow, "model" | "ownerId">): Promise<boolean> {
  return (await modelsUsable(q, config, agent.ownerId, [agent.model]))[0]!;
}

/** The upstream a provider model is called at: its provider, its interface and that interface's address (design §8). */
export const providerUpstream = (providerId: string, via: ModelCall["protocol"], baseUrl: string): string => `provider:${providerId}:${via}@${baseUrl}`;

/** The provider a recorded route (`routeOf`) called; null for a site model's, or none. */
export const providerOfRoute = (route: string | null | undefined): string | null => /^provider:([^:]+):/.exec(route ?? "")?.[1] ?? null;


/** The mark asks the same question as a reply carrying a recording. A relay answered 200 on
 * Chat having silently dropped the recording. Discovery's saved interfaces (provider_endpoints)
 * tell us where to try Responses. Waiting for proof from this model would mean never trying it:
 * each ordinary turn goes to Chat. Only an OpenAI entry can take audio on Responses (takesAudio).
 * A refusal there still leaves Chat's own answer, including any refusal at its own address. `viaChat`: this reply's recording was
 * refused on Responses and goes to Chat now — its own ability alone decides, before anything is remembered of that refusal. */
export function providerAudio(id: string, model: ProviderModel, interfaces: ProviderInterfaces, viaChat = false) {
  const route = providerRoute(model, interfaces);
  if (!route) return null;
  const listens = (via: ModelCall["protocol"], baseUrl: string) =>
    takesAudio({ upstreamId: providerUpstream(id, via, baseUrl), protocol: via, model: model.name, baseUrl });
  if (route.via === "openai_chat" && !viaChat) {
    const via = "openai_responses";
    const endpoint = interfaces.endpoints.find((e) => e.protocol === via);
    if (endpoint) {
      const baseUrl = effectiveBaseUrl(interfaces.baseUrl, interfaces.baseAsTyped, via, endpoint.baseUrl);
      if (listens(via, baseUrl)) return { via, basis: "audio", baseUrl, keptChat: route.baseUrl } as const;
    }
  }
  return listens(route.via, route.baseUrl) ? route : null;
}

/**
 * A call's route: the upstream it goes to (`upstreamId`: the site model, or the provider, the interface and its address), the
 * protocol and the model's name there. What a run records when it is admitted (metering/admit.ts `admitRun`, `agent_runs.route`),
 * so that a run whose model the upstream refused on that route (`model_refused`, design §7) is tried again only on another one
 * (agents/runs.ts `retryable`, `retryRun`). Holds no key and no secret.
 */
export const routeOf = (call: Pick<ModelCall, "upstreamId" | "protocol" | "model">): string => `${call.upstreamId ?? ""} ${call.protocol} ${call.model}`;

/** What `modelRoutes` puts before the route of a provider's model that has answered there since it was last refused. */
const ANSWERED = /^answered \S+ /;

/** A route of `modelRoutes` as `routeOf` writes it, and as a run records it: without what it says of an answer there. */
export const plainRoute = (route: string): string => route.replace(ANSWERED, "");

/**
 * Each model's route for retry comparison, read without opening any key. A reply supersedes a refusal of the model at the same
 * address, so the route then says so and is another than the refused run's (`plainRoute` where only the address counts).
 * A new key alone does not: the store retires both observations when the key changes.
 * null for one that is not there to call (`modelsUsable` false). One read of the owner's providers when any model is a provider's.
 */
export async function modelRoutes(q: Queryable, config: RouteConfig, ownerId: string, models: ReadonlyArray<AgentRow["model"]>): Promise<Array<string | null>> {
  const providers = models.some((m) => m?.source === "provider") ? await listProviders(q, ownerId) : [];
  return models.map((m) => {
    if (m === null) return null;
    if (m.source === "site") {
      const site = siteCallable(config, m.id)?.site;
      return site ? routeOf({ upstreamId: siteUpstream(site.id), protocol: site.protocol, model: site.model }) : null;
    }
    const provider = providers.find((p) => p.id === m.providerId);
    const listed = provider ? listedOn(provider.models, m.model) : undefined;
    if (listed && config.providerDefaultMaxOutputTokens !== undefined && providerContext(config, listed) <= config.providerDefaultMaxOutputTokens) return null;
    const route = provider && listed ? providerRoute(listed, providerInterfaces(provider)) : null;
    if (!route || !listed) return null;
    const id = routeOf({ upstreamId: providerUpstream(m.providerId, route.via, route.baseUrl), protocol: route.via, model: listed.name });
    const reply = listed.learned?.[route.via]?.reply;
    return reply ? `answered ${reply.at} ${id}` : id;
  });
}

/** `modelRoutes` of one Agent's model. */
export async function modelRouteOf(q: Queryable, config: RouteConfig, agent: Pick<AgentRow, "model" | "ownerId">): Promise<string | null> {
  return (await modelRoutes(q, config, agent.ownerId, [agent.model]))[0]!;
}

/**
 * An Agent's effective level, the one a call is made at: `wanted` (its saved level) when the model lists it, else the
 * nearest listed level below it in `REASONING_LEVELS` order, or the lowest when even that is above it. The one rule,
 * for site and provider models alike; the web shows the same (app/web/src/pages/ModelPicker.jsx `effectiveLevel`). The saved
 * level is never rewritten by it.
 */
export function callLevel(allowed: readonly ReasoningLevel[], wanted: ReasoningLevel): ReasoningLevel {
  for (let i = REASONING_LEVELS.indexOf(wanted); i >= 0; i -= 1) if (allowed.includes(REASONING_LEVELS[i]!)) return REASONING_LEVELS[i]!;
  return REASONING_LEVELS.find((level) => allowed.includes(level)) ?? "none";
}

/**
 * The level a protocol actually sends for `level` (fix round 3, point 3b): Gemini has no `max` thinking level and is sent `xhigh`
 * for it (gateway.ts `REASONING_PARAMS`, which a test holds to this function). The level a call is RESOLVED at is this one, so the
 * hold, the estimate and the owner's line under the reply say what was sent. (Chat Completions was mapped so too until 2026-12-13:
 * its `reasoning_effort` now takes `max` — OpenAI's reference — and a model that lists it, gpt-6.3-astra for one, runs at it.)
 */
export const sentLevel = (protocol: ModelCall["protocol"], level: ReasoningLevel): ReasoningLevel =>
  level === "max" && protocol === "gemini" ? "xhigh" : level;

/** Read at the point of use. Capturing this in Config would keep the snapshot we booted with forever. */
export const providerDefaultContext = (config: Pick<Config, "providerDefaultContextTokens">): number =>
  config.providerDefaultContextTokens ?? catalogue().defaultContextTokens;

/**
 * The window a site model is called with: its own, ended where a longer prompt would pass the length its price holds for (the catalogue's
 * `costUpTo`). A site model has ONE price per token, and a vendor whose price steps up asks the higher one for the whole request, so a
 * reply past the step would cost the site several times what it is charged for; an older part of a long chat then leaves the window a
 * little sooner, as it does on any model with less room. The step counts the prompt alone, so the reply's own limit comes beside it: the
 * catalogue can learn of a step any day, and that must never leave a model in use without room to answer.
 * Read at the point of use, like a provider model's: a price can be replaced, or its step become known, long after a window was saved
 * (a model connected before its price was known; the deployment's own, whose window somebody typed), and nothing has to be repaired.
 */
export const siteWindow = (site: Pick<SiteModel, "model" | "contextTokens" | "maxOutputTokens">): number =>
  Math.min(site.contextTokens, (officialPriceUpTo(site.model) ?? Infinity) + site.maxOutputTokens);

type WindowChoice = { name: string; contextTokens?: number };

/**
 * Only absence means automatic. A size equal to the override or to today's catalogue is still the owner's
 * choice, and tomorrow's catalogue must not move it. Keep the basis even when the numbers happen to agree.
 */
function providerWindow(config: Pick<Config, "providerDefaultContextTokens">, model: WindowChoice) {
  if (model.contextTokens !== undefined) return { contextTokens: model.contextTokens, windowBasis: "saved" as const };
  const contextTokens = modelHints(model.name).contextTokens;
  return contextTokens === undefined ? { contextTokens: providerDefaultContext(config), windowBasis: "default" as const } : { contextTokens, windowBasis: "catalogue" as const };
}

export const providerContext = (config: Pick<Config, "providerDefaultContextTokens">, model: WindowChoice): number =>
  providerWindow(config, model).contextTokens;

/**
 * The levels of a model that reasons and lists none of its own: every level — but on Chat Completions `max` only when the catalogue
 * says the model itself has it (providers/hints.ts `modelHints`, the model as named or without its date, never a prefix): that
 * interface is spoken by many vendors' compatible endpoints, and one that does not know the value refuses the whole call. A model
 * that LISTS `max` is offered it and sent it.
 */
export const unlistedLevels = (protocol: ModelCall["protocol"], model: string): readonly ReasoningLevel[] =>
  protocol === "openai_chat" && !modelHints(model).reasoningLevels?.includes("max") ? REASONING_LEVELS.filter((level) => level !== "max") : REASONING_LEVELS;

/**
 * Read together for a reply and for the check when an Agent is saved. The three booleans have always had
 * the name rules behind the catalogue (including a variant's prefix). A level list belongs to the model
 * itself. The protocol fills in only when neither the owner nor that model has a list. Keep the raw list
 * until `sendableLevels`: an older Agent may still have a level its interface now sends under another name.
 */
export function providerAbilities(model: ProviderModel, protocol: ModelCall["protocol"]) {
  const hints = modelHints(model.name);
  const reasoning = model.reasoning ?? hints.reasoning;
  const levels = reasoning ? model.reasoningLevels ?? hints.reasoningLevels ?? unlistedLevels(protocol, model.name) : [];
  // The list decides, even when the owner turned thinking on: what a model takes is what it declares, never what an upstream's
  // error seemed to say (models/gateway.ts keeps that for an hour in one process). Capture its basis before mapping to the protocol
  // or the next catalogue refresh.
  const reasoningBasis: ResolvedRun["reasoningBasis"] = reasoning
    ? model.reasoningLevels ? "saved" : hints.reasoningLevels ? "catalogue" : "default"
    : model.reasoning !== undefined ? "saved" : hints.known ? "catalogue" : "default";
  return {
    reasoningBasis,
    vision: model.vision ?? hints.vision,
    pdf: model.pdf ?? hints.pdf,
    reasoning,
    levels,
    allowed: sendableLevels(protocol, levels, hints.alwaysThinks),
    /** Off is a value of its effort: Chat Completions says it so (`ModelCall.offByEffort`). */
    offByEffort: hints.reasoningLevels?.includes("none") === true,
  };
}

/**
 * The levels a model on `protocol` that lists `levels` can RUN at. An empty list is a model that does not reason.
 * The old catalogue reducer and older provider forms could not keep an explicit off, so a list without it says nothing: off is among
 * them, unless the catalogue says of the model itself that nothing stops it thinking (`alwaysThinks`). Off was offered there too until
 * 2026-12-24, and the reply then thought at its lab's own default, which can be a high level: such a model runs at its lowest instead
 * (`callLevel`), which is also what costs least. Where there is no positive level at all we cannot invent one.
 */
export function sendableLevels(protocol: ModelCall["protocol"], levels: readonly ReasoningLevel[], alwaysThinks = false): ReasoningLevel[] {
  const positive = REASONING_LEVELS.filter((level) => level !== "none" && levels.some((listed) => sentLevel(protocol, listed) === level));
  return alwaysThinks && positive.length > 0 ? positive : ["none", ...positive];
}

/** The picker, the maximum charge shown beside it, a save and the call itself read the same list. */
export const siteLevels = (site: Pick<SiteModel, "protocol" | "reasoning" | "model">): ReasoningLevel[] => sendableLevels(site.protocol, site.reasoning, modelHints(site.model).alwaysThinks);

/**
 * The output limit a call at `level` is sent and held for: the reply's own limit (`replyLimit`: a site model's
 * `maxOutputTokens`, `PROVIDER_DEFAULT_MAX_OUTPUT_TOKENS` for a provider model), and at any level but `none` the
 * level's thinking allowance on top (`REASONING_ALLOWANCE_TOKENS`) — upstreams count thinking inside the output limit.
 * The allowance is at most half of what the context leaves beside the reply's limit, so the sum stays below the
 * context (`contextTokens − 1` at most) and the conversation, which gets the context less this limit, keeps at least
 * half of the room it has at `none`. A context no larger than the reply's limit gets no allowance.
 */
export function outputLimit(replyLimit: number, contextTokens: number, level: ReasoningLevel, allowance: ReasoningAllowance): number {
  return outputAtLevel(replyLimit, contextTokens, level, allowance).maxOutputTokens;
}

/** Count the addition here. Subtracting the reply limit later would lose it on a run with a cap of its own. */
function outputAtLevel(replyLimit: number, contextTokens: number, level: ReasoningLevel, allowance: ReasoningAllowance) {
  const room = Math.max(0, Math.floor((contextTokens - replyLimit) / 2));
  const thinkingAllowance = level === "none" ? 0 : Math.min(allowance[level], room);
  return { maxOutputTokens: replyLimit + thinkingAllowance, thinkingAllowance };
}

/**
 * `model`, its answer held to `reply` tokens at most (an errand's turn: errand-plans.ts). Such a turn asks for no thinking, but a model that
 * nothing stops from it is called at its lowest level all the same (`sendableLevels`, `callLevel`), and one that may think
 * (`ModelCall.thinks`) can do it unasked, inside the output limit, and would stop in the middle of a sentence: it has the allowance of the
 * level it is called at on top, or of the lowest there is, as a reply at that level has. The sum is what is sent, and what admission holds for.
 * The first is the whole allowance, each next one half of it, down to what the lowest level would come to, and the last none: the first an errand's words fit beside is taken
 * (agents/port/planning.ts `fitting`), so that no room to think ever costs the errand itself.
 */
export function heldToAnswer<M extends { contextTokens: number; reasoning?: ReasoningLevel; call: { maxOutputTokens: number; thinks?: boolean } }>(config: Pick<Config, "reasoningAllowanceTokens">, model: M, reply: number): [M, ...M[]] {
  const limit = Math.min(model.call.maxOutputTokens, reply);
  const asked = model.reasoning ?? "none";
  const { thinkingAllowance } = outputAtLevel(limit, model.contextTokens, asked === "none" && model.call.thinks === true ? "low" : asked, config.reasoningAllowanceTokens);
  const held = (extra: number): M => ({ ...model, call: { ...model.call, maxOutputTokens: limit + extra } });
  const least = Math.floor(Math.min(thinkingAllowance, config.reasoningAllowanceTokens.low) / 4);
  const less: number[] = [];
  for (let extra = Math.floor(thinkingAllowance / 2); extra > 0 && extra >= least; extra = Math.floor(extra / 2)) less.push(extra);
  return thinkingAllowance === 0 ? [held(0)] : [held(thinkingAllowance), ...less.map((extra) => held(extra)), held(0)];
}

/**
 * Whether a site model surely does not think at `none` (`ModelCall.quickAtNone`): it lists no level and takes no switch (`thinks` false),
 * or its own lab takes off as it is said here — as a value of its effort (`offByEffort`), or by Anthropic's switch for a model of theirs
 * that it can stop. Not by the common switch of Chat Completions, which an upstream may ignore without a word (`ModelCall.offByEffort`),
 * and not for a name the catalogue only guesses at: such a model may be thinking, and is never judged by a clock.
 */
function quickAtNone(site: SiteModel, thinks: boolean, offByEffort: boolean): boolean {
  if (!thinks) return site.reasoning.length === 0 && modelHints(site.model).alwaysThinks !== true;
  if (site.protocol !== "anthropic") return offByEffort && site.protocol !== "gemini";
  const { reasoningLevels, alwaysThinks, family } = modelHints(site.model);
  return family === "anthropic" && reasoningLevels !== undefined && alwaysThinks !== true;
}

export interface ResolvedRun extends Resolved {
  /** The Chat address this recording left. A later edit cannot redirect an admitted turn. */
  keptChat?: string;
  /** Kept on its route though another interface of the provider would hear a recording (`providerAudio` basis `audio`). */
  hearsElsewhere?: true;
  windowBasis: "site" | "saved" | "catalogue" | "default";
  reasoningBasis: "site" | "saved" | "catalogue" | "default";
  thinkingAllowance: number;
  /** A catalogue window borrowed from a longer name's prefix is a guess too. Kept off the wire. */
  prefixWindow?: true;
}

const guessed = (model: ResolvedRun) => model.source === "provider" &&
  (model.windowBasis === "default" || (model.windowBasis === "catalogue" && model.prefixWindow === true));

type Limits = Pick<Config, "providerDefaultMaxOutputTokens" | "reasoningAllowanceTokens">;

/** Keep the route, key, level and any tighter limit of this run (an errand's, for example). Only the
 * room and the part of the output limit allowed for thinking can change after admission. */
function resized(config: Limits, model: ResolvedRun, contextTokens: number): ResolvedRun {
  const reply = Math.min(config.providerDefaultMaxOutputTokens, model.call.maxOutputTokens);
  const output = outputAtLevel(reply, contextTokens, model.reasoning, config.reasoningAllowanceTokens);
  return { ...model, contextTokens, thinkingAllowance: output.thinkingAllowance, call: { ...model.call, maxOutputTokens: output.maxOutputTokens } };
}

export function halfWindow(config: Limits, model: ResolvedRun): ResolvedRun | null {
  const half = Math.floor(model.contextTokens / 2);
  return guessed(model) && half > config.providerDefaultMaxOutputTokens ? resized(config, model, half) : null;
}

/**
 * Owned by the reply port, like the gateway's memory of refusals. Never keep a call (it holds a key),
 * never increase a more recent estimate and never let a busy route renew its own six hours just by
 * being used. A new address, interface or model is another route. An owner's number or an exact
 * catalogue entry always takes effect immediately, even on a route that was unknown an hour ago.
 */
export class ReplyWindows {
  private readonly sizes = new Map<string, { size: number; until: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  start(config: Limits, model: ResolvedRun): ResolvedRun {
    if (!guessed(model)) return model;
    const route = routeOf(model.call);
    const held = this.sizes.get(route);
    if (!held) return model;
    this.sizes.delete(route);
    if (held.until <= this.now() || held.size <= config.providerDefaultMaxOutputTokens) return model;
    this.sizes.set(route, held);
    return held.size < model.contextTokens ? resized(config, model, held.size) : model;
  }

  /** For this reply alone, plan every reading at the smaller size. Another reply may have
   * succeeded at an even smaller one in the meantime. An owner's saved size still wins. */
  forRetry(smaller: ResolvedRun): Pick<ReplyWindows, "start"> {
    return {
      start: (config, model) => {
        const current = this.start(config, model);
        return guessed(current) && routeOf(current.call) === routeOf(smaller.call) && smaller.contextTokens < current.contextTokens
          ? resized(config, current, smaller.contextTokens)
          : current;
      },
    };
  }

  remember(model: ResolvedRun): void {
    if (!guessed(model)) return;
    const route = routeOf(model.call);
    // Replies can finish out of order. Only a tighter bound teaches us anything while the
    // last one holds. Even a second success at the same size must leave its expiry alone.
    const held = this.sizes.get(route);
    const now = this.now();
    if (held && held.until > now && held.size <= model.contextTokens) return;
    this.sizes.delete(route);
    this.sizes.set(route, { size: model.contextTokens, until: now + 6 * 60 * 60 * 1000 });
    if (this.sizes.size > 1000) this.sizes.delete(this.sizes.keys().next().value!);
  }
}

/**
 * The Agent's model (or, for a persona draft, the model its owner chose) as something to call, or null when there is
 * none to call: no model chosen, a site model that is
 * no longer configured or whose key variable is unset, a provider that is not (or no longer) the owner's, or a model
 * no longer on its list or that no interface of its provider can call (`providerRoute`: unavailable). A provider model is
 * called through the interface `providerRoute` gives it (`via`), at that interface's effective address, and its levels
 * are those `via` sends. A site model's upstream key is read now, for the use its `apiKeyEnv` is (`siteKey`: the back
 * office's, else the deployment variable; configuration never holds it — a reply keeps the key it started with through its own tool
 * rounds, the next reply has a changed one); a provider's key is opened from the database (`loadProviderForCall`, which throws `KeyUnreadableError`
 * when `PROVIDER_KEY_SECRET` changed — null instead when the model is not there to call anyway, `modelsUsable`: unavailable
 * decides first), and goes only to an origin it was entered for (`KeyOriginError` otherwise).
 * Site and provider models share everything after this.
 *
 * The call is sized for the Agent's `reasoning` level (absent, as for a persona draft: the lowest): its output limit is
 * `outputLimit` at `callLevel`. It sends the thinking switch (Chat Completions only, src/models/gateway.ts) for a site
 * model whose configuration sets `thinkingSwitch`, and for a provider model that resolves to one that reasons; and it
 * names its upstream (`site:<id>`; `provider:<id>:<via>@<baseUrl>`, so a provider's other interface or new address is a new upstream), under
 * which the gateway remembers what that upstream refused.
 */
export async function resolveModel(
  q: Queryable,
  config: Pick<Config, "siteModels" | "providerKeySecret" | "providerDefaultMaxOutputTokens" | "reasoningAllowanceTokens"> & Partial<Pick<Config, "providerDefaultContextTokens">> & WithSiteKeys,
  agent: Pick<AgentRow, "model" | "ownerId"> & { reasoning?: ReasoningLevel },
): Promise<Resolved | null> {
  const model = await resolveForRun(q, config, agent);
  if (model === null) return null;
  const { windowBasis, reasoningBasis, thinkingAllowance, prefixWindow, ...resolved } = model;
  return resolved;
}

/** A reply also needs the basis of its window and the thinking allowance, including after a refusal. */
export async function resolveForRun(
  q: Queryable,
  config: Parameters<typeof resolveModel>[1],
  agent: Parameters<typeof resolveModel>[2],
  windows?: Pick<ReplyWindows, "start">,
  hasAudio?: () => Promise<boolean>,
  viaChat = false,
): Promise<ResolvedRun | null> {
  const choice = agent.model;
  if (choice === null) return null;
  const wanted = agent.reasoning ?? "none";

  if (choice.source === "site") {
    const callable = siteCallable(config, choice.id);
    if (!callable) return null;
    const { site, apiKey, choice: saved } = callable;
    const reasoningAllowed = siteLevels(site);
    const reasoning = callLevel(reasoningAllowed, wanted);
    const contextTokens = siteWindow(site);
    const output = outputAtLevel(site.maxOutputTokens, contextTokens, reasoning, config.reasoningAllowanceTokens);
    // It lists a level other than `none` (which is no thinking level), or takes the thinking switch.
    const thinks = site.reasoning.some((level) => level !== "none") || site.thinkingSwitch === true;
    const offByEffort = site.reasoning.length > 0 && modelHints(site.model).reasoningLevels?.includes("none") === true;
    return {
      source: "site",
      windowBasis: "site",
      reasoningBasis: "site",
      thinkingAllowance: output.thinkingAllowance,
      name: site.id,
      call: {
        protocol: site.protocol,
        baseUrl: site.baseUrl,
        apiKey,
        keyOrigins: siteKeyOrigins(site),
        model: site.model,
        maxOutputTokens: output.maxOutputTokens,
        thinkingSwitch: site.thinkingSwitch === true,
        thinks,
        ...(quickAtNone(site, thinks, offByEffort) ? { quickAtNone: true } : {}),
        ...(offByEffort ? { offByEffort: true } : {}),
        upstreamId: siteUpstream(site.id),
      },
      contextTokens,
      vision: saved.vision,
      pdf: saved.pdf,
      ...(siteAudio(saved) && siteAudio(site) ? { audioIn: true as const } : {}),
      reasoningAllowed,
      reasoning,
      price: termsOf(saved, site),
      ...(saved === site ? {} : { choiceId: saved.id, sitePrice: termsOf(site, site) }),
      tier: saved.tier,
      tools: saved.tools,
    };
  }

  let provider: Awaited<ReturnType<typeof loadProviderForCall>>;
  try {
    provider = await loadProviderForCall(q, agent.ownerId, choice.providerId, config.providerKeySecret);
  } catch (err) {
    // A model there is nothing to call on is that whatever its key (design §3: unavailable everywhere, as `modelsUsable` says):
    // nothing to call → null; else the key's own failure stands. Decided from the same read of the provider as the key that
    // could not be opened (not read again: an edit between the two could make it neither what was read nor what is there now).
    if (err instanceof ProviderKeyUnreadable) {
      const entry = listedOn(err.models, choice.model);
      if (entry === undefined || providerRoute(entry, err.interfaces) === null) return null;
    }
    throw err;
  }
  const listed = provider ? listedOn(provider.models, choice.model) : undefined;
  if (!provider || !listed) return null;
  // Ask about the assignment only when a recording would change the route. Decide before the
  // key check, thinking allowance, tools, window and ratio: all belong to the actual request.
  const audio = providerAudio(choice.providerId, listed, provider.interfaces, viaChat);
  const route = audio && (audio.basis !== "audio" || await hasAudio?.()) ? audio : providerRoute(listed, provider.interfaces);
  if (route === null) return null;
  const { via, basis, baseUrl } = route;
  // The saved key goes only to an origin it was entered for (design §2, §12): nothing is resolved to call at an address on another,
  // and the call carries the origins, so the gateway holds every request to them on its final url as it is sent (`keyOrigins`).
  if (!keyMaySend(baseUrl, provider.keyOrigins)) throw new KeyOriginError();
  const abilities = providerAbilities(listed, via);
  const reasoningAllowed = abilities.allowed;
  const reasoning = callLevel(reasoningAllowed, wanted);
  // A catalogue refresh, an edit or a new output limit can take the room away after selection.
  const window = providerWindow(config, listed);
  if (window.contextTokens <= config.providerDefaultMaxOutputTokens) return null;
  const output = outputAtLevel(config.providerDefaultMaxOutputTokens, window.contextTokens, reasoning, config.reasoningAllowanceTokens);
  const model: ResolvedRun = {
    source: "provider",
    windowBasis: window.windowBasis,
    reasoningBasis: abilities.reasoningBasis,
    ...(window.windowBasis === "catalogue" && contextByPrefix(listed.name) ? { prefixWindow: true } : {}),
    thinkingAllowance: output.thinkingAllowance,
    name: listed.name,
    call: {
      protocol: via,
      baseUrl,
      apiKey: provider.apiKey,
      keyOrigins: provider.keyOrigins,
      model: listed.name,
      maxOutputTokens: output.maxOutputTokens,
      thinkingSwitch: abilities.reasoning,
      thinks: abilities.reasoning,
      ...(abilities.reasoning && abilities.offByEffort ? { offByEffort: true } : {}),
      // Its interface and its address too (design §8): what an upstream refused is its own on each interface, and forgotten when
      // the provider is pointed elsewhere.
      upstreamId: providerUpstream(choice.providerId, via, baseUrl),
    },
    contextTokens: window.contextTokens,
    vision: abilities.vision,
    pdf: abilities.pdf,
    ...(audio ? { audioIn: true as const } : {}),
    reasoningAllowed,
    reasoning,
    providerId: choice.providerId,
    keyStamp: provider.keyStamp,
    ...(route.basis === "audio" ? { keptChat: route.keptChat } : audio?.basis === "audio" ? { hearsElsewhere: true as const } : {}),
    via,
    basis,
    // Its owner's word, else what was learned on the interface it is called through (providers/store.ts `toolsOf`).
    tools: toolsOf(listed, via) !== false,
    toolsUnknown: toolsOf(listed, via) === undefined,
  };
  return windows?.start(config, model) ?? model;
}
