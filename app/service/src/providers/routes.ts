import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { PROTOCOLS, type Config, type Protocol } from "../config.ts";
import type { Queryable } from "../db.ts";
import { AppError, notFound } from "../errors.ts";
import { perPrincipalLimit, type PrincipalLimit } from "../limits.ts";
import { callLevel, providerAbilities, providerAudio, providerContext, providerUpstream, refusedEffortsOf } from "../models/resolve.ts";
import { ModelError } from "../models/gateway.ts";
import { uuidParam, userText } from "../schemas.ts";
import { requirePrincipal } from "../session.ts";
import { providerBaseUrl, rootUrl, type RootAddress } from "./base-url.ts";
import { KeyUnreadableError } from "./crypto.ts";
import { abilitiesOf, abilitiesView, modelHints } from "./hints.ts";
import { declarationsOf, effectiveBaseUrl, ENDPOINT_ORDER, keyMaySend, modelRoute, shownMainAddress, type ProviderInterfaces, type RoutableModel } from "./interfaces.ts";
import { readAll, readGroups, snapshotOf, sourceOf, type ReadOutcome } from "./listing-reads.ts";
import { ProviderCallError, toProviderCallError, type DetectTarget, type Detected } from "./probe.ts";
import {
  applyListing,
  CONTEXT_TOKENS,
  destinationChanges,
  MAX_MODELS,
  MODEL_LEVELS,
  modelLevels,
  createProvider,
  deleteProvider,
  listProviders,
  loadProviderForCall,
  markRouteResult,
  mergeListedModels,
  repliedOn,
  modelName,
  providerInterfaces,
  storeListing,
  unlistedOf,
  updateProvider,
  type ProviderModel,
  type ProviderRow,
} from "./store.ts";

/** How many entries of a provider's model list a refresh or a listing looks at (a refresh's `listed` holds at most these). */
export const MAX_LISTED_NAMES = 1_000;
/** How many models `POST /api/providers/:id/models/list` answers at most. */
export const MAX_LISTED_MODELS = 500;

/** Each interface's effective address on a provider, in `ENDPOINT_ORDER`. */
const effectiveEndpoints = (p: ProviderInterfaces): Array<{ protocol: Protocol; baseUrl: string }> =>
  ENDPOINT_ORDER.flatMap((protocol) => {
    const row = p.endpoints.find((e) => e.protocol === protocol);
    return row === undefined ? [] : [{ protocol, baseUrl: effectiveBaseUrl(p.baseUrl, p.baseAsTyped, protocol, row.baseUrl) }];
  });

/**
 * How a model is called on the provider, as the view and a listed row show it (design §3, §10): `via` and `basis` with the usable
 * declarations (`declared`, when there are any), or `unavailable` with every declared interface (`declared`: what §9's sentence
 * names); `learnedTools` is what was learned of tools on `via`, beside the owner's `tools`.
 */
function routeView(m: RoutableModel & Pick<ProviderModel, "learned">, interfaces: ProviderInterfaces) {
  const route = modelRoute(m, interfaces);
  if (route.via === undefined) return { unavailable: route.unavailable, declared: route.declared };
  const usable = declarationsOf(m, interfaces).usable;
  const learned = m.learned?.[route.via]?.tools;
  // Where 自动 would send it instead of its owner's choice: what the form previews when that choice is taken back.
  const automatic = route.basis === "owner" ? modelRoute({ ...m, interface: undefined, interfaceBy: undefined }, interfaces).via : undefined;
  return {
    via: route.via, basis: route.basis, ...(usable.length > 0 ? { declared: usable } : {}), ...(learned === undefined ? {} : { learnedTools: learned }),
    ...(automatic === undefined ? {} : { automaticVia: automatic }),
  };
}

// --- the routes ---------------------------------------------------------------------------------------------------

const empty = z.object({});
/** A route without fields takes no body, `{}` or `null`; anything else (an array, a string, text) is a 400. */
const noBody = empty.nullish();
const idParams = z.object({ id: uuidParam });

const providerName = userText(1, 40, { singleLine: true });
/** An API key as pasted: trimmed, then 8–1000 printable ASCII characters without spaces (it goes into a header). */
const apiKey = z
  .string()
  .trim()
  .regex(/^[\x21-\x7e]{8,1000}$/);
const protocolEnum = z.enum(PROTOCOLS);
/** The interfaces a provider has (1–4); each once is what is kept (`protocolSet`). */
const interfaceList = z.array(protocolEnum).max(PROTOCOLS.length);
const modelInput = z
  .strictObject({
    name: modelName,
    vision: z.boolean().optional(),
    pdf: z.boolean().optional(),
    reasoning: z.boolean().optional(),
    contextTokens: z.number().int().min(CONTEXT_TOKENS.min).max(CONTEXT_TOKENS.max).optional(),
    reasoningLevels: modelLevels.optional(),
    tools: z.boolean().optional(),
    /** The interface the owner chose for it (高级); null: 自动. Absent: what is stored stays. */
    interface: protocolEnum.nullable().optional(),
  });
const modelList = z
  .array(modelInput)
  .max(MAX_MODELS)
  .refine((list) => new Set(list.map((m) => m.name)).size === list.length, "model names must be unique");

const levelsView = z.array(z.enum(MODEL_LEVELS));
const modelView = z.object({
  name: z.string(),
  vision: z.boolean().optional(),
  pdf: z.boolean().optional(),
  reasoning: z.boolean().optional(),
  automaticAbilities: z.object({ vision: z.boolean(), pdf: z.boolean(), reasoning: z.boolean() }),
  contextTokens: z.number().optional(),
  effectiveContextTokens: z.number(),
  /** With `contextTokens`: the size it would have without it (the catalogue's, else the default), for the form's hint. */
  automaticContextTokens: z.number().optional(),
  reasoningLevels: levelsView.optional(),
  /** Only the model's own levels, never a prefix's. Also shown when the owner has turned reasoning off. */
  reportedLevels: levelsView.optional(),
  /** Only its owner's word (the form); what was learned on `via` is `learnedTools`, the catalogue's word `reportedTools`. */
  tools: z.boolean().optional(),
  ...abilitiesView,
  /** The interface stored for it, and whose choice that is (design §3): the owner's, or migration 085's pin. */
  interface: protocolEnum.optional(),
  interfaceBy: z.enum(["owner", "migration", "kept"]).optional(),
  /** How it is called now (`modelRoute`): `via` and why, or why it cannot be. */
  via: protocolEnum.optional(),
  basis: z.enum(["owner", "kept", "declared", "family", "default"]).optional(),
  /** With its owner's choice (`basis: "owner"`): where it would be called were that choice taken back (自动), when it could be. */
  automaticVia: protocolEnum.optional(),
  unavailable: z.enum(["interface_off", "address_changed"]).optional(),
  /** Available: the declarations it is routed by (usable ones); unavailable: every interface it declares. */
  declared: z.array(protocolEnum).optional(),
  /** What a reply through `via` found of tools (read-only; the owner's `tools` wins). */
  learnedTools: z.boolean().optional(),
  offRefused: z.literal(true).optional(),
  replied: z.array(protocolEnum).optional(),
  refused: z.literal(true).optional(),
});
const providerView = z.object({
  id: z.string(),
  name: z.string(),
  /** The main address as the form shows it (`shownMainAddress`): saved back unchanged, it stores the same main address. */
  baseUrl: z.string(),
  keyLast4: z.string(),
  /** Its interfaces, in `ENDPOINT_ORDER`: each one's effective address, and whether that is its own (`override`). */
  endpoints: z.array(z.object({ protocol: protocolEnum, baseUrl: z.string(), override: z.boolean() })),
  models: z.array(modelView),
});

/** What the upstream said about a failed call (upstream-detail.ts): for the provider's owner, on these two routes only. */
const detailView = z.object({
  upstreamStatus: z.string().optional(),
  message: z.string().nullable().optional(),
  redacted: z.literal(true).optional(),
});
/**
 * A call to the provider that failed, as `/test` and `/models/list` answer it (a 200). `model_refused`: the provider refused the
 * model on that interface (design §7; the test with a model only). `protocol`: the interface the test went through.
 */
const callFailure = z.object({
  ok: z.literal(false),
  error: z.enum(["provider_rejected", "provider_unavailable", "address_not_allowed", "model_refused"]),
  protocol: protocolEnum.optional(),
  upstreamStatus: z.string().optional(),
  detail: detailView.optional(),
});
type CallFailure = z.infer<typeof callFailure>;
/**
 * That answer: the code and, when the provider answered with one, its HTTP status, the number only (a 404 or 405: it has
 * no model list); and, when the upstream answered, `detail`: its status again and its own error text, bounded, cleaned
 * and never a piece of the key (`upstreamDetail`).
 */
const failed = (failure: ProviderCallError, protocol?: Protocol): CallFailure => ({
  ok: false,
  error: failure.code as CallFailure["error"],
  ...(protocol === undefined ? {} : { protocol }),
  ...(failure.upstreamStatus === undefined ? {} : { upstreamStatus: String(failure.upstreamStatus) }),
  ...(failure.detail === undefined || Object.keys(failure.detail).length === 0 ? {} : { detail: failure.detail }),
});

/**
 * `POST /api/providers/:id/test`'s body: none, `{}` or `null` (the model list is asked for), or a model to say "hi" to; and the
 * interface to go through (absent: the model's `via`, or without a model the provider's first interface).
 */
const testBody = z.object({ model: modelName.optional(), protocol: protocolEnum.optional() }).nullish();
/** The test's call to a model: one short message, no thinking, a tiny answer, a short deadline. */
export const CHAT_TEST = { text: "hi", maxOutputTokens: 16, timeoutMs: 15_000 } as const;
const testPassed = z.object({ ok: z.literal(true), mode: z.enum(["chat", "list"]), protocol: protocolEnum, latencyMs: z.number().int().min(0) });
/** Milliseconds since `started` (a `performance.now()`), whole. */
const since = (started: number): number => Math.max(0, Math.round(performance.now() - started));

/**
 * A failed test call as the test answers it: the gateway keeps only the code and the upstream's status. A model the provider
 * refused on this interface is `model_refused` (design §7, §10).
 */
function chatFailure(err: unknown, protocol: Protocol): CallFailure {
  if (err instanceof ModelError && err.code !== "thinking_exhausted") {
    const status = err.upstreamStatus === undefined ? {} : { upstreamStatus: String(err.upstreamStatus), detail: { upstreamStatus: String(err.upstreamStatus) } };
    return { ok: false, error: err.code, protocol, ...status };
  }
  return { ok: false, error: "provider_unavailable", protocol };
}

/** What detection found, per interface (design §4, §10). */
const detectedView = z.object({
  detected: z.array(z.object({ protocol: protocolEnum, result: z.enum(["present", "failed", "not_detected", "key_refused", "blocked"]), upstreamStatus: z.string().optional() })),
});
const listedModel = z.object({
  name: z.string(),
  vision: z.boolean(),
  pdf: z.boolean(),
  reasoning: z.boolean(),
  chat: z.boolean(),
  known: z.boolean(),
  label: z.string().optional(),
  contextTokens: z.number().optional(),
  reasoningLevels: levelsView.optional(),
  /** The catalogue's abilities (`reportedTools` its word that the model can use tools): a listed row never says `tools`. */
  ...abilitiesView,
  added: z.boolean(),
  /** How it would be called with what this listing says of it (design §5): `via`, or `unavailable` with what it declares. */
  via: protocolEnum.optional(),
  unavailable: z.enum(["interface_off", "address_changed"]).optional(),
  declared: z.array(protocolEnum).optional(),
});

/**
 * Keep the automatic answers beside the owner's choices even when the two agree. The form needs both to show
 * what going back to automatic would do, and only the latter may travel back on an unrelated edit. Read the
 * hints afresh here as on a call, so that a listing never freezes a guess or an old catalogue entry.
 *
 * `tools` is only what is stored — its owner's choice or a reply that failed for lack of them (`false`, or `true`;
 * `markToolsOff`), or a reply whose tool call ran (`true`, written only over nothing; `markToolsOn`) — and
 * `reportedTools: true` is the catalogue's word, present whatever is stored. Nothing is merged here, so a client that
 * sends back what it read can never turn the catalogue's word into a stored one. Whoever DRAWS the mark applies the
 * order: stored `false` → no; stored `true` → yes; else `reportedTools` → yes; else unknown (README "Model providers").
 * Whether a reply is offered tools is not asked here and has not changed (models/resolve.ts: every model whose entry
 * does not say `false`).
 */
const providerOf = (config: Config, p: ProviderRow): z.infer<typeof providerView> => {
  const interfaces = providerInterfaces(p);
  return {
    id: p.id,
    name: p.name,
    baseUrl: shownMainAddress(p.mainUrl, p.baseAsTyped),
    keyLast4: p.keyLast4,
    endpoints: p.endpoints.map((e) => ({ protocol: e.protocol, baseUrl: e.baseUrl, override: e.override !== null })),
    models: p.models.map((m) => {
      const hints = modelHints(m.name);
      const { vision, pdf, reasoning } = hints;
      const route = routeView(m, interfaces);
      const { audioIn: _audio, ...reported } = abilitiesOf(hints);
      const replied = repliedOn(m);
      return {
        name: m.name,
        vision: m.vision,
        pdf: m.pdf,
        reasoning: m.reasoning,
        automaticAbilities: { vision, pdf, reasoning },
        contextTokens: m.contextTokens,
        effectiveContextTokens: providerContext(config, m),
        ...(m.contextTokens === undefined ? {} : { automaticContextTokens: providerContext(config, { name: m.name }) }),
        reasoningLevels: m.reasoningLevels,
        reportedLevels: hints.reasoningLevels,
        tools: m.tools,
        ...reported,
        ...(providerAudio(p.id, m, interfaces) ? { audioIn: true as const } : {}),
        interface: m.interface,
        interfaceBy: m.interfaceBy,
        ...route,
        ...("via" in route && refusedEffortsOf(m, route.via)?.includes("none") ? { offRefused: true as const } : {}),
        ...(replied.length > 0 ? { replied } : {}),
        ...("via" in route && m.learned?.[route.via]?.refused ? { refused: true as const } : {}),
      };
    }),
  };
};

/**
 * Every route here is the owner's: anyone else's provider id, and an id that is no provider, get the same 404.
 * `allowInsecureLocal` (tests only, `BuildOptions`) also lets a baseUrl be `http:`. `readLimit`: the budget
 * `GET /api/providers` shares with the owner's other reads of their Agents and replies.
 */
export function registerProviderRoutes(
  app: FastifyInstance,
  { allowInsecureLocal, readLimit }: { allowInsecureLocal: boolean; readLimit: PrincipalLimit },
): void {
  const { db, config, providerProbe, models } = app.deps;
  const api = app.withTypeProvider<ZodTypeProvider>();
  const secret = config.providerKeySecret;
  const toView = (p: ProviderRow) => providerOf(config, p);

  // Create, edit and delete share one budget; the three routes that call the provider share another.
  const writeLimit = perPrincipalLimit(app, 20);
  const callLimit = perPrincipalLimit(app, 10);

  /**
   * An address as typed, checked: what is stored depends on the protocol too (`providerBaseUrl`), so the handlers make
   * it; whether it may be one does not.
   */
  const baseUrl = z
    .string()
    .max(1000)
    .refine((typed) => providerBaseUrl("openai_chat", typed, allowInsecureLocal) !== null, "not an https URL a provider can have");
  const storedBaseUrl = (protocol: Protocol, typed: string): string => providerBaseUrl(protocol, typed, allowInsecureLocal)!;
  /** The main address stored for what the owner typed (`rootUrl`): checked as `baseUrl` checks it, so never null here. */
  const mainOf = (typed: string): RootAddress => rootUrl(typed, allowInsecureLocal)!;
  /** An interface's own address as typed: stored as `providerBaseUrl` stores it for that interface; one it refuses is 400. */
  const storedOverride = (protocol: Protocol, typed: string): string => {
    const stored = providerBaseUrl(protocol, typed, allowInsecureLocal);
    if (stored === null) throw new AppError(400, "invalid_request");
    return stored;
  };
  /** Overrides as given: each interface at most once (400 otherwise). */
  const onceEach = <T extends { protocol: Protocol }>(list: readonly T[] | undefined): readonly T[] | undefined => {
    if (list !== undefined && new Set(list.map((o) => o.protocol)).size !== list.length) throw new AppError(400, "invalid_request");
    return list;
  };
  /** Logs a failed provider call with what may be logged: never the key, an address, the upstream's body or its headers. */
  const logFailure = (log: FastifyBaseLogger, providerId: string, protocol: Protocol, err: { code: string; upstreamStatus?: number | string }) =>
    log.info({ providerId, protocol, error: err.code, upstreamStatus: err.upstreamStatus }, "provider call failed");

  /** The owner's provider as it is now (none: not theirs, which the store answers 404). */
  const ownedRow = async (q: Queryable, ownerId: string, id: string): Promise<ProviderRow | undefined> => (await listProviders(q, ownerId)).find((p) => p.id === id);
  /**
   * The live Agents whose next turn the edit from `before` to `after` sends elsewhere, or between callable and not
   * (`destinationChanges`: another interface or origin, a model put on or taken off the list).
   */
  const movedAgents = async (q: Queryable, providerId: string, before: ProviderRow | undefined, after: ProviderRow): Promise<string[]> => {
    if (before === undefined) return [];
    const { rows } = await q.query<{ id: string; model: string }>(
      "select principal_id as id, provider_model as model from agents where provider_id = $1 and deleted_at is null and provider_model is not null order by principal_id",
      [providerId],
    );
    const changes = destinationChanges(
      { interfaces: providerInterfaces(before), models: before.models },
      { interfaces: providerInterfaces(after), models: after.models },
      rows.map((r) => ({ ...r, name: "" })),
    );
    return changes.flatMap((c) => c.agents.map((a) => a.id));
  };
  /**
   * Those Agents go to their owner's sockets again (`agent`), so their pages read `modelUsable` anew. After commit: nothing here
   * may fail the edit.
   */
  const pushMoved = (log: FastifyBaseLogger, ownerId: string, providerId: string, agents: readonly string[]) => {
    try {
      for (const id of agents) app.realtime.pushAgentChanged(ownerId, id);
    } catch (err) {
      log.error({ err, providerId }, "provider edit: pushing the Agents whose model changed failed");
    }
  };

  /** Detection through the probe (design §4); a probe without it (a test's stub) detects nothing and sends nothing. */
  const detect = async (t: DetectTarget): Promise<Detected[]> =>
    providerProbe.detect ? providerProbe.detect(t) : ENDPOINT_ORDER.map((protocol) => ({ protocol, result: "not_detected" as const }));

  /** Every address's list of a provider about to be called (`listing-reads.ts`), each failure logged. */
  const readLists = async (log: FastifyBaseLogger, providerId: string, target: { apiKey: string; keyOrigins: string[]; interfaces: ProviderInterfaces }, discover: boolean, noListIsEmpty = false) => {
    const outcomes = await readAll(providerProbe, { apiKey: target.apiKey, keyOrigins: target.keyOrigins }, readGroups(effectiveEndpoints(target.interfaces)), {
      discover,
      limit: MAX_LISTED_NAMES,
      noListIsEmpty,
    });
    for (const o of outcomes) if (o.failure !== undefined) logFailure(log, providerId, o.failedAs!, o.failure);
    return { outcomes, snapshot: snapshotOf(outcomes, MAX_LISTED_NAMES) };
  };
  /** The failure to answer when no address gave anything: the first address's (in `ENDPOINT_ORDER`). */
  const firstFailure = (outcomes: readonly ReadOutcome[]): ProviderCallError => outcomes.find((o) => o.failure !== undefined)?.failure ?? new ProviderCallError("provider_unavailable");

  /**
   * The owner's provider to call, its key opened (404 when it is not theirs). A saved key that cannot be opened —
   * `PROVIDER_KEY_SECRET` changed, or the value was moved from another row — is logged and answered as a key the provider
   * refused (`provider_rejected`: its owner must save it again); nothing is sent.
   */
  const callTarget = async (log: FastifyBaseLogger, ownerId: string, providerId: string) => {
    let target;
    try {
      target = await loadProviderForCall(db, ownerId, providerId, secret);
    } catch (err) {
      if (!(err instanceof KeyUnreadableError)) throw err;
      log.error({ err, providerId }, "provider: its saved key cannot be opened (PROVIDER_KEY_SECRET changed, or the value was moved or damaged); its owner must save it again");
      throw new ProviderCallError("provider_rejected");
    }
    if (!target) throw notFound();
    return target;
  };

  api.post(
    "/api/providers",
    {
      schema: {
        params: empty,
        querystring: empty,
        // Either the interfaces (with their own addresses, if any) or the shorthand of one `protocol` (design §10).
        body: z
          .strictObject({
            name: providerName,
            baseUrl,
            apiKey,
            interfaces: interfaceList.optional(),
            overrides: z.array(z.strictObject({ protocol: protocolEnum, baseUrl: z.string().max(1000) })).max(PROTOCOLS.length).optional(),
            protocol: protocolEnum.optional(),
            models: modelList.optional(),
          })
          .refine((b) => (b.interfaces === undefined) !== (b.protocol === undefined), "interfaces, or the shorthand protocol")
          .refine((b) => b.overrides === undefined || b.interfaces !== undefined, "overrides only with interfaces"),
        response: { 201: providerView },
      },
    },
    async (req, reply) => {
      const me = await requirePrincipal(req);
      await writeLimit(req, me.id);
      const b = req.body;
      const common = { name: b.name, apiKey: b.apiKey, models: b.models ?? [] };
      const input =
        b.protocol !== undefined
          ? { ...common, protocol: b.protocol, baseUrl: storedBaseUrl(b.protocol, b.baseUrl) }
          : {
              ...common,
              main: mainOf(b.baseUrl),
              interfaces: b.interfaces!,
              overrides: onceEach(b.overrides)?.map((o) => ({ protocol: o.protocol, baseUrl: storedOverride(o.protocol, o.baseUrl) })),
            };
      const created = await db.tx((t) => createProvider(t, me.id, input, secret));
      return reply.code(201).send(toView(created));
    },
  );

  // Detection before saving (design §4): the typed key, to the typed addresses only; nothing stored.
  api.post(
    "/api/providers/detect",
    {
      schema: {
        params: empty,
        querystring: empty,
        body: z.strictObject({
          baseUrl,
          apiKey,
          overrides: z.array(z.strictObject({ protocol: protocolEnum, baseUrl: z.string().max(1000) })).max(PROTOCOLS.length).optional(),
        }),
        response: { 200: detectedView },
      },
    },
    async (req) => {
      const me = await requirePrincipal(req);
      await callLimit(req, me.id);
      const b = req.body;
      const main = mainOf(b.baseUrl);
      const overrides: Partial<Record<Protocol, string>> = {};
      for (const o of onceEach(b.overrides) ?? []) overrides[o.protocol] = storedOverride(o.protocol, o.baseUrl);
      // The typed key: the probe takes the typed origins (the main address's and every effective address's), and no other.
      return { detected: await detect({ baseUrl: main.url, baseAsTyped: main.asTyped, apiKey: b.apiKey, overrides, keyOrigins: "typed" }) };
    },
  );

  // Detection on edit (design §4): the saved key, under `keyMaySend` (its saved origins), at the addresses typed in the form
  // over the stored ones; nothing stored.
  api.post(
    "/api/providers/:id/detect",
    {
      schema: {
        params: idParams,
        querystring: empty,
        body: z
          .strictObject({
            baseUrl: baseUrl.optional(),
            overrides: z.array(z.strictObject({ protocol: protocolEnum, baseUrl: z.string().max(1000).nullable() })).max(PROTOCOLS.length).optional(),
          })
          .nullish(),
        response: { 200: detectedView },
      },
    },
    async (req) => {
      const me = await requirePrincipal(req);
      await callLimit(req, me.id);
      const target = await callTarget(req.log, me.id, req.params.id);
      const b = req.body ?? {};
      const main = b.baseUrl === undefined ? { url: target.interfaces.baseUrl, asTyped: target.interfaces.baseAsTyped } : mainOf(b.baseUrl);
      const overrides: Partial<Record<Protocol, string>> = {};
      for (const e of target.interfaces.endpoints) if (e.baseUrl !== null) overrides[e.protocol] = e.baseUrl;
      for (const o of onceEach(b.overrides) ?? []) {
        if (o.baseUrl === null) delete overrides[o.protocol];
        else overrides[o.protocol] = storedOverride(o.protocol, o.baseUrl);
      }
      const saved = target.models.map((m) => ({ name: m.name, via: modelRoute(m, target.interfaces).via }));
      return {
        detected: await detect({
          baseUrl: main.url, baseAsTyped: main.asTyped, apiKey: target.apiKey, overrides, keyOrigins: target.keyOrigins,
          ...(saved.length > 0 ? { saved } : {}),
        }),
      };
    },
  );

  api.get(
    "/api/providers",
    { schema: { params: empty, querystring: empty, response: { 200: z.object({ providers: z.array(providerView) }) } } },
    async (req) => {
      const me = await requirePrincipal(req);
      await readLimit(req, me.id);
      return { providers: (await listProviders(db, me.id)).map(toView) };
    },
  );

  api.patch(
    "/api/providers/:id",
    {
      schema: {
        params: idParams,
        querystring: empty,
        // Strict: the protocol of an interface is no field (the interfaces are `interfaces`), so naming it (or anything else) is a 400.
        body: z.strictObject({
          name: providerName.optional(),
          baseUrl: baseUrl.optional(),
          apiKey: apiKey.optional(),
          interfaces: interfaceList.optional(),
          overrides: z.array(z.strictObject({ protocol: protocolEnum, baseUrl: z.string().max(1000).nullable() })).max(PROTOCOLS.length).optional(),
          models: modelList.optional(),
          /** Applying a sync (design §5): the revision of the listing the owner chose from. */
          listingRev: z.number().int().min(0).optional(),
          /** The owner saw the destination changes (`route_change`) and saves them (design §6). */
          confirm: z.boolean().optional(),
        }),
        response: { 200: providerView },
      },
    },
    async (req) => {
      const me = await requirePrincipal(req);
      await writeLimit(req, me.id);
      const b = req.body;
      const { updated, affected } = await db.tx(async (t) => {
        const before = await ownedRow(t, me.id, req.params.id);
        const updated = await updateProvider(
          t,
          me.id,
          req.params.id,
          {
            ...(b.name === undefined ? {} : { name: b.name }),
            ...(b.baseUrl === undefined ? {} : { main: mainOf(b.baseUrl) }),
            ...(b.apiKey === undefined ? {} : { apiKey: b.apiKey }),
            ...(b.interfaces === undefined ? {} : { interfaces: b.interfaces }),
            ...(b.overrides === undefined
              ? {}
              : { overrides: onceEach(b.overrides)!.map((o) => ({ protocol: o.protocol, baseUrl: o.baseUrl === null ? null : storedOverride(o.protocol, o.baseUrl) })) }),
            ...(b.models === undefined ? {} : { models: b.models }),
            ...(b.listingRev === undefined ? {} : { listingRev: b.listingRev }),
            // Not confirmed (absent or false): a save that would move a live Agent is 409 `route_change`.
            confirm: b.confirm === true,
          },
          secret,
        );
        return { updated, affected: await movedAgents(t, req.params.id, before, updated) };
      });
      pushMoved(req.log, me.id, req.params.id, affected);
      return toView(updated);
    },
  );

  api.delete(
    "/api/providers/:id",
    { schema: { params: idParams, querystring: empty, body: noBody, response: { 200: z.object({ ok: z.literal(true) }) } } },
    async (req) => {
      const me = await requirePrincipal(req);
      await writeLimit(req, me.id);
      await db.tx((t) => deleteProvider(t, me.id, req.params.id));
      return { ok: true as const };
    },
  );

  api.post(
    "/api/providers/:id/test",
    {
      schema: {
        params: idParams,
        querystring: empty,
        body: testBody,
        response: { 200: z.union([testPassed, callFailure]) },
      },
    },
    async (req) => {
      const me = await requirePrincipal(req);
      await callLimit(req, me.id);
      const model = req.body?.model;
      const asked = req.body?.protocol;
      let target;
      try {
        target = await callTarget(req.log, me.id, req.params.id);
      } catch (err) {
        // A saved key that cannot be opened: the interface asked for is named, as every answer to a test that asked for one (§10).
        if (err instanceof ProviderCallError) return failed(err, asked);
        throw err;
      }
      const endpoints = effectiveEndpoints(target.interfaces);
      // An interface the provider does not have: nothing to test.
      if (asked !== undefined && !endpoints.some((e) => e.protocol === asked)) throw new AppError(400, "invalid_request");
      const started = performance.now();
      if (model === undefined) {
        const protocol = asked ?? endpoints[0]!.protocol;
        const address = endpoints.find((e) => e.protocol === protocol)!.baseUrl;
        try {
          // The probe checks `keyMaySend` on the URL before it sends.
          await providerProbe.test({ protocol, baseUrl: address, apiKey: target.apiKey, keyOrigins: target.keyOrigins });
          return { ok: true as const, mode: "list" as const, protocol, latencyMs: since(started) };
        } catch (err) {
          const failure = toProviderCallError(err);
          logFailure(req.log, req.params.id, protocol, failure);
          return failed(failure, protocol);
        }
      }
      // One of its saved models; any name while it has none yet.
      const saved = target.models.find((m) => m.name === model);
      if (target.models.length > 0 && saved === undefined) throw new AppError(400, "invalid_request");
      // The interface asked for, else the one a reply would go through (design §3); a model that cannot be called has none.
      let protocol = asked;
      if (protocol === undefined) {
        const route = modelRoute(saved ?? { name: model }, target.interfaces);
        if (route.via === undefined) throw new AppError(400, "invalid_request");
        protocol = route.via;
      }
      const address = endpoints.find((e) => e.protocol === protocol)!.baseUrl;
      // The saved key goes only to an origin it was entered for (design §2, §12): else nothing is sent.
      if (!keyMaySend(address, target.keyOrigins)) {
        const failure = new ProviderCallError("address_not_allowed");
        logFailure(req.log, req.params.id, protocol, failure);
        return failed(failure, protocol);
      }
      // The test may name another interface. Use exactly what a reply there would ask for,
      // including anything learned on that interface, while keeping the test's own short limit.
      const { reasoning, allowed, refusedEfforts } = providerAbilities(saved ?? { name: model }, protocol);
      const signal = AbortSignal.timeout(CHAT_TEST.timeoutMs);
      // Unlike detection and the list-only test, this sends a real chat request for the selected model through
      // the same streaming gateway as a reply. Require actual output AND finish, never just a 200 or a token limit.
      const call = { providerId: req.params.id, name: model, protocol, baseUrl: address, keyStamp: target.keyStamp };
      const remember = async (result: "reply" | "refused") => {
        if (saved === undefined) return;
        try {
          await db.tx((t) => markRouteResult(t, me.id, call, result));
        } catch {
          req.log.warn("provider test outcome could not be recorded");
        }
      };
      try {
        const events = models.stream({
          protocol,
          baseUrl: address,
          apiKey: target.apiKey,
          model,
          system: "",
          messages: [{ role: "user", parts: [{ type: "text", text: CHAT_TEST.text }] }],
          reasoning: callLevel(allowed, "none"),
          refusedEfforts,
          ...(saved ? { provider: { ownerId: me.id, providerId: req.params.id } } : {}),
          maxOutputTokens: CHAT_TEST.maxOutputTokens,
          thinkingSwitch: reasoning,
          // As a reply's call says it (`ModelCall.thinks`); the test's own 15 s (`signal`) bound it whatever it allows.
          thinks: reasoning,
          // As a reply names it (src/models/resolve.ts, design §8): what this upstream refused on this interface is remembered for both.
          upstreamId: providerUpstream(req.params.id, protocol, address),
          signal,
        });
        let answered = false;
        for await (const event of events) {
          if (event.type === "text" && event.delta.trim()) answered = true;
          if (event.type === "finish") {
            if (answered) await remember("reply");
            break;
          }
        }
      } catch (err) {
        // A model that spent its 16 tokens thinking did answer: the connection works.
        if (!(err instanceof ModelError && err.code === "thinking_exhausted")) {
          const failure = chatFailure(err, protocol);
          if (failure.error === "model_refused") await remember("refused");
          logFailure(req.log, req.params.id, protocol, { code: failure.error, ...(failure.upstreamStatus === undefined ? {} : { upstreamStatus: failure.upstreamStatus }) });
          return failure;
        }
      }
      return { ok: true as const, mode: "chat" as const, protocol, latencyMs: since(started) };
    },
  );

  /**
   * The provider's model list for its owner to choose from (design §5): every distinct address read once, carrying every interface
   * on it (`listing-reads.ts`); the union by name, each row with how it would be called; `unlisted`, the interfaces whose address
   * gave no list. What was read is stored as the listing snapshot (a new `listingRev`), which a PATCH with that revision applies.
   * No address gave anything: the first one's failure, as the test answers it, and nothing is stored.
   */
  api.post(
    "/api/providers/:id/models/list",
    {
      schema: {
        params: idParams,
        querystring: empty,
        body: noBody,
        response: {
          200: z.union([
            z.object({
              ok: z.literal(true),
              listed: z.array(listedModel),
              source: z.enum(["upstream", "sibling", "catalogue"]),
              unlisted: z.array(protocolEnum),
              listingRev: z.number().int(),
            }),
            callFailure,
          ]),
        },
      },
    },
    async (req) => {
      const me = await requirePrincipal(req);
      await callLimit(req, me.id);
      let target;
      try {
        target = await callTarget(req.log, me.id, req.params.id);
      } catch (err) {
        if (err instanceof ProviderCallError) return failed(err);
        throw err;
      }
      // Its own `/models` first; when the OpenAI form's is not offered, a sibling listing on the same origin, then the catalogue.
      const { outcomes, snapshot } = await readLists(req.log, req.params.id, target, true);
      if (snapshot === null) return failed(firstFailure(outcomes));
      // 409 `listing_stale` when an edit changed its addresses while this read them.
      // (And when the key was saved again meanwhile: what the old one read is not stored.)
      const listingRev = await db.tx((t) => storeListing(t, me.id, req.params.id, snapshot, target.keyStamp));
      const interfaces = target.interfaces;
      const listed = snapshot.entries.slice(0, MAX_LISTED_MODELS).map((entry) => {
        const saved = target.models.find((m) => m.name === entry.name);
        // A saved model as the apply would leave it (its stored choice and kept sources); a new one with this listing's sources.
        const model = saved && modelRoute(saved, interfaces).via !== undefined ? saved : saved ? applyListing([saved], snapshot)[0]! : entry;
        const route = modelRoute(model, interfaces);
        const { audioIn: _audio, ...hints } = modelHints(entry.name);
        return {
          name: entry.name,
          ...hints,
          ...(providerAudio(req.params.id, model, interfaces) ? { audioIn: true as const } : {}),
          added: saved !== undefined,
          ...(route.via === undefined ? { unavailable: route.unavailable, declared: route.declared } : { via: route.via }),
        };
      });
      return { ok: true as const, listed, source: sourceOf(snapshot), unlisted: unlistedOf(snapshot), listingRev };
    },
  );

  /**
   * List and apply in one (API only; design §5): every address read as `…/models/list` reads it but without discovery (one
   * request per form, as ever), every name added, the snapshot stored and its sources applied under the provider's row lock. A
   * change of where a live Agent's next turn goes is 409 `route_change` unless `confirm` (design §6).
   */
  api.post(
    "/api/providers/:id/models/refresh",
    {
      schema: {
        params: idParams,
        querystring: empty,
        body: z.strictObject({ confirm: z.boolean().optional() }).nullish(),
        response: { 200: z.object({ listed: z.array(z.string()), provider: providerView }) },
      },
    },
    async (req) => {
      const me = await requirePrincipal(req);
      await callLimit(req, me.id);
      const target = await callTarget(req.log, me.id, req.params.id);
      // Each read's own answer (`noListIsEmpty`): JSON without a list is the empty list refresh always answered; a 200 that is no
      // JSON (HTML) is that address's failure. An address that listed is applied whatever another one answered.
      const { outcomes, snapshot } = await readLists(req.log, req.params.id, target, false, true);
      if (snapshot === null) {
        // No address listed: an address's failure is answered (the first one's); none failed — JSON without a list at every
        // address — is the empty list, nothing added and nothing stored.
        if (outcomes.some((o) => o.failure !== undefined)) throw firstFailure(outcomes);
        const row = await ownedRow(db, me.id, req.params.id);
        if (row === undefined) throw notFound();
        return { listed: [], provider: toView(row) };
      }
      const listed = snapshot.entries.map((e) => e.name);
      const { provider, affected } = await db.tx(async (t) => {
        const before = await ownedRow(t, me.id, req.params.id);
        // Under the row lock: a snapshot read at addresses it no longer has, or with a key saved again since, is listing_stale.
        const provider = await mergeListedModels(t, me.id, req.params.id, listed, {
          listing: snapshot,
          confirm: req.body?.confirm === true,
          keyStamp: target.keyStamp,
        });
        return { provider, affected: await movedAgents(t, req.params.id, before, provider) };
      });
      pushMoved(req.log, me.id, req.params.id, affected);
      return { listed, provider: toView(provider) };
    },
  );
}
