import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { MailPolicy } from "../../auth/mailer.ts";
import { PRODUCT_NAME } from "../../brand.ts";
import type { Config, SiteModel } from "../../config.ts";
import type { Tx } from "../../db.ts";
import { costsNothing } from "../../metering/prices.ts";
import { providerAbilities, providerDefaultContext } from "../../models/resolve.ts";
import { modelHints, officialPriceUpTo } from "../../providers/hints.ts";
import { buildSite, deploymentOf, parseBody, type ModelEntry, type SiteBody, type SiteConnection } from "../../site-config.ts";
import { clearSiteKey, connectionSlot, storeSiteKey, type SiteSecretRow } from "../../site-keys.ts";
import { destination, processors } from "../../site-takeovers.ts";
import { modelRecipients } from "../../recipient-terms.ts";
import { holdShapeOf, pricesFit, onShelf } from "../../site-models.ts";
import { bodyOf, deploymentRoutes, insertConnection, lockSite, moveIn, pinnedJobs, readSite, writeVersion } from "../../site-store.ts";
import { endTrial, priceOf, pricesKnown, priceUnclear, trialOf, type Trial } from "../../site-trials.ts";
import { checkNewOffers } from "../site-offers.ts";
import { mailOwners } from "../owners.ts";
import { REASON_CATEGORIES } from "../audit.ts";
import { CommandRefused, type Command, type CommandContext } from "../registry.ts";

/**
 * 供应商 and 模型与功能 (docs/design/2026-12-16-admin-models-and-services.md, slice 1, with "After review"): the commands that change the
 * site's vendors and models. The owner's (`site.secrets` for what holds a key, `site.models` for what is offered), each on the
 * dispatcher's transaction under ONE lock (src/site-store.ts `lockSite`), each holding the live version as the page saw it (`expected`:
 * its id, null while there is none) — another one written since refuses `site_changed` (「别人刚改过，请重新打开」) and changes nothing.
 * - `connection.save` — a vendor connected (a trial of kind `connect`: its key stored under `connection:<id>`), or more models of one
 *   (kind `connection`): the models chosen, each TRIED in that trial, offered to everybody or to the operator alone (先只给我自己试);
 * - `connection.key` — a new key of a connection, tried (kind `key`); a moved-in one's written to every slot that still reads the old
 *   key (pictures, judgement channels: After review 5);
 * - `connection.moveIn` — a deployment route taken over (搬进后台): nothing typed, nothing called, the list the same (the golden test);
 * - `connection.retire` — a connection none of whose models is on the list any more: its key deleted;
 * - `site.publish` — whom a model is offered to, 免费/付费/不花点数, its name; which model memory and looks use (a job's model TRIED first);
 * - `site.restore` — 恢复到这一版: an earlier version, or version 0 (部署时的设置), written again with its jobs (a model something of
 *   people's is on stays, offered to no new people).
 * A priced model follows its official price. Only the operator can offer one without a known positive price at zero.
 *
 * Each owner is mailed when a change adds a recipient of people's words. The first publication pins the jobs.
 * After commit the running list is rebuilt. Audit rows name a connection (`connection:<id>`) and count;
 * receipts hold ids and counts; no key, address or model's words are in either.
 */

/** The share of the vendor's official price that points follow, for the whole site (After review 2): 照厂商价. 额度与价格 chooses it later. */
export const PRICE_SHARE = 1;
/** The longest window a model of a connection is given. */
export const MAX_WINDOW = 200_000;
/**
 * The window of `model`, which itself has room for `own` tokens: no longer than `MAX_WINDOW`, and never past the prompt length its price
 * holds for. A site model has ONE price per token, and a vendor whose price steps up asks the higher one for the whole request, so a
 * reply past the step would cost the site several times what it is charged for. Ending the window there keeps the two equal; an older
 * part of a long chat then leaves the window a little sooner, as it does on any model with less room.
 */
const windowOf = (model: string, own: number): number => Math.min(own, MAX_WINDOW, officialPriceUpTo(model) ?? MAX_WINDOW);

const version = z.string().regex(/^[0-9]{1,19}$/).nullable();
const modelId = z.string().min(1).max(64);
const audience = z.enum(["all", "me", "no_new"]);
const tier = z.enum(["free", "paid", "none"]);

/** Points per token (micro-points) for an official price in dollars per million tokens: up, so a vendor that charges is never 0. */
export const pointsOf = (dollarsPerMillion: number): number =>
  dollarsPerMillion === 0 ? 0 : Math.max(1, Math.ceil(Number((dollarsPerMillion * 1000 * PRICE_SHARE).toFixed(6))));

type Prices = Pick<SiteModel, "inputMicroPerToken" | "outputMicroPerToken">;

/**
 * The choices a model has, for the page and for the commands alike. One with a price of its own keeps 免费 and 付费 whatever the
 * catalogue knows today; 不花点数 needs a catalogue that was read and states no price above zero for the name.
 */
export function tiersFor(model: string, saved?: Prices): Array<SiteModel["tier"]> {
  const official = priceOf(model);
  const free = official !== null && costsNothing({ inputMicroPerToken: pointsOf(official.input), outputMicroPerToken: pointsOf(official.output) });
  if (saved !== undefined && !costsNothing(saved)) return free ? ["free", "paid", "none"] : ["free", "paid"];
  if (!pricesKnown() || priceUnclear(model)) return [];
  return official === null || free ? ["none"] : ["free", "paid"];
}

/** Resolve the upstream name again at publication, even for a relay or a stale trial. Either side can have a price. */
function priceForTier(model: string, choice: SiteModel["tier"], shape: Parameters<typeof holdShapeOf>[0]) {
  if (!pricesKnown()) throw new CommandRefused(409, "prices_loading");
  if (priceUnclear(model)) throw new CommandRefused(400, "price_unclear");
  const official = priceOf(model);
  const price = { inputMicroPerToken: pointsOf(official?.input ?? 0), outputMicroPerToken: pointsOf(official?.output ?? 0) };
  if (costsNothing(price)) {
    if (choice !== "none") throw new CommandRefused(400, "price_unknown");
  } else if (choice === "none") throw new CommandRefused(400, "price_known");
  if (!pricesFit(holdShapeOf(shape), price)) throw new CommandRefused(400, "price_too_high");
  return { official, price };
}

/** Under the lock: the live version as the page saw it, its body, the connections and the list they make — or `site_changed`. */
async function liveAsSeen(t: Tx, ctx: CommandContext, expected: string | null) {
  await lockSite(t);
  const { live, connections } = await readSite(t);
  if ((live?.id ?? null) !== expected) throw new CommandRefused(409, "site_changed");
  const body = bodyOf(live);
  return { body, connections, list: buildSite(deploymentOf(ctx.config), live === null ? null : body, connections).models };
}

/**
 * Who receives people's words under a list, each by whom it is (key → how the page and the mail name it): every connection made on
 * 供应商 with a model offered to people (not the operator's own trial) — by itself, so that its FIRST offer to people is a new
 * recipient whatever its address (After review 4) —, every address of the deployment's models (a moved-in route is still the
 * deployment's: moving it in makes nobody new), and the models of the jobs.
 */
function recipientsOf(list: readonly SiteModel[], jobs: SiteBody["jobs"], connections: readonly SiteConnection[]) {
  const names = new Map<string, { name: string; mail: string }>();
  const makers = new Map<string, string>();
  const add = (m: SiteModel) => {
    const host = new URL(m.baseUrl).host;
    const connection = m.keySlot === undefined ? undefined : connections.find((c) => c.slot === m.keySlot);
    // (A moved-in route is still the deployment's recipient, by its host: moving it in makes nobody new.)
    const moved = !connection || connection.variable !== null;
    const key = moved ? `host:${host}` : `connection:${connection.id}`;
    const name = moved || connection.name === new URL(m.baseUrl).hostname ? host : `${connection.name}（${host}）`;
    // The mail names the company as the page does, as it always has: an owner must recognise who it is.
    names.set(key, { name, mail: name });
    for (const maker of modelRecipients(m.baseUrl, m.model).slice(1)) makers.set(maker.company, key);
  };
  return { names, makers, list, jobs, collect(used: Set<string>) {
    for (const m of list) {
      if (m.onlyFor || !(onShelf(m) || used.has(m.id) || jobs.memory === m.id || jobs.look === m.id)) continue;
      for (const route of processors(list, m)) add(route);
    }
  } };
}

/** Keep the page's receipt and give the dispatcher only fixed names and ids for the notice. */
async function newRecipients(t: Tx, ctx: CommandContext, before: ReturnType<typeof recipientsOf>, after: ReturnType<typeof recipientsOf>) {
  checkNewOffers(ctx.config, before, after);
  const used = await inUse(t);
  before.collect(used);
  after.collect(used);
  const added = [...after.names].filter(([k]) => !before.names.has(k)).map(([, name]) => name);
  // A relay already in use can introduce another maker without changing its own address.
  for (const [maker, key] of after.makers) if (before.names.has(key) && !before.makers.has(maker)) added.push({ name: maker, mail: maker });
  return { recipients: added.map(a => a.name).sort(), newCompanies: added.map(a => a.mail).sort() };
}

/** A connection's first public offer and its new key are one event, even when the notice cap is full. */
export async function mailNewCompanies(t: Tx, added: string[], policy: MailPolicy, action?: string) {
  const subject = `${PRODUCT_NAME} 运营后台：大家的话会多发给一家公司`;
  const body = [
    "你好，",
    `从现在起，大家和 Agent 的对话也会发给 ${added.join("、")}。`,
    `这是刚刚在 ${PRODUCT_NAME} 运营后台的「供应商」或「模型与功能」里做的改动。`,
    "如果这不是你们中的某一位做的，请立刻登录后台，在「模型与功能」的「历史版本」里恢复到之前的一版，并联系站点所有者。",
    ...(action ? [action] : []),
  ].join("\n");
  await mailOwners(t, action ? "operator_action" : "operator_notice", { subject, body }, policy);
}

/** The operator's own account (confirmed link), or null. */
async function linkedOrNull(t: Tx, ctx: CommandContext): Promise<string | null> {
  const { rows } = await t.query<{ id: string }>("select linked_principal_id as id from operators where id = $1 and link_confirmed_at is not null", [ctx.operatorId]);
  return rows[0]?.id ?? null;
}

/** The operator's own account (confirmed link), for 先只给我自己试; refused when there is none. */
async function linkedAccount(t: Tx, ctx: CommandContext): Promise<string> {
  const { rows } = await t.query<{ id: string | null }>("select linked_principal_id as id from operators where id = $1 and link_confirmed_at is not null", [ctx.operatorId]);
  const id = rows[0]?.id;
  if (!id) throw new CommandRefused(400, "no_linked_account");
  return id;
}

/** After the commit: the running list rebuilt, and what was written of keys made live. */
function publishAfter(ctx: CommandContext, rows: SiteSecretRow[] = [], cleared: string[] = []): void {
  ctx.afterCommit(async () => {
    const keys = ctx.services?.siteKeys;
    for (const row of rows) keys?.stored(row);
    for (const slot of cleared) keys?.cleared(slot);
    if (rows.length > 0 || cleared.length > 0) await keys?.settle();
    await ctx.services?.siteModels?.publish();
  });
}

/** The trial `id` of this operator and of `kind`, still kept; refused `trial_gone` (试过的结果过期了) otherwise. */
function trialFor(ctx: CommandContext, id: string, kinds: ReadonlyArray<Trial["kind"]>): Trial {
  const trial = trialOf(id, ctx.operatorId);
  if (trial === undefined || !kinds.includes(trial.kind)) throw new CommandRefused(400, "trial_gone");
  return trial;
}

/**
 * A model of a connection's id: `<its vendor>/<its name>` — the vendor's id (`zhipu_zai`, `minimax`; `other` for 其他地址), never an
 * address: people see the id (an Agent's model, the picker's search) — 60 characters at most, else the name's hash; with `~2`, `~3`…
 * when the list or an entry has it already (another connection of that vendor offers that model). Given once and stored with the
 * entry: never one in use, never made again, so no Agent's model changes route.
 */
function connectionModelId(vendor: string, model: string, taken: ReadonlySet<string>): string {
  const plain = `${vendor}/${model}`;
  const base = plain.length <= 60 ? plain : `${vendor}/${createHash("sha256").update(model).digest("hex").slice(0, 16)}`;
  for (let n = 1; n < 100; n++) {
    const id = n === 1 ? base : `${base}~${n}`;
    if (!taken.has(id)) return id;
  }
  throw new CommandRefused(409, "model_offered_already");
}

/** The entry of a tried model of a connection (see the head): everything copied now, nothing following the catalogue later. */
function connectionEntry(config: Pick<Config, "providerDefaultMaxOutputTokens" | "providerDefaultContextTokens">, trial: Trial, connectionId: string, id: string, choice: { model: string; tier: SiteModel["tier"] }): ModelEntry {
  const tried = trial.tried.get(choice.model);
  if (!trial.listing.includes(choice.model) || tried === undefined || !tried.answered) throw new CommandRefused(400, "model_not_tried");
  const hints = modelHints(choice.model);
  const abilities = providerAbilities({ name: choice.model }, trial.protocol);
  const contextTokens = windowOf(choice.model, hints.contextTokens ?? providerDefaultContext(config));
  const maxOutputTokens = config.providerDefaultMaxOutputTokens;
  if (contextTokens <= maxOutputTokens) throw new CommandRefused(400, "model_window_small");
  const { official, price } = priceForTier(choice.model, choice.tier, { contextTokens, maxOutputTokens, tools: tried.tools });
  return {
    id,
    label: hints.label ?? choice.model,
    tier: choice.tier,
    ...price,
    route: {
      connection: connectionId,
      model: choice.model,
      contextTokens,
      maxOutputTokens,
      // Seen only when a picture was described in the trial; tools as its tool call went; thinking as for people's own models.
      vision: tried.vision === true,
      pdf: abilities.pdf,
      reasoning: [...abilities.levels],
      thinkingSwitch: abilities.reasoning,
      tools: tried.tools,
      ...(official === null ? {} : { official }),
    },
  };
}

/** Whom an entry offers its model to, as its fields (absent: everybody). */
const audienceFields = (a: "all" | "me" | "no_new", me: string | null): Pick<ModelEntry, "audience" | "me"> => (a === "all" ? {} : a === "me" ? { audience: "me", me: me! } : { audience: "no_new" });

const withoutAudience = (e: ModelEntry): ModelEntry => {
  const { audience: _a, me: _m, ...rest } = e;
  return rest;
};

export const connectionSave: Command<{ trialId: string; expected: string | null; models: Array<{ model: string; tier: SiteModel["tier"]; audience: "all" | "me" }> }> = {
  name: "connection.save",
  permission: "site.secrets",
  danger: "site-key",
  input: z.strictObject({
    trialId: z.uuid(),
    expected: version,
    models: z.array(z.strictObject({ model: z.string().min(1).max(200), tier, audience: z.enum(["all", "me"]) })).min(1).max(20),
  }),
  reasons: REASON_CATEGORIES,
  target: () => null,
  audit: { models: "int" },
  async run(t, ctx, input) {
    const trial = trialFor(ctx, input.trialId, ["connect", "connection"]);
    const { body, connections, list } = await liveAsSeen(t, ctx, input.expected);
    const auditId = await ctx.auditId();
    let connection: SiteConnection | null = trial.connectionId === null ? null : (connections.find((c) => c.id === trial.connectionId) ?? null);
    if (trial.connectionId !== null && connection === null) throw new CommandRefused(400, "trial_gone");
    if (connection === null && connections.some((c) => c.protocol === trial.protocol && c.baseUrl === trial.baseUrl)) throw new CommandRefused(409, "connection_exists");
    const me = input.models.some((m) => m.audience === "me") ? await linkedAccount(t, ctx) : null;
    const id = connection?.id ?? randomUUID();
    const vendor = connection?.vendor ?? trial.vendor;
    const taken = new Set([...list.map((m) => m.id), ...body.models.map((e) => e.id)]);
    const entries: ModelEntry[] = [];
    for (const choice of input.models) {
      // The same model of the same connection twice: once is enough.
      if (body.models.some((e) => e.route?.connection === id && e.route.model === choice.model)) throw new CommandRefused(409, "model_offered_already");
      const entryId = connectionModelId(vendor, choice.model, taken);
      taken.add(entryId);
      entries.push({ ...connectionEntry(ctx.config, trial, id, entryId, choice), ...audienceFields(choice.audience, me) });
    }
    const next: SiteBody = { ...body, models: [...body.models, ...entries], jobs: pinnedJobs(body.jobs, ctx.config) };
    const connectionsAfter = [...connections];
    const rows: SiteSecretRow[] = [];
    if (connection === null) {
      connection = await insertConnection(t, { id, vendor: trial.vendor, name: trial.name, protocol: trial.protocol, baseUrl: trial.baseUrl, keyOrigins: trial.keyOrigins, slot: connectionSlot(id), variable: null, listing: trial.listing.slice(0, 500) }, auditId);
      connectionsAfter.push(connection);
      rows.push(await storeSiteKey(t, ctx.config.providerKeySecret, { slot: connection.slot, value: trial.key, auditId }));
    }
    const after = buildSite(deploymentOf(ctx.config), next, connectionsAfter).models;
    const { recipients, newCompanies } = await newRecipients(t, ctx, recipientsOf(list, pinnedJobs(body.jobs, ctx.config), connections), recipientsOf(after, next.jobs, connectionsAfter));
    const versionId = await writeVersion(t, next, auditId);
    ctx.afterCommit(() => endTrial(trial.id));
    publishAfter(ctx, rows);
    return {
      result: { connection: id, vendor, keyStored: rows.length > 0, models: entries.map((e) => e.id), version: versionId, recipients },
      newCompanies,
      targetIds: [`connection:${id}`],
      fields: { models: entries.length },
    };
  },
};

export const connectionKey: Command<{ connection: string; trialId: string; expected: number }> = {
  name: "connection.key",
  permission: "site.secrets",
  danger: "site-key",
  input: z.strictObject({ connection: z.uuid(), trialId: z.uuid(), expected: z.number().int().min(1) }),
  reasons: REASON_CATEGORIES,
  target: (input) => `connection:${input.connection}`,
  audit: { slots: "int" },
  async run(t, ctx, input) {
    const trial = trialFor(ctx, input.trialId, ["key"]);
    if (trial.connectionId !== input.connection) throw new CommandRefused(400, "trial_gone");
    await lockSite(t);
    const { live, connections } = await readSite(t);
    const connection = connections.find((c) => c.id === input.connection);
    if (connection === undefined) throw new CommandRefused(404, "connection_gone");
    // The key as the page saw it: another change made meanwhile (another tab, another operator) is not overwritten.
    if (connection.revision !== input.expected) throw new CommandRefused(409, "site_changed");
    // A key is used only once it answered: one of the connection's models on the list asked a sentence in the trial.
    const offered = buildSite(deploymentOf(ctx.config), live?.body ?? null, connections).models.filter((m) => m.baseUrl === connection.baseUrl && m.protocol === connection.protocol);
    if (offered.length > 0 && trial.tried.size === 0) throw new CommandRefused(400, "model_not_tried");
    const auditId = await ctx.auditId();
    // The connection's own slot, and — for a route moved in — each use of 外部服务 that still reads that same key (pictures, a judgement
    // channel: After review 5), so none of them keeps the dead one. Never another route's or connection's: each has its own copy, and
    // its own revision.
    const keys = ctx.services?.siteKeys;
    const old = keys?.siteKey(connection.slot) ?? null;
    const shared =
      connection.variable === null || keys === undefined || old === null
        ? []
        : keys.uses().filter((u) => !u.slot.startsWith("chat_models:") && keys.siteKey(u.slot) === old).map((u) => u.slot);
    const rows: SiteSecretRow[] = [];
    for (const slot of [connection.slot, ...shared]) rows.push(await storeSiteKey(t, ctx.config.providerKeySecret, { slot, value: trial.key, auditId }));
    // The new key is bound to the address it was entered for, and the page's revision moves on.
    await t.query("update site_connections set key_origins = $3, revision = revision + 1, updated_at = now(), audit_id = $2 where id = $1", [connection.id, auditId, trial.keyOrigins]);
    ctx.afterCommit(() => endTrial(trial.id));
    publishAfter(ctx, rows);
    return { result: { connection: connection.id, vendor: connection.vendor, last4: rows[0]!.last4, slots: rows.length, revision: connection.revision + 1 }, targetIds: [`connection:${connection.id}`], fields: { slots: rows.length } };
  },
};

/** A deployment route as the page names it (never its variable): a digest of its interface, address and variable. */
export const routeToken = (r: { protocol: string; baseUrl: string; variable: string }): string => createHash("sha256").update(JSON.stringify([r.protocol, r.baseUrl, r.variable])).digest("hex").slice(0, 16);

export const connectionMoveIn: Command<{ route: string; expected: string | null }> = {
  name: "connection.moveIn",
  permission: "site.secrets",
  danger: "site-key",
  input: z.strictObject({ route: z.string().regex(/^[0-9a-f]{16}$/), expected: version }),
  reasons: REASON_CATEGORIES,
  target: () => null,
  audit: { models: "int" },
  async run(t, ctx, input) {
    const { body } = await liveAsSeen(t, ctx, input.expected);
    const route = deploymentRoutes(ctx.config, body).find((r) => routeToken(r) === input.route);
    if (route === undefined) throw new CommandRefused(404, "route_gone");
    // Its key copied into the connection's own slot (`moveIn`): its variable may be removed, and the deployment's model too, and
    // everything still answers; a route that read the same variable keeps a copy of its own.
    const moved = await moveIn(t, ctx.config, ctx.services?.siteKeys, body, route, await ctx.auditId());
    publishAfter(ctx, moved.rows);
    return {
      result: { connection: moved.connection.id, vendor: moved.connection.vendor, keyStored: moved.rows.length > 0, models: route.models, version: moved.version },
      targetIds: [`connection:${moved.connection.id}`],
      fields: { models: route.models.length },
    };
  },
};

export const connectionRetire: Command<{ connection: string; expected: string | null }> = {
  name: "connection.retire",
  permission: "site.secrets",
  danger: "site-key",
  input: z.strictObject({ connection: z.uuid(), expected: version }),
  reasons: REASON_CATEGORIES,
  target: (input) => `connection:${input.connection}`,
  audit: {},
  async run(t, ctx, input) {
    const { body, connections } = await liveAsSeen(t, ctx, input.expected);
    const connection = connections.find((c) => c.id === input.connection);
    if (connection === undefined) throw new CommandRefused(404, "connection_gone");
    if (body.models.some((e) => e.route?.connection === connection.id)) throw new CommandRefused(409, "connection_in_use");
    await t.query("update site_connections set retired_at = now(), updated_at = now(), audit_id = $2 where id = $1", [connection.id, await ctx.auditId()]);
    // Its own key goes with it.
    const cleared = (await clearSiteKey(t, connection.slot)) ? [connection.slot] : [];
    publishAfter(ctx, [], cleared);
    return { result: { connection: connection.id, vendor: connection.vendor, keyRemoved: cleared.length > 0 }, targetIds: [`connection:${connection.id}`], fields: {} };
  },
};

/** The Agents on each site model now (`agents.site_model_id`), by id. */
export async function agentsOn(t: Pick<Tx, "query">): Promise<Map<string, number>> {
  const { rows } = await t.query<{ id: string; n: number }>("select site_model_id as id, count(*)::int as n from agents where model_source = 'site' and deleted_at is null and site_model_id is not null group by 1");
  return new Map(rows.map((r) => [r.id, r.n]));
}

/**
 * Whether anything of somebody other than `me` (the operator's own account) is on the site model `id`: an Agent of theirs, or their own
 * choice for memory. Such a model is never made the operator's alone (ruling 5: a model only the operator may choose is used for nothing
 * else).
 */
async function othersOn(t: Pick<Tx, "query">, id: string, me: string | null): Promise<boolean> {
  const { rows } = await t.query<{ n: number }>(
    `select (select count(*) from agents a join principals p on p.id = a.principal_id
              where a.model_source = 'site' and a.site_model_id = $1 and a.deleted_at is null and p.owner_id is distinct from $2)
          + (select count(*) from accounts where memory_model ->> 'source' = 'site' and memory_model ->> 'id' = $1 and principal_id is distinct from $2) as n`,
    [id, me],
  );
  return Number(rows[0]!.n) > 0;
}

/** The site models something of people's is on now: an Agent's model, or an owner's own choice for memory (`accounts.memory_model`). */
async function inUse(t: Pick<Tx, "query">): Promise<Set<string>> {
  const used = new Set((await agentsOn(t)).keys());
  const { rows } = await t.query<{ id: string }>("select distinct memory_model ->> 'id' as id from accounts where memory_model ->> 'source' = 'site' and memory_model ->> 'id' is not null");
  for (const r of rows) used.add(r.id);
  return used;
}

export const sitePublish: Command<{
  expected: string | null;
  models?: Array<{ id: string; audience?: "all" | "me" | "no_new"; tier?: SiteModel["tier"]; label?: string }>;
  takeovers?: Array<{ id: string; instead?: string | null; standIn?: string | null }>;
  jobs?: { memory?: string; look?: string };
  trialId?: string;
}> = {
  name: "site.publish",
  permission: "site.models",
  danger: "money",
  input: z
    .strictObject({
      expected: version,
      models: z.array(z.strictObject({ id: modelId, audience: audience.optional(), tier: tier.optional(), label: z.string().trim().min(1).max(100).optional() })).max(50).optional(),
      takeovers: z.array(z.strictObject({ id: modelId, instead: modelId.nullish(), standIn: modelId.nullish() })).optional(),
      jobs: z.strictObject({ memory: modelId.optional(), look: modelId.optional() }).optional(),
      trialId: z.uuid().optional(),
    })
    .refine((i) => (i.models?.length ?? 0) > 0 || (i.takeovers?.length ?? 0) > 0 || i.jobs?.memory !== undefined || i.jobs?.look !== undefined, "a change"),
  reasons: REASON_CATEGORIES,
  target: () => null,
  audit: { changed: "int" },
  async run(t, ctx, input) {
    const { body, connections, list } = await liveAsSeen(t, ctx, input.expected);
    const me = input.models?.some((m) => m.audience === "me") ? await linkedAccount(t, ctx) : null;
    const models = [...body.models];
    let changed = 0;
    for (const change of input.models ?? []) {
      const now = list.find((m) => m.id === change.id);
      if (now === undefined) throw new CommandRefused(404, "model_gone");
      const at = models.findIndex((e) => e.id === change.id);
      const before = at < 0 ? { id: change.id } : models[at]!;
      let entry: ModelEntry = { ...before };
      if (change.audience !== undefined) entry = { ...withoutAudience(entry), ...audienceFields(change.audience, me) };
      if (change.tier !== undefined) {
        if (!costsNothing(now) && !tiersFor(now.model, now).includes(change.tier)) throw new CommandRefused(400, "price_known");
        // A change between the two paying pots keeps the saved price and asks the catalogue nothing. Crossing zero replaces both units together.
        if (costsNothing(now) || change.tier === "none") {
          const { official, price } = priceForTier(now.model, change.tier, now);
          Object.assign(entry, price);
          if (entry.route) {
            entry.route = { ...entry.route };
            if (official === null) delete entry.route.official;
            else entry.route.official = official;
          }
        }
        entry.tier = change.tier;
      }
      if (change.label !== undefined) entry.label = change.label;
      if (JSON.stringify(entry) === JSON.stringify(before)) continue;
      changed += 1;
      if (at < 0) models.push(entry);
      else models[at] = entry;
    }
    const jobs = pinnedJobs(body.jobs, ctx.config);
    for (const job of ["memory", "look"] as const) {
      const id = input.jobs?.[job];
      if (id === undefined || id === jobs[job]) continue;
      const site = list.find((m) => m.id === id);
      // A job's model is one offered to everybody: one the operator alone may choose carries nobody else's words (ruling 4).
      if (site === undefined || site.onlyFor !== undefined || (job === "look" && !site.vision)) throw new CommandRefused(400, "job_model_refused");
      // A job changes model only once that model answered — and, for looks, described a picture — in a trial of it (试一次，然后换上).
      const trial = input.trialId === undefined ? undefined : trialOf(input.trialId, ctx.operatorId);
      const tried = trial?.kind === "siteModel" && trial.siteModel === id ? trial.tried.get(site.model) : undefined;
      if (tried === undefined || !tried.answered || (job === "look" && tried.vision !== true)) throw new CommandRefused(400, "model_not_tried");
      jobs[job] = id;
      changed += 1;
    }
    const links = new Map(Object.entries(body.takeovers ?? {}));
    for (const change of input.takeovers ?? []) {
      if (!list.some(m => m.id === change.id)) throw new CommandRefused(404, "model_gone");
      const pair = { ...links.get(change.id) };
      for (const kind of ["instead", "standIn"] as const) {
        const id = change[kind];
        if (id === undefined || (pair[kind] ?? null) === id) continue;
        if (id === null) delete pair[kind];
        else pair[kind] = id;
        changed++;
      }
      if (pair.instead || pair.standIn) links.set(change.id, pair);
      else links.delete(change.id);
    }
    if (changed === 0) throw new CommandRefused(400, "nothing_changed");
    // A model a job uses, or one somebody else is on, is not made the operator's alone (it would be used for more than the operator's own).
    for (const change of input.models ?? []) {
      if (change.audience !== "me" || list.find((m) => m.id === change.id)?.onlyFor !== undefined) continue;
      if ([...links.values()].some(link => link.instead === change.id || link.standIn === change.id)) throw new CommandRefused(409, "takeover_in_use");
      if (jobs.memory === change.id || jobs.look === change.id) throw new CommandRefused(400, "job_model_private");
      if (await othersOn(t, change.id, me)) throw new CommandRefused(409, "model_used_by_others");
    }
    const next: SiteBody = { models, jobs, ...(links.size ? { takeovers: Object.fromEntries(links) } : {}) };
    const after = buildSite(deploymentOf(ctx.config), next, connections).models;
    // Check the resulting list, so a simultaneous audience or price edit cannot smuggle in an invalid destination.
    for (const change of input.takeovers ?? []) {
      const choice = after.find(m => m.id === change.id)!;
      for (const kind of ["instead", "standIn"] as const) {
        const id = change[kind];
        if (!id) continue;
        // A and B may both change in this publication. A fresh choice cannot name an already replaced B.
        const prior = list.find(m => m.id === change.id)?.[kind];
        const replaced = list.find(m => m.id === id)?.instead && after.find(m => m.id === id)?.instead;
        if (choice[kind] !== id || !destination(after, choice, id) || (id !== prior && replaced)) {
          throw new CommandRefused(400, "takeover_invalid");
        }
      }
    }
    const { recipients, newCompanies } = await newRecipients(t, ctx, recipientsOf(list, pinnedJobs(body.jobs, ctx.config), connections), recipientsOf(after, jobs, connections));
    const versionId = await writeVersion(t, next, await ctx.auditId());
    if (input.trialId !== undefined) ctx.afterCommit(() => endTrial(input.trialId!));
    publishAfter(ctx);
    return { result: { version: versionId, changed, recipients }, newCompanies, targetIds: [], fields: { changed } };
  },
};

/** The jobs a deployment's list gives by itself: what the deployment's starting values pick among `list` (version 0, 部署时的设置). */
const deploymentJobs = (config: CommandContext["config"], list: SiteModel[]): SiteBody["jobs"] => pinnedJobs({}, { ...config, siteModels: list, siteJobs: undefined });

/**
 * 恢复到这一版 (ruling 6): an earlier version — or version 0, 部署时的设置 (no entry; the jobs the deployment's starting values pick) — is
 * written again as the newest, its models and its jobs together (ruling 7: nothing is stranded). A model something of people's is on
 * now (an Agent, an owner's memory choice) that the version lacks stays, offered to no new people (a choice is never emptied).
 */
export const siteRestore: Command<{ expected: string; version: string }> = {
  name: "site.restore",
  permission: "site.models",
  danger: "money",
  input: z.strictObject({ expected: z.string().regex(/^[0-9]{1,19}$/), version: z.string().regex(/^[0-9]{1,19}$/) }),
  reasons: REASON_CATEGORIES,
  target: () => null,
  audit: { kept: "int" },
  async run(t, ctx, input) {
    const { body, connections, list } = await liveAsSeen(t, ctx, input.expected);
    if (input.version === input.expected) throw new CommandRefused(400, "nothing_changed");
    let restored: SiteBody;
    if (input.version === "0") {
      restored = { models: [], jobs: deploymentJobs(ctx.config, [...deploymentOf(ctx.config)]) };
    } else {
      const { rows } = await t.query<{ body: unknown }>("select body from site_versions where id = $1::bigint", [input.version]);
      if (rows[0] === undefined) throw new CommandRefused(404, "version_gone");
      const parsed = parseBody(rows[0].body);
      const its = buildSite(deploymentOf(ctx.config), parsed, connections).models;
      // (A version written before jobs were pinned — 站点模型's, copied by 155 — gets the jobs its own list gives.)
      const picked = deploymentJobs(ctx.config, its);
      restored = { ...parsed, jobs: { memory: parsed.jobs.memory !== undefined ? parsed.jobs.memory : picked.memory, look: parsed.jobs.look !== undefined ? parsed.jobs.look : picked.look } };
    }
    const used = await inUse(t);
    const restoredIds = new Set(buildSite(deploymentOf(ctx.config), restored, connections).models.map((m) => m.id));
    const kept: ModelEntry[] = [];
    for (const m of list) {
      if (!used.has(m.id) || restoredIds.has(m.id)) continue;
      const entry = body.models.find((e) => e.id === m.id);
      if (entry !== undefined) kept.push({ ...withoutAudience(entry), audience: "no_new" });
    }
    // An entry the version offers to the operator alone while somebody else is on that model now: offered to no new people instead.
    const me = restored.models.some((e) => e.audience === "me") ? await linkedOrNull(t, ctx) : null;
    const models: ModelEntry[] = [];
    for (const e of restored.models) {
      const pointed = Object.values(restored.takeovers ?? {}).some(link => link.instead === e.id || link.standIn === e.id);
      models.push(e.audience === "me" && (pointed || e.me !== me || (await othersOn(t, e.id, me))) ? { ...withoutAudience(e), audience: "no_new" } : e);
    }
    const next: SiteBody = { ...restored, models: [...models, ...kept] };
    const after = buildSite(deploymentOf(ctx.config), next, connections).models;
    // Restoring an old offer must not reintroduce a zero price the operator could no longer choose.
    for (const m of after) {
      if (m.tier === "none" && !list.some((old) => old.id === m.id && old.model === m.model && old.tier === "none")) {
        priceForTier(m.model, m.tier, m);
      }
    }
    const { recipients, newCompanies } = await newRecipients(t, ctx, recipientsOf(list, pinnedJobs(body.jobs, ctx.config), connections), recipientsOf(after, next.jobs, connections));
    const versionId = await writeVersion(t, next, await ctx.auditId());
    publishAfter(ctx);
    return { result: { version: versionId, restored: input.version, kept: kept.map((e) => e.id), recipients }, newCompanies, targetIds: [], fields: { kept: kept.length } };
  },
};
