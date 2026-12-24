import { z } from "zod";
import { PROTOCOLS, REASONING_LEVELS, type Config, type Protocol, type ReasoningLevel, type SiteJobs, type SiteModel } from "./config.ts";
import type { Queryable } from "./db.ts";
import { costsNothing } from "./metering/prices.ts";
import { mayTakeOver } from "./site-takeovers.ts";
import { catalogueName } from "./providers/hints.ts";
import { keyMaySend } from "./providers/interfaces.ts";

/**
 * What the back office says of the site's models and its own jobs (docs/design/2026-12-16-admin-models-and-services.md §5, slice 1, with
 * "After review"), and the list the running app uses, made from it.
 *
 * Two tables (migration 155): `site_connections` — the vendors the site buys from, connected on 供应商 — and `site_versions`, append-only,
 * whose LAST row is live: `{models: [entry], jobs: {memory?, look?}, takeovers?}`. An entry names a site model by its id and says
 * - of a model of the deployment's `SITE_MODELS`: its name, tier, its two prices (inherited or copied from the catalogue when crossing zero), and whom it is offered to;
 * - of a model of a connection (a vendor connected on 供应商, or a deployment route moved in): its ROUTE — the connection and the
 *   vendor's name for it — and everything that was copied when it was saved (window, output limit, abilities, `thinkingSwitch` derived
 *   as for people's own models, the official price and the points it gave), so nothing of it follows the catalogue by itself, but where
 *   its window ends when it is called (models/resolve.ts `siteWindow`).
 * Whom (`audience`): everybody (absent), only the operator's own account (`me`, with whose), or no new people (`no_new`: Agents on it go on).
 *
 * THE builder (`buildSite`) is pure: the deployment's list, the live version and the connections give the same `SiteModel` objects
 * `resolveModel`, admission and settlement already read — in the deployment's order, then the added models in the version's order.
 * Each entry is checked alone: one that cannot be read, or whose connection is gone, gives way to the deployment's model (or is left out,
 * for an added one) with one log line; a job naming a model that is not there gives way to the deployment's choice. The content of these
 * tables is never a reason not to start. `publishSite` reads, builds everything, then assigns the list and the jobs in one step.
 *
 * With both tables empty the list is the deployment's exactly (the golden test, tests/site-config-golden.test.ts): nothing changes until
 * the back office publishes.
 */

/** Whom a model is offered to for a NEW choice (Agents already on it go on whatever this says). */
export const AUDIENCES = ["all", "me", "no_new"] as const;
export type Audience = (typeof AUDIENCES)[number];

/** A model of a connection: where it is called, and what was copied when it was saved. */
export interface RouteEntry {
  /** `site_connections.id`. */
  connection: string;
  /** The vendor's name for it (what a call sends). */
  model: string;
  contextTokens: number;
  maxOutputTokens: number;
  vision: boolean;
  pdf: boolean;
  reasoning: ReasoningLevel[];
  thinkingSwitch?: boolean;
  tools: boolean;
  /** The vendor's official price when it was saved, US dollars per million tokens in and out; absent for a moved-in route or a model the catalogue did not know. */
  official?: { input: number; output: number };
}

/** One model's entry in a version. */
export interface ModelEntry {
  id: string;
  label?: string;
  tier?: SiteModel["tier"];
  inputMicroPerToken?: number;
  outputMicroPerToken?: number;
  audience?: Audience;
  /** With `audience: "me"`: whose own account (a principal id). */
  me?: string;
  route?: RouteEntry;
}

/** A version's body. */
export interface SiteBody {
  models: ModelEntry[];
  jobs: SiteJobs;
  takeovers?: Record<string, Pick<SiteModel, "instead" | "standIn">>;
}

/** A vendor connected on 供应商 (a row of `site_connections`). Never the key: that is in `site_secrets` under `slot`. */
export interface SiteConnection {
  id: string;
  vendor: string;
  name: string;
  protocol: Protocol;
  baseUrl: string;
  keyOrigins: string[];
  /** Where its key is kept: its own slot, `connection:<id>` (a moved-in route's too: its key was copied there). */
  slot: string;
  /** The deployment variable a moved-in route read (which route it was: never where its key is); null for a connection made on 供应商. */
  variable: string | null;
  /** The model names its vendor listed when it was connected. */
  listing: string[];
  /** Raised by each key change: a command that changes the key names the one its page saw. */
  revision: number;
  createdAt: Date;
}

/** The live version: its row id and body; null while no version was ever written. */
export interface LiveVersion {
  id: string;
  body: SiteBody;
}

type Log = { warn(details: Record<string, unknown>, msg: string): void };

/** A unit price: a whole number of micro-points per token, 0 or more, that a JS number holds exactly (as admission and settlement use it). */
const price = z.number().refine((n) => Number.isSafeInteger(n) && n >= 0, "a whole number of micro-points per token, 0 or more");
const dollars = z.number().refine((n) => Number.isFinite(n) && n >= 0);

const routeSchema = z.strictObject({
  connection: z.uuid(),
  model: z.string().min(1).max(200),
  contextTokens: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive(),
  vision: z.boolean(),
  pdf: z.boolean(),
  reasoning: z.array(z.enum(REASONING_LEVELS)),
  thinkingSwitch: z.boolean().optional(),
  tools: z.boolean(),
  official: z.strictObject({ input: dollars, output: dollars }).optional(),
});

/** One entry, each field as the deployment's own checks take it (config.ts `siteModelSchema`); strict. */
export const entrySchema = z
  .strictObject({
    id: z.string().min(1).max(64),
    label: z.string().trim().min(1).max(100).optional(),
    tier: z.enum(["free", "paid", "none"]).optional(),
    inputMicroPerToken: price.optional(),
    outputMicroPerToken: price.optional(),
    audience: z.enum(AUDIENCES).optional(),
    me: z.uuid().optional(),
    route: routeSchema.optional(),
  })
  // Whose `me` is goes with `me` alone; a route's model stands on its own (nothing of the deployment's to fall back to).
  .refine((e) => (e.audience === "me") === (e.me !== undefined), "me with audience me alone")
  .refine((e) => e.route === undefined || (e.label !== undefined && e.tier !== undefined && e.inputMicroPerToken !== undefined && e.outputMicroPerToken !== undefined), "a route's model has its name, tier and prices")
  .refine((e) => e.tier !== "none" || costsNothing(e), "a model offered without points must have zero prices")
  .refine((e) => e.route === undefined || e.route.contextTokens > e.route.maxOutputTokens, "a window larger than the output limit");

const target = z.string().min(1).max(64);
const takeover = z.strictObject({ instead: target.optional(), standIn: target.optional() }).refine(t => t.instead || t.standIn);
const jobsSchema = z.strictObject({ memory: z.string().min(1).max(64).nullable().optional(), look: z.string().min(1).max(64).nullable().optional() });

/** `value` without its undefined fields (what a parse leaves for an absent optional one). */
const defined = <T extends Record<string, unknown>>(value: T): T => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;

/**
 * A stored body as entries: each one the schema takes; one it does not take (a later code change, a hand edit) is left out with one line,
 * and so is a second entry of an id. Jobs it cannot read are none (the deployment's choice).
 */
export function parseBody(value: unknown, log?: Log): SiteBody {
  const raw = typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const models: ModelEntry[] = [];
  for (const item of Array.isArray(raw.models) ? raw.models : []) {
    const parsed = entrySchema.safeParse(item);
    if (!parsed.success || models.some((m) => m.id === parsed.data.id)) {
      log?.warn({ metric: "site_entry_unreadable" }, "模型与功能: a model's stored entry is not readable; that model is the deployment's as it is");
      continue;
    }
    const { route, ...rest } = parsed.data;
    models.push(defined({ ...rest, ...(route === undefined ? {} : { route: defined(route) as RouteEntry }) }) as ModelEntry);
  }
  const jobs = jobsSchema.safeParse(raw.jobs ?? {});
  if (!jobs.success) log?.warn({ metric: "site_jobs_unreadable" }, "模型与功能: the stored jobs are not readable; the deployment's choice is used");
  const body: SiteBody = { models, jobs: jobs.success ? (defined(jobs.data) as SiteJobs) : {} };
  if (raw.takeovers !== undefined) {
    const warn = () => log?.warn({ metric: "site_takeover_unreadable" }, "模型与功能：有一项接替设置无法读取，已略过");
    if (!raw.takeovers || typeof raw.takeovers !== "object" || Array.isArray(raw.takeovers)) warn();
    else body.takeovers = Object.fromEntries(Object.entries(raw.takeovers).flatMap(([id, value]) => {
      const result = takeover.safeParse(value);
      if (target.safeParse(id).success && result.success) return [[id, defined(result.data)]];
      warn();
      return [];
    }));
  }
  return body;
}

/** Whether `c`'s key was entered for its own address's origin alone (what a model without `keyOrigins` sends its key to). */
const isOwnOrigin = (c: SiteConnection): boolean => c.keyOrigins.length === 1 && c.keyOrigins[0] === new URL(c.baseUrl).origin;

/** A route model's `SiteModel`, on its connection; never a key, only its slot. */
function routeModel(entry: ModelEntry, route: RouteEntry, connection: SiteConnection): SiteModel {
  return {
    id: entry.id,
    label: entry.label!,
    tier: entry.tier!,
    protocol: connection.protocol,
    baseUrl: connection.baseUrl,
    keySlot: connection.slot,
    // The origins its key was entered for — said only where they are not simply its address's, which a model without them means.
    ...(isOwnOrigin(connection) ? {} : { keyOrigins: [...connection.keyOrigins] }),
    model: route.model,
    inputMicroPerToken: entry.inputMicroPerToken!,
    outputMicroPerToken: entry.outputMicroPerToken!,
    maxOutputTokens: route.maxOutputTokens,
    contextTokens: route.contextTokens,
    vision: route.vision,
    pdf: route.pdf,
    reasoning: [...route.reasoning],
    ...(route.thinkingSwitch === undefined ? {} : { thinkingSwitch: route.thinkingSwitch }),
    tools: route.tools,
  };
}

/** Whom `entry` offers its model to, as the `SiteModel` fields that say it (nothing for everybody). */
const audienceOf = (entry: ModelEntry): Pick<SiteModel, "offShelf" | "onlyFor"> =>
  entry.audience === "no_new" ? { offShelf: true } : entry.audience === "me" && entry.me !== undefined ? { onlyFor: [entry.me] } : {};

/** What the build left out or gave way, for its log lines (ids only). */
export interface Dropped {
  entries: string[];
  takeovers?: string[];
  jobs: Array<keyof SiteJobs>;
}

/**
 * THE builder (see the head): the deployment's `deployment` with `live` applied — each of its models as it is unless the version has an
 * entry for it; then the version's models of a connection the deployment has not, in the version's order — and the jobs that name a model
 * of that list (the look's: one that sees images). `live` null: the deployment's list, and no jobs.
 */
export function buildSite(deployment: readonly SiteModel[], live: SiteBody | null, connections: readonly SiteConnection[]): { models: SiteModel[]; jobs: SiteJobs | null; dropped: Dropped } {
  const dropped: Dropped = { entries: [], jobs: [] };
  if (live === null) return { models: [...deployment], jobs: null, dropped };
  const byId = new Map(live.models.map((e) => [e.id, e]));
  // A connection's key goes only to the origins it was entered for (its stored `key_origins`, checked here and again on each request's
  // final url): one whose address is on no such origin is as gone — its models give way — until its key is entered again.
  const connectionOf = (id: string) => connections.find((c) => c.id === id && keyMaySend(c.baseUrl, c.keyOrigins));
  const models: SiteModel[] = deployment.map((d) => {
    const entry = byId.get(d.id);
    if (entry === undefined) return d;
    if (entry.route !== undefined) {
      const connection = connectionOf(entry.route.connection);
      if (connection === undefined) {
        dropped.entries.push(d.id);
        return d;
      }
      // A moved route keeps its deployment's cache discount without adding fields an older strict entry parser would reject.
      const cache = connection.variable !== null && d.cachedInputMicroPerToken !== undefined ? { cachedInputMicroPerToken: d.cachedInputMicroPerToken } : {};
      return { ...routeModel(entry, entry.route, connection), ...cache, ...audienceOf(entry) };
    }
    const changed: Partial<Pick<SiteModel, "label" | "tier" | "inputMicroPerToken" | "outputMicroPerToken">> = defined({
      label: entry.label,
      tier: entry.tier,
      inputMicroPerToken: entry.inputMicroPerToken,
      outputMicroPerToken: entry.outputMicroPerToken,
    });
    return { ...d, ...changed, ...audienceOf(entry) };
  });
  for (const entry of live.models) {
    if (entry.route === undefined || deployment.some((d) => d.id === entry.id)) continue;
    const connection = connectionOf(entry.route.connection);
    if (connection === undefined) {
      dropped.entries.push(entry.id);
      continue;
    }
    models.push({ ...routeModel(entry, entry.route, connection), ...audienceOf(entry) });
  }
  // Copy only the models with a declaration. Rebuilding from the deployment must also undo a previous version.
  for (const [id, links] of Object.entries(live.takeovers ?? {})) {
    const index = models.findIndex(m => m.id === id);
    for (const kind of ["instead", "standIn"] as const) {
      const to = links[kind];
      if (to === undefined) continue;
      const choice = models[index];
      const candidate = models.find(m => m.id === to);
      if (choice && candidate && mayTakeOver(choice, candidate)) models[index] = { ...choice, [kind]: to };
      else (dropped.takeovers ??= []).push(id);
    }
  }
  // A job's model is one offered to everybody (After review 4 and the ruling on it: never one only the operator may choose — the site's
  // own jobs carry everybody's words); null is a job pinned without a model.
  const open = (id: string) => models.find((m) => m.id === id && m.onlyFor === undefined);
  const jobs: SiteJobs = {};
  if (live.jobs.memory !== undefined) {
    if (live.jobs.memory === null || open(live.jobs.memory)) jobs.memory = live.jobs.memory;
    else dropped.jobs.push("memory");
  }
  if (live.jobs.look !== undefined) {
    if (live.jobs.look === null || open(live.jobs.look)?.vision) jobs.look = live.jobs.look;
    else dropped.jobs.push("look");
  }
  return { models, jobs, dropped };
}

interface ConnectionRow {
  id: string;
  vendor: string;
  name: string;
  protocol: Protocol;
  base_url: string;
  key_origins: string[];
  slot: string;
  variable: string | null;
  listing: unknown;
  revision: number;
  created_at: Date;
}

const toConnection = (r: ConnectionRow): SiteConnection => ({
  id: r.id,
  vendor: r.vendor,
  name: r.name,
  protocol: r.protocol,
  baseUrl: r.base_url,
  keyOrigins: r.key_origins,
  slot: r.slot,
  variable: r.variable,
  listing: Array.isArray(r.listing) ? r.listing.filter((n): n is string => typeof n === "string") : [],
  revision: r.revision,
  createdAt: r.created_at,
});

/** Whether `err` is PostgreSQL's undefined_table: a schema from before migration 155 (a test of an older migration; a Down). */
const noTable = (err: unknown): boolean => (err as { code?: string }).code === "42P01";

/** A withdrawal can leave replies and charges behind. Look up only the missing ids on this page,
 * in one read, without bringing a route back into the catalogue. A model taken out of the deployment's own
 * list was perhaps never named by a version: then what the public catalogue calls that model, when it knows it. */
export async function withdrawnLabels(q: Queryable, config: Pick<Config, "siteModels">, ids: string[]) {
  const missing = new Set(ids);
  for (const m of config.siteModels) missing.delete(m.id);
  const labels = new Map<string, string>();
  if (!missing.size) return labels;
  try {
    const { rows } = await q.query<{ id: string; label: unknown }>(
      `select distinct on (m->>'id') m->>'id' as id, m->'label' as label
         from site_versions v
         cross join lateral jsonb_array_elements(case when jsonb_typeof(v.body->'models') = 'array' then v.body->'models' else '[]'::jsonb end) m
        where m->>'id' = any($1::text[]) and jsonb_typeof(m->'label') = 'string'
        order by m->>'id', v.id desc`, [[...missing]],
    );
    for (const row of rows) {
      const label = entrySchema.shape.label.safeParse(row.label);
      if (label.success && label.data) labels.set(row.id, label.data);
    }
  } catch (err) {
    if (!noTable(err)) throw err;
  }
  for (const id of missing) {
    const name = labels.has(id) ? undefined : catalogueName(id);
    if (name !== undefined) labels.set(id, name);
  }
  return labels;
}

/** The connections not taken back, oldest first; none before migration 155. */
export async function readConnections(q: Queryable): Promise<SiteConnection[]> {
  try {
    const { rows } = await q.query<ConnectionRow>(
      `select id, vendor, name, protocol, base_url, key_origins, slot, variable, listing, revision, created_at
         from site_connections where retired_at is null order by created_at, id`,
    );
    return rows.filter((r) => (PROTOCOLS as readonly string[]).includes(r.protocol)).map(toConnection);
  } catch (err) {
    if (noTable(err)) return [];
    throw err;
  }
}

/** The live version (the last row), parsed; null while there is none, or before migration 155. */
export async function readLive(q: Queryable, log?: Log): Promise<LiveVersion | null> {
  try {
    // (By the column, a number: `9` before `10`.)
    const { rows } = await q.query<{ id: string; body: unknown }>("select v.id::text as id, v.body from site_versions v order by v.id desc limit 1");
    return rows[0] === undefined ? null : { id: rows[0].id, body: parseBody(rows[0].body, log) };
  } catch (err) {
    if (noTable(err)) return null;
    throw err;
  }
}

/**
 * The deployment's own list behind a configuration's `siteModels`: each list a publication made remembers the one it was made from;
 * any other list — as loaded from `SITE_MODELS`, or one a test or script put there — is the deployment's itself. So every publication
 * rebuilds from the deployment whatever the last one made.
 */
const madeFrom = new WeakMap<readonly SiteModel[], readonly SiteModel[]>();
export const deploymentOf = (config: Pick<Config, "siteModels">): readonly SiteModel[] => madeFrom.get(config.siteModels) ?? config.siteModels;

/** The list the site uses (`buildSite` over what is committed), with the refused thinking levels learned on each route; no assignment. */
export async function loadSite(
  q: Queryable,
  deployment: readonly SiteModel[],
  log?: Log,
): Promise<{ models: SiteModel[]; jobs: SiteJobs | null; live: LiveVersion | null; connections: SiteConnection[] }> {
  const live = await readLive(q, log);
  const connections = live === null ? [] : await readConnections(q);
  const built = buildSite(deployment, live?.body ?? null, connections);
  for (const id of built.dropped.takeovers ?? []) log?.warn({ metric: "site_takeover_dropped", model: id }, "模型与功能：接替条件已变，已略过");
  for (const id of built.dropped.entries) log?.warn({ metric: "site_entry_without_connection", model: id }, "模型与功能: a model's connection is gone; it is the deployment's, or not offered");
  for (const job of built.dropped.jobs) log?.warn({ metric: "site_job_model_gone", job }, "模型与功能: a job's model is not there; the deployment's choice is used");
  return { models: built.models, jobs: built.jobs, live, connections };
}

/** Each configuration's rebuild in progress: the next one waits for it. */
const rebuilding = new WeakMap<object, Promise<unknown>>();

/**
 * Rebuilds `config.siteModels` and `config.siteJobs` from what is committed (`loadSite` over the deployment's own list) and answers the
 * live version: at start, after a command's commit, at the page's read. One after another per configuration, so a rebuild that began
 * before a commit never lands after the one that read it. Everything is built before anything is assigned.
 */
export function publishSite(q: Queryable, config: Pick<Config, "siteModels" | "siteJobs">, log?: Log): Promise<LiveVersion | null> {
  const before = rebuilding.get(config) ?? Promise.resolve();
  const next = before
    .catch(() => {})
    .then(async () => {
      const deployment = deploymentOf(config);
      const { models, jobs, live } = await loadSite(q, deployment, log);
      madeFrom.set(models, deployment);
      config.siteModels = models;
      if (jobs === null) delete config.siteJobs;
      else config.siteJobs = jobs;
      return live;
    });
  rebuilding.set(config, next);
  return next;
}
