import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { SiteModel } from "../config.ts";
import { AppError } from "../errors.ts";
import { inSearchBudget } from "../messages/search.ts";
import { formatPoints, siteDay } from "../accounts/store.ts";
import { siteSpend, type SpendPart } from "../metering/site-spend.ts";
import { catalogSchedule } from "../providers/catalog-refresh.ts";
import { keyMaySend } from "../providers/interfaces.ts";
import { modelHints } from "../providers/hints.ts";
import { deploymentOf, publishSite, readConnections, type LiveVersion } from "../site-config.ts";
import { answering, destination, mayTakeOver } from "../site-takeovers.ts";
import { modelRecipients } from "../recipient-terms.ts";
import { siteModelSlot } from "../site-keys.ts";
import { bodyOf, deploymentRoutes } from "../site-store.ts";
import { lookWriterModel } from "../agents/look-writer.ts";
import { memoryModel } from "../memory/call.ts";
import { siteWindow } from "../models/resolve.ts";
import { connectionTrial, connectTrial, isRefusal, priceOf, pricesKnown, siteModelTrial, trialOf, trialView, tryModel, type TrialDeps } from "../site-trials.ts";
import { OTHER_VENDOR, siteVendors } from "../site-vendors.ts";
import { offerNotice } from "./site-offers.ts";
import { foundOpen } from "../words/job.ts";
import { agentsOn, pointsOf, routeToken, tiersFor } from "./commands/site.ts";
import type { OperatorAuth } from "./auth.ts";
import { can, type Permission } from "./permissions.ts";
import { requireOperator, type OperatorSession } from "./sessions.ts";

/**
 * The reads and trials of 供应商 and 模型与功能 (docs/design/2026-12-16-admin-models-and-services.md, slice 1), admin host only, the
 * owner's:
 * - `GET /api/admin/site` (`site.models`): everything both pages show — the models the site uses with where each comes from, whom it
 *   is offered to, what one ordinary reply costs and how many Agents use it; the jobs; the connections with their key's last four and
 *   their vendor's list; the deployment's routes not moved in yet (named by a token, never a variable); the vendor tiles; the live
 *   version (`expected` of a command) and whether there is one to take back.
 *   The committed state is read and the running list rebuilt from it first. Never a key, an address's key or a variable's name.
 * - `POST /api/admin/site/trials` (`site.secrets`): a trial (src/site-trials.ts) — a vendor and a key (`{vendor, key, address?}`), a
 *   connection as it is or with a new key (`{connection, key?}`: one of its models on the list asked a sentence with it), or a site
 *   model for a job (`{siteModel}`) — answered with what
 *   the page shows of it (`trialView`: never its key), or `{ok: false, error}` in the page's words.
 * - `POST /api/admin/site/trials/:id/models` (`site.secrets`): one model of a trial tried (one sentence with a tool; a picture when it
 *   is said to see).
 * Trials are no commands (§5 "Who": a trial runs outside the dispatcher's transaction) and write nothing; 20 a minute per operator.
 */

/** Measured 2026-12-17 on acceptance over 14 days: 545 site replies averaged about 7,800 tokens in and 63 out. */
const ORDINARY_REPLY = { input: 8000n, output: 100n } as const;
const replyMicro = (m: Pick<SiteModel, "inputMicroPerToken" | "outputMicroPerToken">): string =>
  (ORDINARY_REPLY.input * BigInt(m.inputMicroPerToken) + ORDINARY_REPLY.output * BigInt(m.outputMicroPerToken)).toString();

function officialReplyMicro(name: string): string | null {
  const price = priceOf(name);
  return price === null ? null : replyMicro({ inputMicroPerToken: pointsOf(price.input), outputMicroPerToken: pointsOf(price.output) });
}

/** A model a vendor listed, as the page offers it: its name, the catalogue's label, whether it sees, one ordinary reply's points (null: no official price). */
function listed(name: string): { name: string; label: string; vision: boolean; replyMicro: string | null; tiers: string[] } {
  const hints = modelHints(name);
  return {
    name,
    label: hints.label ?? name,
    vision: hints.vision,
    replyMicro: officialReplyMicro(name),
    tiers: tiersFor(name),
  };
}

/** How many versions the page lists (version 0 besides). */
const VERSIONS_SHOWN = 20;

/** A key typed: printable ASCII without spaces, 8 to 1000 characters (as people's and 外部服务's). */
const key = z.string().trim().regex(/^[\x21-\x7e]{8,1000}$/);

export function registerSiteRoutes(app: FastifyInstance, op: OperatorAuth, surface: { surface: "admin" }, opts: { allowInsecureLocal: boolean }): void {
  const { db, config } = app.deps;
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const per = (n: number) => Math.max(1, Math.round(n * config.rateLimitScale));
  const operators = new WeakMap<FastifyRequest, string>();
  const trialLimit = app.createRateLimit({ max: per(20), timeWindow: "1 minute", keyGenerator: (req: FastifyRequest) => `op-trial|${operators.get(req) ?? ""}` });
  const allowed = async (req: FastifyRequest, permission: Permission): Promise<OperatorSession> => {
    const s = await requireOperator(op, db, req);
    if (!can(s.role, permission)) throw new AppError(403, "forbidden");
    return s;
  };
  const deps = (): TrialDeps => ({ config, probe: app.deps.providerProbe, models: app.deps.models, keys: app.deps.siteKeys, allowInsecureLocal: opts.allowInsecureLocal });

  typed.get("/api/admin/site", { config: surface, schema: { params: z.object({}), querystring: z.strictObject({}) } }, async (req, reply) => {
    const s = await allowed(req, "site.models");
    const live: LiveVersion | null = await publishSite(db, config, app.log);
    await app.deps.siteKeys.reload();
    const now = new Date();
    const read = await inSearchBudget(db, config.searchStatementTimeoutMs, async (t) => ({
      connections: await readConnections(t),
      agents: await agentsOn(t),
      // The last versions (newest first), each with the command that wrote it: what 恢复到这一版 offers.
      versions: (
        await t.query<{ id: string; at: Date; command: string | null }>(
          "select v.id::text as id, v.created_at as at, a.command from site_versions v left join admin_audit a on a.id = v.audit_id order by v.id desc limit $1",
          [VERSIONS_SHOWN],
        )
      ).rows,
      linked: (await t.query("select 1 from operators where id = $1 and link_confirmed_at is not null", [s.operatorId])).rowCount === 1,
      // What the site spent a day (metering/site-spend.ts): today and the 6 site days before it that spent anything.
      spend: await siteSpend(t, config, now, 7),
      // Words written without their lock (words/job.ts): a column's name and a count.
      openWords: await foundOpen(t),
    }));
    const keys = app.deps.siteKeys;
    const body = bodyOf(live);
    const deployed = deploymentOf(config);
    const list = config.siteModels;
    const connectionAt = (m: SiteModel) => read.connections.find((c) => body.models.some((e) => e.id === m.id && e.route?.connection === c.id));
    const models = list.map((m) => {
      const entry = body.models.find((e) => e.id === m.id);
      const connection = connectionAt(m);
      const rest = config.siteRest?.resting(m);
      const called = answering(config, m.id);
      const instead = destination(list, m, m.instead);
      // A new route serving others must also be publishable. Keep existing selections visible.
      const candidates = list.filter(b => !b.instead && mayTakeOver(m, b) &&
        (m.onlyFor || m.standIn === b.id || m.instead === b.id || !offerNotice(b.baseUrl, b.model)?.blocked)).map(b => ({
        id: b.id,
        company: modelRecipients(b.baseUrl, b.model).map(v => v.company).join("、"),
        sameConnection: connection ? connection.id === connectionAt(b)?.id :
          m.baseUrl === b.baseUrl && m.protocol === b.protocol && siteModelSlot(m) === siteModelSlot(b),
      }));
      return {
        candidates,
        instead: m.instead ?? null,
        replacedBy: instead?.label ?? null,
        standIn: m.standIn ?? null,
        pointed: list.some(a => a.instead === m.id || a.standIn === m.id),
        affected: list.reduce((n, a) => n + (a === m || destination(list, a, a.instead) === m ? read.agents.get(a.id) ?? 0 : 0), 0),
        rest: rest ? { since: new Date(rest.since).toISOString(), until: new Date(rest.until).toISOString(), reason: rest.reason, answering: called !== m ? called?.label : null } : null,
        id: m.id,
        label: m.label,
        tier: m.tier,
        from: entry?.route !== undefined ? "connection" : entry !== undefined ? "changed" : "deployment",
        connection: connection?.id ?? null,
        vendor: connection?.name ?? new URL(m.baseUrl).hostname,
        offer: offerNotice(m.baseUrl, m.model),
        audience: m.offShelf === true ? "no_new" : m.onlyFor !== undefined ? "me" : "all",
        vision: m.vision,
        tools: m.tools,
        thinks: m.reasoning.some((l) => l !== "none") || m.thinkingSwitch === true,
        contextTokens: siteWindow(m),
        replyMicro: replyMicro(m),
        // Today's choice beside the saved price. Merely opening the page never changes what a reply costs.
        officialReplyMicro: officialReplyMicro(m.model),
        tiers: tiersFor(m.model, m),
        agents: read.agents.get(m.id) ?? 0,
        usable: keys.siteKey(siteModelSlot(m)) !== null,
        deployed: deployed.some((d) => d.id === m.id),
      };
    });
    const offeredAt = (baseUrl: string) => list.filter((m) => m.baseUrl === baseUrl).map((m) => m.model);
    const connections = read.connections.map((c) => {
      const state = keys.siteKeyState(c.slot);
      const offered = offeredAt(c.baseUrl);
      return {
        id: c.id,
        vendor: c.vendor,
        name: c.name,
        host: new URL(c.baseUrl).host,
        moved: c.variable !== null,
        revision: c.revision,
        // Its address is on no origin its key was entered for: the key is asked for again (its models give way meanwhile).
        keyNeeded: !keyMaySend(c.baseUrl, c.keyOrigins),
        keyLast4: state.last4,
        keySource: state.source,
        models: list.filter((m) => connectionAt(m)?.id === c.id).map((m) => m.id),
        // Its vendor's list as read when it was connected: each with what an ordinary reply would cost (null: no official price known).
        // (A route moved in was read nothing: the page reads its list with a trial, `{connection}`, and marks what `offered` names.)
        listing: c.listing.slice(0, 300).map((name) => ({ ...listed(name), offered: offered.includes(name) })),
        offered,
      };
    });
    const routes = deploymentRoutes(config, body).map((r) => {
      const state = keys.siteKeyState(`chat_models:${r.variable}`);
      return { token: routeToken(r), host: new URL(r.baseUrl).host, protocol: r.protocol, models: r.models, keyLast4: state.last4, keySource: state.source };
    });
    const job = (id: string | null | undefined, now: SiteModel | null) => ({ id: now?.id ?? null, pinned: id !== undefined });
    const schedule = catalogSchedule();
    // (Micro-dollars are written as micro-points are: exact, at most six decimals.)
    const days = read.spend.map((d) => ({ day: d.day, usd: formatPoints(d.microUsd), estimated: d.estimated }));
    const today = days.find((d) => d.day === siteDay(now, config.siteTimezone));
    const parts = read.spend.find((d) => d.day === today?.day)?.parts;
    const part = (p: SpendPart) => formatPoints(parts?.[p] ?? 0n);
    void reply.header("cache-control", "no-store");
    return {
      version: live?.id ?? null,
      // Version 0 is 部署时的设置: always there to go back to.
      versions: [...read.versions.map((v) => ({ id: v.id, at: v.at.toISOString(), command: v.command })), { id: "0", at: null, command: null }],
      // Whether the catalogue knows official prices yet, and when it is read again (a price not known now may be known then).
      prices: { known: pricesKnown(), nextAt: schedule.nextAt?.toISOString() ?? null },
      // Everything the site spent, in US dollars, newest first (each saying whether some of it is an estimate), today's by part, and the
      // day's amount operators are warned at (`SITE_MODELS_WARN_USD_PER_DAY`, null: none).
      spent: {
        today: today?.usd ?? "0",
        todayEstimated: today?.estimated ?? false,
        parts: { models: part("models"), searches: part("searches"), pictures: part("pictures"), judgements: part("judgements") },
        days,
        warnUsdPerDay: config.siteModelsWarnUsdPerDay,
      },
      openWords: read.openWords.map((w) => ({ ...w, lastAt: w.lastAt.toISOString() })),
      linked: read.linked,
      models,
      jobs: { memory: job(config.siteJobs?.memory, memoryModel(config)), look: job(config.siteJobs?.look, lookWriterModel(config)) },
      connections,
      routes,
      vendors: [...siteVendors().map((v) => ({ id: v.id, vendor: v.vendor, name: v.name, sub: v.sub, host: new URL(v.base).host })), { id: OTHER_VENDOR, vendor: OTHER_VENDOR, name: "其他地址", sub: "中转或自己的机器", host: null }],
    };
  });

  typed.post(
    "/api/admin/site/trials",
    {
      config: surface,
      schema: {
        params: z.object({}),
        querystring: z.strictObject({}),
        body: z.union([
          z.strictObject({ vendor: z.string().min(1).max(40), key, address: z.string().max(1000).optional() }),
          z.strictObject({ connection: z.uuid(), key: key.optional() }),
          z.strictObject({ siteModel: z.string().min(1).max(64) }),
        ]),
      },
    },
    async (req, reply) => {
      const s = await allowed(req, "site.secrets");
      operators.set(req, s.operatorId);
      const limited = await trialLimit(req);
      if ("isExceeded" in limited && limited.isExceeded) throw new AppError(429, "rate_limited");
      const b = req.body;
      let outcome;
      if ("vendor" in b) {
        if (b.vendor === OTHER_VENDOR ? b.address === undefined : !siteVendors().some((v) => v.id === b.vendor)) throw new AppError(400, "invalid_request");
        outcome = await connectTrial(deps(), s.operatorId, { vendor: b.vendor, key: b.key, ...(b.address === undefined ? {} : { address: b.address }) });
      } else if ("connection" in b) {
        const connection = (await readConnections(db)).find((c) => c.id === b.connection);
        if (connection === undefined) throw new AppError(404, "not_found");
        // A new key is used only once it answered: one of the connection's models on the list is asked a sentence with it.
        const ask = config.siteModels.find((m) => m.baseUrl === connection.baseUrl && m.protocol === connection.protocol)?.model;
        outcome = await connectionTrial(deps(), s.operatorId, connection, { ...(b.key === undefined ? {} : { key: b.key }), ...(b.key !== undefined && ask !== undefined ? { ask } : {}) });
      } else {
        const site = config.siteModels.find((m) => m.id === b.siteModel);
        if (site === undefined) throw new AppError(404, "not_found");
        outcome = await siteModelTrial(deps(), s.operatorId, site);
      }
      void reply.header("cache-control", "no-store");
      if (isRefusal(outcome)) return { ok: false as const, ...outcome };
      req.log.info({ metric: "site_trial", kind: outcome.kind, models: outcome.listing.length }, "a trial of the site's models was made");
      return { ok: true as const, trial: { ...trialView(outcome), models: outcome.listing.slice(0, 300).map((name) => ({ ...listed(name), offer: offerNotice(outcome.baseUrl, name) })) } };
    },
  );

  typed.post(
    "/api/admin/site/trials/:id/models",
    {
      config: surface,
      schema: { params: z.object({ id: z.uuid() }), querystring: z.strictObject({}), body: z.strictObject({ model: z.string().min(1).max(200), vision: z.boolean().optional() }) },
    },
    async (req, reply) => {
      const s = await allowed(req, "site.secrets");
      operators.set(req, s.operatorId);
      const limited = await trialLimit(req);
      if ("isExceeded" in limited && limited.isExceeded) throw new AppError(429, "rate_limited");
      const trial = trialOf(req.params.id, s.operatorId);
      if (trial === undefined) return { ok: false as const, error: "trial_gone" };
      if (!trial.listing.includes(req.body.model)) throw new AppError(400, "invalid_request");
      const site = trial.siteModel === null ? undefined : config.siteModels.find((m) => m.id === trial.siteModel);
      const tried = await tryModel(deps(), trial, req.body.model, { vision: req.body.vision ?? site?.vision });
      void reply.header("cache-control", "no-store");
      if (isRefusal(tried)) return { ok: false as const, ...tried };
      req.log.info({ metric: "site_trial_model", answered: tried.answered, tools: tried.tools, vision: tried.vision }, "a model was tried");
      return { ok: true as const, tried };
    },
  );
}
