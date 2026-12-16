import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Tx } from "../../db.ts";
import { AppError } from "../../errors.ts";
import { inSearchBudget } from "../../messages/search.ts";
import { siteModelSpend } from "../../metering/site-spend.ts";
import { PUSH_SLOT } from "../../push/credential.ts";
import type { PushEnv } from "../../push/devices.ts";
import { positiveIntString } from "../../schemas.ts";
import { SITE_KEY_PURPOSES } from "../../site-keys.ts";
import { formatPoints, nextSiteMidnight, siteDay } from "../../accounts/store.ts";
import { siteOffersWebSearch } from "../../agents/tools/web/engine.ts";
import { deployedOf, entryOf, fieldsOf, holdShapeOf, publishSiteModels, withOverrides } from "../../site-models.ts";
import {
  deployedNumber,
  entryOf as numberEntryOf,
  entrySchema,
  isPending,
  isSiteNumberName,
  publishSiteNumbers,
  searchRoom,
  SITE_NUMBER_NAMES,
  SITE_NUMBER_RULES,
  storedOn,
  type SiteNumberName,
} from "../../site-numbers.ts";
import { createSlots, withSlot } from "../../slots.ts";
import { reconcile, witness, writeAudit, type FieldValue } from "../audit.ts";
import type { OperatorAuth } from "../auth.ts";
import { can, type Permission } from "../permissions.ts";
import { requireOperator, type OperatorSession } from "../sessions.ts";
import { lookupPeople, personAudit, personLedger, personReplies, personSummary, personUsage, replyDiagnostics, type LookupBy } from "./people.ts";
import { REPORT_QUEUES, reportPage } from "./reports.ts";

/**
 * The back office's reads (docs/design/2026-12-07-admin-foundation.md §2c "Reads", §2h; task B2), admin host only:
 * - every read checks its ONE permission (`people.read`; the person page's 操作记录 `audit.read`, §2d) on the session as it is now;
 * - it runs as a TypeScript function of declared columns in a read-only transaction under the search budget
 *   (`SEARCH_STATEMENT_TIMEOUT_MS`, 3 s) and holds one of the admin reads' slots: at most `ADMIN_READS_AT_ONCE` run at once, whoever asks —
 *   the pool has 10 connections and 8 stay for people; a third read at once is refused (429 `rate_limited`, the slots' own answer) rather
 *   than queued on the pool;
 * - two are audited (§2e), each row written BEFORE the answer leaves and its log line after: a lookup (`person.lookup`) with its result
 *   count only — never what was looked up —, and opening a person page (`person.view`) with that person's id. A refusal of either is a row
 *   with its code. The page's tabs (点数流水, 用量, 操作记录) are that page's and write none.
 */

/** §2h: "At most 2 admin reads run at once: the pool has 10 connections, one operator needs a list plus a tab, and 8 stay for people." */
export const ADMIN_READS_AT_ONCE = 2;

/** Apple's two push environments, in the order push's row lists them. */
const PUSH_ENVS = ["production", "sandbox"] as const satisfies readonly PushEnv[];

/** How many of 每日额度's last changes its page lists. */
const NUMBER_HISTORY = 20;

/** A tab's page: the message list's numbers (src/messages/routes.ts: 50 by default, at most 100). */
const PAGE = { limit: positiveIntString(100).optional(), before: positiveIntString().optional() };
const DEFAULT_LIMIT = 50;

export function registerReadRoutes(app: FastifyInstance, op: OperatorAuth, surface: { surface: "admin" }): void {
  const db = app.deps.db;
  const config = app.deps.config;
  const slots = createSlots(ADMIN_READS_AT_ONCE, ADMIN_READS_AT_ONCE);
  const read = <T>(s: OperatorSession, work: (t: Tx) => Promise<T>): Promise<T> =>
    withSlot(slots, s.operatorId, () => inSearchBudget(db, config.searchStatementTimeoutMs, work));

  /** One audit row of a read (its own small transaction, written before the answer) and its log line. */
  const record = async (s: OperatorSession, command: string, outcome: string, targetIds: string[], fields: Record<string, FieldValue>) => {
    const row = await db.tx((t) => writeAudit(t, { operationId: null, actor: s.operatorId, role: s.role, command, outcome, targetIds, reasonCategory: null, caseRef: null, fields }));
    witness(app.log, row);
  };
  /** The session, its permission checked; a refusal of an audited read (`command`) is a row with its code. */
  const allowed = async (req: FastifyRequest, permission: Permission, command?: string): Promise<OperatorSession> => {
    const s = await requireOperator(op, db, req);
    if (!can(s.role, permission)) {
      if (command !== undefined) await record(s, command, "forbidden", [], {});
      throw new AppError(403, "forbidden");
    }
    return s;
  };

  const typed = app.withTypeProvider<ZodTypeProvider>();
  const personParams = z.object({ id: z.uuid() });

  // 举报: the list alone. Even the owner opens the material separately, after report.material commits (commands.ts). Who is involved (the
  // Agent, its owner, the reporter: names and handles) only to an operator who also holds `people.read` (reads/reports.ts); not audited.
  typed.get(
    "/api/admin/reports",
    {
      config: surface,
      schema: { params: z.object({}), querystring: z.strictObject({ queue: z.enum(REPORT_QUEUES).optional(), after: z.uuid().optional(), limit: PAGE.limit }) },
    },
    async (req, reply) => {
      const s = await allowed(req, "reports.read");
      void reply.header("cache-control", "no-store");
      const names = can(s.role, "people.read");
      return read(s, (t) => reportPage(t, req.query.queue ?? "open", req.query.after ?? null, req.query.limit ?? DEFAULT_LIMIT, { names }));
    },
  );

  // 找人: an exact lookup by ONE of e-mail, handle or id (a person, never an Agent). Audited with its count alone.
  typed.get(
    "/api/admin/people",
    {
      config: surface,
      schema: {
        params: z.object({}),
        querystring: z
          .strictObject({ email: z.string().min(1).max(254).optional(), handle: z.string().min(1).max(64).optional(), id: z.uuid().optional() })
          .refine((q) => [q.email, q.handle, q.id].filter((v) => v !== undefined).length === 1),
      },
    },
    async (req) => {
      const s = await allowed(req, "people.read", "person.lookup");
      const q = req.query;
      const by: LookupBy = q.email !== undefined ? { email: q.email } : q.handle !== undefined ? { handle: q.handle } : { id: q.id! };
      const people = await read(s, (t) => lookupPeople(t, by));
      await record(s, "person.lookup", "ok", [], { count: people.length });
      return { people };
    },
  );

  // The person page's summary. Opening it is audited with the person's id.
  typed.get("/api/admin/people/:id", { config: surface, schema: { params: personParams, querystring: z.strictObject({}) } }, async (req) => {
    const s = await allowed(req, "people.read", "person.view");
    const id = req.params.id.toLowerCase();
    const summary = await read(s, (t) => personSummary(t, config, id, { operatorId: s.operatorId, role: s.role }));
    if (summary === null) throw new AppError(404, "not_found");
    await record(s, "person.view", "ok", [`principal:${id}`], {});
    return summary;
  });

  // 点数流水, newest first, by pages (`before` an entry id).
  typed.get("/api/admin/people/:id/ledger", { config: surface, schema: { params: personParams, querystring: z.strictObject(PAGE) } }, async (req) => {
    const s = await allowed(req, "people.read");
    const id = req.params.id.toLowerCase();
    return read(s, (t) => personLedger(t, id, { before: req.query.before === undefined ? null : String(req.query.before), limit: req.query.limit ?? DEFAULT_LIMIT }));
  });

  // 用量: the last 30 accounting days.
  typed.get("/api/admin/people/:id/usage", { config: surface, schema: { params: personParams, querystring: z.strictObject({}) } }, async (req) => {
    const s = await allowed(req, "people.read");
    return read(s, (t) => personUsage(t, config, req.params.id.toLowerCase()));
  });

  // The reply lines and the record opened from one of them are part of 用量, with the same permission and read budget.
  typed.get("/api/admin/people/:id/usage/runs", { config: surface, schema: { params: personParams, querystring: z.strictObject(PAGE) } }, async (req, reply) => {
    const s = await allowed(req, "people.read");
    void reply.header("cache-control", "no-store");
    const id = req.params.id.toLowerCase();
    return read(s, (t) => personReplies(t, config, id, { before: req.query.before === undefined ? null : String(req.query.before), limit: req.query.limit ?? DEFAULT_LIMIT }));
  });

  typed.get("/api/admin/runs/:id/diagnostics", { config: surface, schema: { params: z.object({ id: z.uuid() }), querystring: z.strictObject({}) } }, async (req, reply) => {
    const s = await allowed(req, "people.read");
    void reply.header("cache-control", "no-store");
    const record = await read(s, (t) => replyDiagnostics(t, config, req.params.id.toLowerCase()));
    if (!record) throw new AppError(404, "not_found");
    return record;
  });

  // 操作记录: `audit.read` alone opens it (§2d).
  typed.get("/api/admin/people/:id/audit", { config: surface, schema: { params: personParams, querystring: z.strictObject(PAGE) } }, async (req) => {
    const s = await allowed(req, "audit.read");
    const id = req.params.id.toLowerCase();
    return read(s, (t) => personAudit(t, id, { before: req.query.before === undefined ? null : String(req.query.before), limit: req.query.limit ?? DEFAULT_LIMIT }));
  });

  // 外部服务 (docs/design/2026-12-09-admin-external-services.md, revision 3): one row per USE the configuration makes of an outside key
  // — its slot, what it is for and which of that purpose's it is, where its key comes from now (the back office, the deployment
  // variable, nowhere, or a stored value that cannot be opened), the last four characters and the time of a stored one, and — while
  // its key is a deployment variable's — the other slots that now read that same variable (`sharedWith`: an explanation; a key stored
  // on this use ends it). NEVER a key, and no field for a variable's name (an id is opaque to the page). `site.secrets` (the owner's); the table is read again first, so the
  // page shows what is stored now; no audit row (settings, nothing of a person).
  // Push's row (revision 5 §5) also says what Apple last said of the pair in effect (`apple`), per environment the site has phones in
  // or Apple has answered on: a push delivered with it, the key refused, or nothing yet (`none`) — held in memory by the sender
  // (push/apns.ts `lastAnswers`), with when. Which environments have phones is the one thing read of `push_devices`.
  typed.get(
    "/api/admin/secrets",
    {
      config: surface,
      schema: {
        params: z.object({}),
        querystring: z.strictObject({}),
        response: {
          200: z.object({
            secrets: z.array(
              z.object({
                slot: z.string(),
                purpose: z.enum(SITE_KEY_PURPOSES),
                ordinal: z.number().int(),
                source: z.enum(["table", "variable", "none", "unreadable"]),
                last4: z.string().nullable(),
                updatedAt: z.string().nullable(),
                sharedWith: z.array(z.string()),
                apple: z.array(z.object({ env: z.enum(PUSH_ENVS), answer: z.enum(["delivered", "refused", "none"]), at: z.string().nullable() })).optional(),
              }),
            ),
          }),
        },
      },
    },
    async (req, reply) => {
      const s = await allowed(req, "site.secrets");
      const keys = app.deps.siteKeys;
      await withSlot(slots, s.operatorId, () => keys.reload());
      // Which environments have phones: the one thing awaited after the table is read again.
      const phones = keys.allowed(PUSH_SLOT) ? await pushPhones(s) : null;
      // From here nothing is awaited: what Apple last said (the sender compares the pair now in effect first, so a pair just changed shows
      // no answer of the one before) and each key's metadata are read together, so a change meanwhile shows on both or on neither.
      const apple = phones === null ? undefined : appleAnswers(phones);
      const secrets = keys.uses().map((u) => ({ slot: u.slot, purpose: u.purpose, ordinal: u.ordinal, ...keys.siteKeyState(u.slot), sharedWith: keys.sharedWith(u.slot), ...(u.slot === PUSH_SLOT && apple ? { apple } : {}) }));
      void reply.header("cache-control", "no-store");
      return { secrets };
    },
  );

  // 站点模型 (docs/design/2026-12-10-admin-site-models-and-prices.md, revision 2): one row per model of the deployment, in its order —
  // the values in effect (name, 免费/付费, the two prices in micro-points per token = points per million tokens, 上架/下架), the
  // deployment's own, and the back office's entry for it (null: none; what a change sends back as `expected`). Never a route (address,
  // upstream name, key). `site.models` (the owner's); the stored entries are read first and the app's list rebuilt from them, so the page
  // shows what is committed now; no audit row (settings, nothing of a person). With them, what the site spent on these models a day
  // (metering/site-spend.ts), in US dollars: today and the 6 site days before it that spent anything, newest first, each saying whether
  // it holds an estimate (a call whose usage its upstream did not report); and the day's amount operators are warned at.
  const fieldsView = z.object({
    label: z.string(),
    tier: z.enum(["free", "paid"]),
    inputMicroPerToken: z.number().int(),
    outputMicroPerToken: z.number().int(),
    shelf: z.enum(["on", "off"]),
  });
  typed.get(
    "/api/admin/site-models",
    {
      config: surface,
      schema: {
        params: z.object({}),
        querystring: z.strictObject({}),
        response: {
          200: z.object({
            models: z.array(
              fieldsView.extend({
                id: z.string(),
                deployed: fieldsView,
                entry: fieldsView.partial().nullable(),
                // What its largest hold is made of (`holdShapeOf`): the dialog checks a price as the command does (`pricesFit`).
                hold: z.object({ inputTokens: z.number().int(), outputTokens: z.number().int(), calls: z.number().int() }),
              }),
            ),
            spent: z.object({
              today: z.string(),
              todayEstimated: z.boolean(),
              days: z.array(z.object({ day: z.string(), usd: z.string(), estimated: z.boolean() })),
              warnUsdPerDay: z.number().nullable(),
            }),
          }),
        },
      },
    },
    async (req, reply) => {
      const s = await allowed(req, "site.models");
      const overrides = await withSlot(slots, s.operatorId, () => publishSiteModels(db, config, app.log));
      const now = new Date();
      // (Micro-dollars are written as micro-points are: exact, at most six decimals.)
      const days = (await read(s, (t) => siteModelSpend(t, config, now, 7))).map((d) => ({ day: d.day, usd: formatPoints(d.microUsd), estimated: d.estimated }));
      const today = days.find((d) => d.day === siteDay(now, config.siteTimezone));
      void reply.header("cache-control", "no-store");
      const deployed = deployedOf(config.siteModels);
      return {
        models: withOverrides(deployed, overrides).map((m, i) => ({
          id: m.id,
          ...fieldsOf(m),
          deployed: fieldsOf(deployed[i]!),
          entry: entryOf(overrides, m.id),
          hold: holdShapeOf(deployed[i]!),
        })),
        spent: { today: today?.usd ?? "0", todayEstimated: today?.estimated ?? false, days, warnUsdPerDay: config.siteModelsWarnUsdPerDay },
      };
    },
  );
  // 每日额度 (docs/design/2026-12-16-free-allowance.md §4; src/site-numbers.ts): one row per number, in the page's order — today's value
  // (`siteNumber`, what every reader in the service uses today), the deployment's, the stored entry (null: none; what a change sends back
  // as `expected`), a change waiting for the next reset (`next`: its value, its first day and when that begins), where today's comes from,
  // what may be typed (`min`, `max` in points; `whole` points for a daily amount) and whether the site uses the number now (`on`: the web
  // search offered, pictures drawn); a picture's price only while the deployment prices pictures (`available`). And the last changes, from
  // the commands' receipts: when, which, before → after, from which day and when that began (null: at once), by whom (the operator's name). `site.numbers` (the owner's); the
  // stored entries are read first and published, so the page shows what is committed now; no audit row (settings, nothing of a person).
  const point = z.string().regex(/^[0-9]+(\.[0-9]{1,6})?$/);
  typed.get(
    "/api/admin/site-numbers",
    {
      config: surface,
      schema: {
        params: z.object({}),
        querystring: z.strictObject({}),
        response: {
          200: z.object({
            today: z.string(),
            resetsAt: z.string(),
            // The accounting day's zone (`SITE_TIMEZONE`): whose midnight the reset is.
            timeZone: z.string(),
            // What each picture sent with a prompt adds to a picture's price (`IMAGES.edit.inputPointsMicro`), while pictures can be drawn from
            // pictures; null otherwise. The deployment's alone.
            pictureInputPoints: point.nullable(),
            // How many web searches one reply may make (site-numbers.ts `searchRoom`, within `TOOLS.web.perReply`): the price changes it not.
            searchesPerReply: z.number().int(),
            numbers: z.array(
              z.object({
                name: z.enum(SITE_NUMBER_NAMES),
                kind: z.enum(["daily", "price"]),
                available: z.boolean(),
                on: z.boolean(),
                value: point.nullable(),
                deployed: point.nullable(),
                source: z.enum(["deployment", "backOffice"]),
                entry: entrySchema.nullable(),
                next: z.object({ value: point, from: z.string(), at: z.string(), source: z.enum(["deployment", "backOffice"]) }).nullable(),
                min: point,
                max: point,
                whole: z.boolean(),
              }),
            ),
            history: z.array(
              z.object({
                at: z.string(),
                name: z.enum(SITE_NUMBER_NAMES),
                kind: z.enum(["set", "withdraw", "restore"]),
                before: point,
                after: point,
                from: z.string(),
                effectiveAt: z.string().nullable(),
                operator: z.string(),
              }),
            ),
          }),
        },
      },
    },
    async (req, reply) => {
      const s = await allowed(req, "site.numbers");
      const numbers = await withSlot(slots, s.operatorId, () => publishSiteNumbers(db, config, app.log));
      const history = await read(s, (t) => numberHistory(t));
      void reply.header("cache-control", "no-store");
      const now = new Date();
      const today = siteDay(now, config.siteTimezone);
      const resetsAt = nextSiteMidnight(now, config.siteTimezone).toISOString();
      const used = { searchPrice: siteOffersWebSearch(config, app.deps.webEngine), picturePrice: app.deps.pictures != null };
      const perInput = app.deps.pictures?.inputQuote ?? null;
      return {
        today,
        resetsAt,
        timeZone: config.siteTimezone,
        pictureInputPoints: perInput === null ? null : formatPoints(perInput.pointsMicro),
        searchesPerReply: Math.min(searchRoom(config), config.tools.web.perReply),
        numbers: SITE_NUMBER_NAMES.map((name) => {
          const rule = SITE_NUMBER_RULES[name];
          const deployed = deployedNumber(config, name);
          const entry = numberEntryOf(numbers, name);
          const value = deployed === null ? null : (storedOn(entry, today) ?? deployed);
          const waiting = isPending(entry, today) ? entry : null;
          return {
            name,
            kind: rule.kind,
            available: deployed !== null,
            on: name === "searchPrice" || name === "picturePrice" ? used[name] : true,
            value: value === null ? null : formatPoints(BigInt(value)),
            deployed: deployed === null ? null : formatPoints(deployed),
            source: storedOn(entry, today) === null ? ("deployment" as const) : ("backOffice" as const),
            entry,
            next:
              waiting === null || deployed === null
                ? null
                : { value: formatPoints(waiting.value === null ? deployed : BigInt(waiting.value)), from: waiting.from, at: resetsAt, source: waiting.value === null ? ("deployment" as const) : ("backOffice" as const) },
            min: String(rule.minPoints),
            max: String(rule.maxPoints),
            whole: rule.kind === "daily",
          };
        }),
        history,
      };
    },
  );
  /** The last changes of 每日额度, newest first, from the receipts of its two commands (a step that changed nothing is left out). */
  async function numberHistory(
    t: Tx,
  ): Promise<Array<{ at: string; name: SiteNumberName; kind: "set" | "withdraw" | "restore"; before: string; after: string; from: string; effectiveAt: string | null; operator: string }>> {
    const { rows } = await t.query<{ receipt: { at: string; result: Record<string, unknown> }; operator: string }>(
      `select o.receipt, op.name as operator from admin_operations o join operators op on op.id = o.operator_id
        where o.command in ('siteNumber.set', 'siteNumber.clear') and o.receipt is not null
        order by o.created_at desc, o.id desc limit $1`,
      [NUMBER_HISTORY],
    );
    return rows.flatMap(({ receipt, operator }) => {
      const r = receipt.result;
      if (!isSiteNumberName(r.name) || r.before === r.after) return [];
      // (`effectiveAt`: when a daily change took or takes effect, the next reset after it was made; null: at once.)
      const effectiveAt = typeof r.at === "string" ? r.at : null;
      return [{ at: receipt.at, name: r.name, kind: r.kind as "set" | "withdraw" | "restore", before: String(r.before), after: String(r.after), from: String(r.from), effectiveAt, operator }];
    });
  }
  /** The environments the site has phones in (push's row: see above). */
  function pushPhones(s: OperatorSession): Promise<PushEnv[]> {
    return read(s, async (t) =>
      (
        await t.query<{ env: PushEnv }>(
          "select e.env from unnest($1::text[]) as e (env) where exists (select 1 from push_devices d where d.env = e.env)",
          [[...PUSH_ENVS]],
        )
      ).rows.map((r) => r.env),
    );
  }
  /** Push's row's answers (see above), per environment with `phones` or an answer, in the order production, sandbox. Synchronous. */
  function appleAnswers(phones: readonly PushEnv[]): Array<{ env: PushEnv; answer: "delivered" | "refused" | "none"; at: string | null }> {
    const said = app.deps.apns?.lastAnswers?.() ?? { production: null, sandbox: null };
    return PUSH_ENVS.filter((env) => phones.includes(env) || said[env] !== null).map((env) => ({ env, answer: said[env]?.answer ?? "none", at: said[env]?.at ?? null }));
  }

  // The reconciliation on demand (`audit.read`), under the same bound.
  typed.get("/api/admin/reconciliation", { config: surface, schema: { params: z.object({}), querystring: z.strictObject({}) } }, async (req) => {
    const s = await allowed(req, "audit.read");
    return read(s, (t) => reconcile(t));
  });
}
