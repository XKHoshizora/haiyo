import { randomUUID } from "node:crypto";
import { lookWriterModel } from "./agents/look-writer.ts";
import type { Config, Protocol, SiteJobs, SiteModel } from "./config.ts";
import type { Queryable, Tx } from "./db.ts";
import { memoryModel } from "./memory/call.ts";
import { siteKeyOrigins } from "./models/resolve.ts";
import { chatModelSlot, connectionSlot } from "./site-key-slots.ts";
import { storeSiteKey, type SiteKeys, type SiteSecretRow } from "./site-keys.ts";
import { deploymentOf, readConnections, readLive, type ModelEntry, type RouteEntry, type SiteBody, type SiteConnection } from "./site-config.ts";
import { vendorOfHost } from "./site-vendors.ts";

/**
 * The writes of 模型与功能 and 供应商 (docs/design/2026-12-16-admin-models-and-services.md §5, slice 1): ONE lock for every change of the
 * site's versions and connections, the version appended, a connection written — and the two changes that need no vendor: a deployment
 * route moved in (搬进后台), and the jobs pinned at the first publication. All on the command's transaction; the running app's list is
 * rebuilt after the commit (src/site-config.ts `publishSite`).
 */

/** The one lock every writer of the site's versions and connections takes (in its transaction, until it ends). */
export async function lockSite(t: Queryable): Promise<void> {
  await t.query("select pg_advisory_xact_lock(hashtextextended('site_versions', 0))");
}

/** Appends `body` as the live version, written by the audit row `auditId`; its row id. */
export async function writeVersion(t: Tx, body: SiteBody, auditId: string): Promise<string> {
  const { rows } = await t.query<{ id: string }>("insert into site_versions (body, audit_id) values ($1::jsonb, $2) returning id::text as id", [JSON.stringify(body), auditId]);
  return rows[0]!.id;
}

/** What is written of a new connection (its id is made here unless given). */
export interface NewConnection {
  id?: string;
  vendor: string;
  name: string;
  protocol: Protocol;
  baseUrl: string;
  keyOrigins: string[];
  slot: string;
  variable: string | null;
  listing: string[];
}

/** Writes a connection; answers it as read. */
export async function insertConnection(t: Tx, c: NewConnection, auditId: string): Promise<SiteConnection> {
  const id = c.id ?? randomUUID();
  const { rows } = await t.query<{ created_at: Date }>(
    `insert into site_connections (id, vendor, name, protocol, base_url, key_origins, slot, variable, listing, audit_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10) returning created_at`,
    [id, c.vendor, c.name, c.protocol, c.baseUrl, c.keyOrigins, c.slot, c.variable, JSON.stringify(c.listing), auditId],
  );
  return { id, vendor: c.vendor, name: c.name, protocol: c.protocol, baseUrl: c.baseUrl, keyOrigins: [...c.keyOrigins], slot: c.slot, variable: c.variable, listing: [...c.listing], revision: 1, createdAt: rows[0]!.created_at };
}

/**
 * The jobs a publication writes (After review 6): those `body` names, and — while it names none for a job — what that job uses NOW in
 * `config`, the running list (`memoryModel`, `lookWriterModel`: the deployment's starting value, else the cheapest offered to
 * everybody), or null when it uses none. So the first publication pins EVERY job, also one that had no model, and from then on a job
 * never moves by itself (an offer of a cheaper free model, or a first seeing one, does not take memory or looks with it).
 */
export function pinnedJobs(jobs: SiteJobs, config: Pick<Config, "siteModels" | "memory" | "look" | "siteJobs">): SiteJobs {
  return {
    memory: jobs.memory !== undefined ? jobs.memory : (memoryModel(config)?.id ?? null),
    look: jobs.look !== undefined ? jobs.look : (lookWriterModel(config)?.id ?? null),
  };
}

/** The live body, or the empty one while there is no version. */
export const bodyOf = (live: { body: SiteBody } | null): SiteBody => live?.body ?? { models: [], jobs: {} };

/**
 * A route of the deployment the back office can take over (搬进后台): the deployment's models that are called at one address, through one
 * interface, with one key variable — and not moved in yet.
 */
export interface DeploymentRoute {
  protocol: Protocol;
  baseUrl: string;
  variable: string;
  /** The deployment's ids of its models, in the deployment's order. */
  models: string[];
}

/** Every deployment route not yet moved in, in the deployment's order of its first model. */
export function deploymentRoutes(config: Pick<Config, "siteModels">, body: SiteBody): DeploymentRoute[] {
  const out: DeploymentRoute[] = [];
  for (const d of deploymentOf(config)) {
    if (d.apiKeyEnv === undefined || body.models.some((e) => e.id === d.id && e.route !== undefined)) continue;
    const found = out.find((r) => r.protocol === d.protocol && r.baseUrl === d.baseUrl && r.variable === d.apiKeyEnv);
    if (found) found.models.push(d.id);
    else out.push({ protocol: d.protocol, baseUrl: d.baseUrl, variable: d.apiKeyEnv, models: [d.id] });
  }
  return out;
}

/** A model as its route entry copies it (everything a call and admission read of it, nothing learned), at the connection `connection`. */
export function routeOf(m: SiteModel, connection: string, official?: RouteEntry["official"]): RouteEntry {
  return {
    connection,
    model: m.model,
    contextTokens: m.contextTokens,
    maxOutputTokens: m.maxOutputTokens,
    vision: m.vision,
    pdf: m.pdf,
    reasoning: [...m.reasoning],
    ...(m.thinkingSwitch === undefined ? {} : { thinkingSwitch: m.thinkingSwitch }),
    tools: m.tools,
    ...(official === undefined ? {} : { official }),
  };
}

/**
 * 搬进后台 (§5 "First start after 155"): the deployment route `route` becomes a connection of the back office — same interface, same
 * address, the same key copied by the caller into the connection's own slot (`connection:<id>`: nothing is typed and nothing is called;
 * two routes that read one variable get a copy each, and never share a key afterwards) — and each of its models an entry with its route
 * and the values in effect now (a name, a tier or a price 站点模型 changed included; whom it is offered to kept).
 * The list the site uses is then what it was (the golden test): only where each model's values come from changed. Answers the new
 * body and the connection, both to be written by the caller (under `lockSite`).
 */
export function movedIn(config: Pick<Config, "siteModels">, body: SiteBody, route: DeploymentRoute): { body: SiteBody; connection: NewConnection & { id: string } } {
  const id = randomUUID();
  const connection = {
    id,
    // Its vendor by its host (ruling 9): what a new key's known prefix is checked against.
    vendor: vendorOfHost(route.baseUrl),
    name: new URL(route.baseUrl).hostname,
    protocol: route.protocol,
    baseUrl: route.baseUrl,
    keyOrigins: siteKeyOrigins(route),
    slot: connectionSlot(id),
    variable: route.variable,
    listing: [],
  };
  const models: ModelEntry[] = body.models.map((entry) => {
    if (!route.models.includes(entry.id)) return entry;
    return movedEntry(config, entry.id, id, entry);
  });
  for (const modelId of route.models) if (!models.some((e) => e.id === modelId)) models.push(movedEntry(config, modelId, id, null));
  return { body: { ...body, models }, connection };
}

/**
 * 搬进后台, under the caller's lock (`connection.moveIn`; the golden test): the connection of `movedIn` inserted, the key in use now for
 * the route — the table's row for its slot, else its variable — copied into the connection's own slot (ruling 8: from then on nothing
 * reads the deployment's entry for it; none to copy when it has none yet), and the version written with the jobs pinned. Answers the
 * key rows to make live once committed.
 */
export async function moveIn(
  t: Tx,
  config: Config,
  keys: Pick<SiteKeys, "siteKey"> | undefined,
  body: SiteBody,
  route: DeploymentRoute,
  auditId: string,
): Promise<{ connection: SiteConnection; version: string; rows: SiteSecretRow[] }> {
  const moved = movedIn(config, body, route);
  const connection = await insertConnection(t, moved.connection, auditId);
  const now = keys?.siteKey(chatModelSlot(route.variable)) ?? null;
  const rows = now === null ? [] : [await storeSiteKey(t, config.providerKeySecret, { slot: connection.slot, value: now, auditId })];
  const version = await writeVersion(t, { ...moved.body, jobs: pinnedJobs(moved.body.jobs, config) }, auditId);
  return { connection, version, rows };
}

function movedEntry(config: Pick<Config, "siteModels">, modelId: string, connectionId: string, entry: ModelEntry | null): ModelEntry {
  // The values in effect now: the running list's (the deployment's with any change 站点模型 made), never what was learned of the route.
  const now = config.siteModels.find((m) => m.id === modelId) ?? deploymentOf(config).find((m) => m.id === modelId)!;
  const deployed = deploymentOf(config).find((m) => m.id === modelId)!;
  return {
    id: modelId,
    label: now.label,
    tier: now.tier,
    inputMicroPerToken: now.inputMicroPerToken,
    outputMicroPerToken: now.outputMicroPerToken,
    ...(entry?.audience === undefined ? {} : { audience: entry.audience }),
    ...(entry?.me === undefined ? {} : { me: entry.me }),
    route: routeOf(deployed, connectionId),
  };
}

/** The live version and the connections, as one read of the committed state (under `lockSite`, the state a command changes). */
export async function readSite(q: Queryable): Promise<{ live: Awaited<ReturnType<typeof readLive>>; connections: SiteConnection[] }> {
  const live = await readLive(q);
  return { live, connections: await readConnections(q) };
}
