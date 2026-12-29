import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { MailPolicy } from "../auth/mailer.ts";
import type { Config } from "../config.ts";
import { siteDay } from "../accounts/store.ts";
import type { Db, Tx } from "../db.ts";
import { AppError } from "../errors.ts";
import { clientIp } from "../limits.ts";
import { AUDIT_ID, CASE_REF, REASON_CATEGORIES, logSecurity, takeAuditId, witness, writeAudit, type AuditLog, type AuditRow, type FieldValue } from "./audit.ts";
import type { OperatorAuth } from "./auth.ts";
import { accountGrant, accountReverse, accountTakeBack, operatorConfirmLink, operatorLinkAccount } from "./commands/accounts.ts";
import { inviteCreate, inviteRevoke } from "./commands/invites.ts";
import { operatorAdd, operatorDisable, operatorReset, operatorRestore } from "./commands/operators.ts";
import { disablePreview, personDisable, personRestore } from "./commands/people.ts";
import { agentDisable, agentEnable, materialGrant, messageHide, reportDismiss, reportHandle, reportMaterial, reportMaterialOf } from "./commands/reports.ts";
import { secretClear, secretSet, secretTest } from "./commands/secrets.ts";
import { connectionKey, connectionMoveIn, connectionRetire, connectionSave, mailNewCompanies, sitePublish, siteRestore } from "./commands/site.ts";
import { siteNumberClear, siteNumberSet } from "./commands/site-numbers.ts";
import { publishSite } from "../site-config.ts";
import { republishSiteNumbers } from "../site-numbers.ts";
import { LOOK_MIME, readLookFile } from "../agents/look-store.ts";
import { refusalMessage } from "./copy.ts";
import { ACTION_LINES, actionMail } from "./mail.ts";
import { OperatorRefused } from "./operators.ts";
import { mailOwners } from "./owners.ts";
import { bindOperation, inputHash, storeReceipt, type Receipt } from "./operations.ts";
import { can, type Role } from "./permissions.ts";
import { CommandRefused, type Command, type CommandContext, type CommandResult, type CommandServices, type Registry } from "./registry.ts";
import { announcePresence } from "../accounts/announce.ts";
import { announceTimers } from "../agents/timers/announce.ts";
import { discardRemovedFiles } from "../messages/removed.ts";
import { requireOperator, type OperatorSession } from "./sessions.ts";

export { CommandRefused, REASON_CATEGORIES };
export type { Registry };

/**
 * The back office's command dispatcher (docs/design/2026-12-07-admin-foundation.md §2c, §2e, §2g), task A3. Every operator action is one
 * named command of `COMMANDS`; the admin app and the authenticated CLI both send it to `POST /api/admin/commands/<name>` with
 * `{operationId, input, reasonCategory, caseRef?}`. The actor and their role come from the session (`requireOperator`),
 * never from the request. In order:
 *  1. the envelope (strict), the reason the command takes, the command's ONE permission (`can`), its strict input schema;
 *  2. ONE transaction: the session, its operator and the role read AGAIN (a session ended or a permission taken away since the request
 *     came in refuses here, before any receipt or effect); the operation id bound to operator + command + target + input hash (`bindOperation`) — a stored receipt is returned
 *     as it is (the permission was just rechecked), a mismatch refused. The effect, audit row, receipt and security-log row commit together.
 *  3. after the commit: the audit row's log line (the witness), then the command's after-commit work.
 * A refusal at any step is an audit row with its code only (no target, no reason, no field) in a small transaction of its own, a
 * security-log row, and its log line. An unknown command name, a missing session and the throttle are security-log rows only (the audit's
 * rows name a known command and an actor).
 */

export const COMMANDS: Registry = {
  [inviteCreate.name]: inviteCreate,
  [inviteRevoke.name]: inviteRevoke,
  [personDisable.name]: personDisable,
  [personRestore.name]: personRestore,
  [agentDisable.name]: agentDisable,
  [agentEnable.name]: agentEnable,
  [reportDismiss.name]: reportDismiss,
  [reportHandle.name]: reportHandle,
  [reportMaterial.name]: reportMaterial,
  [messageHide.name]: messageHide,
  [accountGrant.name]: accountGrant,
  [accountTakeBack.name]: accountTakeBack,
  [accountReverse.name]: accountReverse,
  [operatorAdd.name]: operatorAdd,
  [operatorDisable.name]: operatorDisable,
  [operatorReset.name]: operatorReset,
  [operatorRestore.name]: operatorRestore,
  [operatorLinkAccount.name]: operatorLinkAccount,
  [operatorConfirmLink.name]: operatorConfirmLink,
  [secretSet.name]: secretSet,
  [secretClear.name]: secretClear,
  [secretTest.name]: secretTest,
  [connectionSave.name]: connectionSave,
  [connectionKey.name]: connectionKey,
  [connectionMoveIn.name]: connectionMoveIn,
  [connectionRetire.name]: connectionRetire,
  [sitePublish.name]: sitePublish,
  [siteRestore.name]: siteRestore,
  [siteNumberSet.name]: siteNumberSet,
  [siteNumberClear.name]: siteNumberClear,
};

/** What every command request carries; nothing else (strict). */
const ENVELOPE = z.strictObject({
  operationId: z.uuid(),
  input: z.record(z.string(), z.unknown()),
  reasonCategory: z.enum(REASON_CATEGORIES),
  caseRef: z.string().regex(CASE_REF).optional(),
});

export interface DispatchEnv {
  op?: OperatorAuth;
  db: Db;
  log: AuditLog & { error(details: Record<string, unknown>, msg: string): void };
  mailPolicy: MailPolicy;
  config: Config;
  /** The running app's, handed to every command (registry.ts `CommandServices`); absent when `dispatch` is driven alone. */
  services?: CommandServices;
}

export interface DispatchMeta {
  ip: string | null;
  userAgent: string | undefined;
}

export type DispatchOutcome =
  | { status: 200; body: { receipt: Receipt; replayed: boolean; once?: Record<string, string> } }
  | { status: number; body: { error: string; message?: string } & Record<string, string> };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The values of the declared audit field kinds. */
const KIND_OK: Record<string, (v: FieldValue) => boolean> = {
  int: (v) => typeof v === "number" && Number.isSafeInteger(v),
  id: (v) => typeof v === "string" && AUDIT_ID.test(v),
  micro: (v) => typeof v === "string" && /^-?[0-9]{1,19}$/.test(v),
  day: (v) => typeof v === "string" && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(v),
  bool: (v) => typeof v === "boolean",
};

/** Throws unless a command reported exactly its declared audit fields, each of its kind, and its receipt holds nothing answered once. */
function checkResult(command: Command, out: CommandResult): void {
  const declared = Object.keys(command.audit).sort();
  const given = Object.keys(out.fields).sort();
  if (declared.join(",") !== given.join(",")) throw new Error(`${command.name} reported audit fields other than its declared ones`);
  for (const [k, kind] of Object.entries(command.audit)) {
    if (!KIND_OK[kind]!(out.fields[k]!)) throw new Error(`${command.name}'s audit field ${k} is not a ${kind}`);
  }
  const receipt = JSON.stringify(out.result);
  for (const v of Object.values(out.once ?? {})) if (receipt.includes(v)) throw new Error(`${command.name}'s receipt holds what is answered once`);
}

/** A failed outbox insert aborts a Postgres transaction until it rolls back to a savepoint. Keep the effect and its receipt. */
async function tellOwners(t: Tx, env: DispatchEnv, row: AuditRow, receipt: Receipt, companies: string[] = []) {
  const template = Object.hasOwn(ACTION_LINES, row.command) ? ACTION_LINES[row.command] : undefined;
  if (!template && !companies.length) return;
  await t.query("savepoint owner_notice");
  try {
    const policy = { ...env.mailPolicy, log: env.log, day: siteDay(row.at, env.config.siteTimezone) };
    let line = template?.(row, receipt.result);
    let action: ReturnType<typeof actionMail> | undefined;
    if (line) {
      // Resolve both mailboxes here. The audit and receipt only need the stable ids.
      const address = async (id: string) => {
        const { rows } = await t.query<{ email: string }>(
          `select u.email from operators o join operator_auth."user" u on u.id = o.login_id where o.id = $1`, [id],
        );
        return rows[0]!.email;
      };
      if (row.command.startsWith("operator.") && typeof receipt.result.operatorId === "string") {
        line += `\n管理员邮箱：${await address(receipt.result.operatorId)}`;
      }
      action = actionMail(line, await address(row.actor), receipt, env.config.siteTimezone);
    }
    if (companies.length) await mailNewCompanies(t, companies, policy, action?.details);
    else if (action) await mailOwners(t, "operator_action", action, policy);
  } catch {
    await t.query("rollback to savepoint owner_notice");
    env.log.warn({ metric: "owner_notice_failed", command: row.command }, "the command succeeded but its owner notice could not be queued");
  }
  await t.query("release savepoint owner_notice");
}

/**
 * Runs the command `name` of `registry` for the operator session `s` with the request `body` (see above). Never throws for a refusal:
 * it answers `{status, body: {error}}`. An unexpected failure is recorded as `failed` and thrown (the route answers 500).
 */
export async function dispatch(env: DispatchEnv, registry: Registry, s: OperatorSession, name: string, body: unknown, meta: DispatchMeta): Promise<DispatchOutcome> {
  const command = Object.hasOwn(registry, name) ? registry[name] : undefined;
  if (command === undefined) {
    await logSecurity(env.db, { event: "command", code: "unknown_command", operatorId: s.operatorId, auditId: null, ip: meta.ip, userAgent: meta.userAgent });
    return { status: 404, body: { error: "unknown_command" } };
  }
  const given = (body ?? {}) as Record<string, unknown>;
  // The operation id in ONE spelling, the database's (lower case), everywhere: bound, hashed into the audit row, witnessed, in the receipt.
  // (A uuid column stores `ABC…` as `abc…`; a hash made over the other spelling would never recompute.)
  let operationId: string | null = typeof given.operationId === "string" && UUID.test(given.operationId.toLowerCase()) ? given.operationId.toLowerCase() : null;

  // The role the rows record: the session's as admitted, then the one read again inside the command's transaction.
  let role: Role = s.role;
  // The refusal's row holds its code only; the answer also carries the values its sentence names and the sentence (src/admin/copy.ts).
  const refuse = async (status: number, code: string, values: Readonly<Record<string, string>> = {}): Promise<DispatchOutcome> => {
    const row = await env.db.tx(async (t) => {
      const r = await writeAudit(t, { operationId, actor: s.operatorId, role, command: command.name, outcome: code, targetIds: [], reasonCategory: null, caseRef: null, fields: {} });
      await logSecurity(t, { event: "command", code, operatorId: s.operatorId, auditId: r.id, ip: meta.ip, userAgent: meta.userAgent });
      return r;
    });
    witness(env.log, row);
    const message = refusalMessage(code, values, command.permission);
    return { status, body: { ...values, error: code, ...(message === undefined ? {} : { message }) } };
  };

  const envelope = ENVELOPE.safeParse(body);
  if (!envelope.success) return refuse(400, "invalid_request");
  operationId = envelope.data.operationId.toLowerCase();
  const { reasonCategory } = envelope.data;
  const caseRef = envelope.data.caseRef ?? null;
  if (!command.reasons.includes(reasonCategory)) return refuse(400, "invalid_request");
  if (!can(s.role, command.permission)) return refuse(403, "forbidden");
  const parsed = command.input.safeParse(envelope.data.input);
  if (!parsed.success) return refuse(400, "invalid_input");
  const input = parsed.data;
  const target = command.target(input);
  const opId = operationId;

  const after: Array<() => void | Promise<void>> = [];
  let done: { row: AuditRow; receipt: Receipt; replayed: boolean; once?: Record<string, string> };
  try {
    const op = command.permission === "operators.manage" ? env.op : undefined;
    if (command.permission === "operators.manage" && !op) throw new Error("operator management requires operator auth");
    const run = async (t: Tx) => {
      // Before holding either session: each of two owners could otherwise wait for the other's session to end.
      // Every other command takes the same lock shared, also before its session: a command of an operator who is being disabled or
      // reset at that moment waits for that to finish (and is then refused) instead of the two holding each other's rows.
      await t.query(`select pg_advisory_xact_lock${op ? "" : "_shared"}(hashtextextended('admin:operators', 0))`);
      // Authority, read again INSIDE the transaction of the effect: the session must still exist (its row is held against a concurrent
      // end — a recovery, a reset, a disabling, a sign-out — until this commits), its operator must not be disabled, and the role as it
      // is NOW must hold the permission. What `requireOperator` saw when the request came in decides nothing here.
      const live = (
        await t.query<{ role: Role; disabled: boolean }>(
          `select o.role, o.disabled_at is not null as disabled
             from operator_sessions s join operators o on o.id = s.operator_id
            where s.session_id = $1 and s.operator_id = $2 and not s.enrolment_only
              for key share of s`,
          [s.sessionId, s.operatorId],
        )
      ).rows[0];
      if (!live || live.disabled) throw new CommandRefused(401, "unauthenticated");
      role = live.role;
      if (!can(role, command.permission)) throw new CommandRefused(403, "forbidden");
      let auditId: string | null = null;
      const ctx: CommandContext = {
        operatorId: s.operatorId,
        role,
        sessionId: s.sessionId,
        operationId: opId,
        reasonCategory,
        caseRef,
        config: env.config,
        mailPolicy: env.mailPolicy,
        auditId: async () => (auditId ??= await takeAuditId(t)),
        afterCommit: (fn) => void after.push(fn),
        ...(op ? { op } : {}),
        ...(env.services ? { services: env.services } : {}),
      };
      // (The fingerprint covers what the command says it may — `digest`: never a key typed into `secret.set`.)
      const bound = await bindOperation(t, { operationId: opId, operatorId: s.operatorId, command: command.name, target, inputHash: inputHash(command.digest ? command.digest(input) : input, reasonCategory, caseRef) });
      if (bound.kind === "mismatch") throw new CommandRefused(409, "operation_mismatch");
      if (bound.kind === "replay") {
        const row = await writeAudit(t, { operationId: opId, actor: s.operatorId, role, command: command.name, outcome: "replayed", targetIds: [], reasonCategory: null, caseRef: null, fields: {} });
        await logSecurity(t, { event: "command", code: "replayed", operatorId: s.operatorId, auditId: row.id, ip: meta.ip, userAgent: meta.userAgent });
        return { row, receipt: bound.receipt, replayed: true };
      }
      const out = await command.run(t, ctx, input).catch(err => {
        if (!(err instanceof OperatorRefused)) throw err;
        const status = err.code === "no_such_operator" ? 404 : err.code === "setup_mail_not_queued" ? 429 : 409;
        throw new CommandRefused(status, err.code);
      });
      checkResult(command, out);
      const row = await writeAudit(t, { operationId: opId, actor: s.operatorId, role, command: command.name, outcome: "ok", targetIds: out.targetIds, reasonCategory, caseRef, fields: out.fields }, auditId === null ? {} : { id: auditId });
      const receipt: Receipt = { operationId: opId, command: command.name, at: row.at.toISOString(), auditId: row.id, result: out.result };
      await storeReceipt(t, opId, row.id, receipt);
      await logSecurity(t, { event: "command", code: "ok", operatorId: s.operatorId, auditId: row.id, ip: meta.ip, userAgent: meta.userAgent });
      await tellOwners(t, env, row, receipt, out.newCompanies);
      return { row, receipt, replayed: false, ...(out.once === undefined ? {} : { once: out.once }) };
    };
    done = op ? await op.inTransaction(run) : await env.db.tx(run);
  } catch (err) {
    if (err instanceof CommandRefused) return refuse(err.status, err.code, err.values);
    await refuse(500, "failed").catch(() => {});
    throw err;
  }
  witness(env.log, done.row);
  for (const fn of after) {
    try {
      await fn();
    } catch (err) {
      env.log.error({ metric: "admin_after_commit_failed", command: command.name, code: (err as { code?: string } | null)?.code ?? null }, "a command's after-commit work failed; its effect is committed");
    }
  }
  return { status: 200, body: { receipt: done.receipt, replayed: done.replayed, ...(done.once === undefined ? {} : { once: done.once }) } };
}

/**
 * `POST /api/admin/commands/:name` (the dispatcher, throttled to 10 a minute per operator account, scaled by RATE_LIMIT_SCALE like every
 * limit). Admin host only (`surface`). (The reconciliation on demand is a read: src/admin/reads/routes.ts.)
 */
export function registerCommandRoutes(app: FastifyInstance, op: OperatorAuth, surface: { surface: "admin" }): void {
  const db = app.deps.db;
  const { config, errands, sessions } = app.deps;
  const removed = (conversationId: string, seq: number, keys: string[], files?: string[]) => {
    if (app.hasDecorator("realtime")) void app.realtime.pushRemoved(conversationId, seq, { files });
    return discardRemovedFiles(app.deps, keys, app.log);
  };
  const timersChanged = (conversationId: string) => {
    if (app.hasDecorator("realtime")) announceTimers(app.deps.db, app.realtime, app.log, conversationId);
  };
  const noticeAgain = (conversationId: string, ownerId: string, seq: number) => {
    if (app.hasDecorator("realtime")) void app.realtime.pushNoticeAgain(conversationId, ownerId, seq);
  };
  const presence = (personId: string) => announcePresence(app.deps, app.log, personId);
  // (The reply worker's port is decorated before the back office's routes are registered, app.ts.)
  // (外部服务: the app's key lookup, and `secret.test`'s one cheap call per use of a name.)
  const { siteKeys, testSiteKey } = app.deps;
  // (模型与功能 and 供应商: the app's list rebuilt from what is committed, src/site-config.ts.)
  const siteModels = { publish: () => publishSite(db, config, app.log) };
  // (每日额度: the app's numbers published from what is committed, tried again until that succeeds, src/site-numbers.ts.)
  const siteNumbers = { publish: () => republishSiteNumbers(db, config, app.log) };
  const services: CommandServices = {
    config, runs: app.agentPort ?? null, errands, sessions, removed, noticeAgain, presence, timersChanged, log: app.log, siteKeys, testSiteKey, siteModels, siteNumbers,
  };
  const env: DispatchEnv = { db, op, log: app.log, mailPolicy: op.mailPolicy, config, services };
  const per = (n: number) => Math.max(1, Math.round(n * app.deps.config.rateLimitScale));
  const operators = new WeakMap<FastifyRequest, string>();
  const perOperator = app.createRateLimit({ max: per(10), timeWindow: "1 minute", keyGenerator: (req: FastifyRequest) => `op-command|${operators.get(req) ?? ""}` });
  const metaOf = (req: FastifyRequest): DispatchMeta => ({ ip: clientIp(req), userAgent: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : undefined });

  /** The session, or a security-log row with the refusal's code and the refusal itself. */
  const sessionOf = async (req: FastifyRequest): Promise<OperatorSession> => {
    try {
      return await requireOperator(op, db, req);
    } catch (err) {
      if (err instanceof AppError) await logSecurity(db, { event: "command", code: err.code, operatorId: null, auditId: null, ...metaOf(req) });
      throw err;
    }
  };

  const typed = app.withTypeProvider<ZodTypeProvider>();
  typed.post(
    "/api/admin/commands/:name",
    { config: surface, schema: { params: z.object({ name: z.string().min(1).max(64) }), querystring: z.strictObject({}) } },
    async (req, reply) => {
      const s = await sessionOf(req);
      operators.set(req, s.operatorId);
      const limited = await perOperator(req);
      if ("isExceeded" in limited && limited.isExceeded) {
        await logSecurity(db, { event: "command", code: "rate_limited", operatorId: s.operatorId, auditId: null, ...metaOf(req) });
        throw new AppError(429, "rate_limited");
      }
      const out = await dispatch(env, COMMANDS, s, req.params.name, req.body, metaOf(req));
      return reply.code(out.status).send(out.body);
    },
  );

  // 停用账号's confirmation, read before it is confirmed (`people.disable`, the command's own permission): what it would end now and
  // whether the person is disabled already. Numbers only; no audit row (it changes nothing and names nothing of the person).
  typed.get(
    "/api/admin/people/:id/disable-preview",
    {
      config: surface,
      schema: {
        params: z.object({ id: z.uuid() }),
        querystring: z.strictObject({}),
        response: { 200: z.object({ personId: z.string(), disabled: z.boolean(), running: z.number(), queued: z.number(), errands: z.number() }) },
      },
    },
    async (req) => {
      const s = await requireOperator(op, db, req);
      if (!can(s.role, "people.disable")) throw new AppError(403, "forbidden");
      const preview = await disablePreview(db, req.params.id.toLowerCase(), config.searchStatementTimeoutMs);
      if (preview === null) throw new AppError(404, "not_found");
      return preview;
    },
  );

  // 查看举报材料 (src/admin/commands/reports.ts): a report's material, only to the operator whose `report.material` of that report committed
  // within 5 minutes (`?operation=<its id>`; the audit row is written before anything is handed out). Never cached, never logged.
  const material = { params: z.object({ id: z.uuid() }), querystring: z.strictObject({ operation: z.uuid() }) };
  const granted = async (req: FastifyRequest<{ Params: { id: string }; Querystring: { operation: string } }>) => {
    const s = await requireOperator(op, db, req);
    if (!can(s.role, "reports.material")) throw new AppError(403, "forbidden");
    const reportId = req.params.id.toLowerCase();
    if (!(await materialGrant(db, s.operatorId, req.query.operation.toLowerCase(), reportId))) throw new AppError(403, "material_not_granted");
    const m = await reportMaterialOf(db, reportId, config.siteTimezone);
    if (m === null) throw new AppError(404, "not_found");
    return m;
  };
  typed.get(
    "/api/admin/reports/:id/material",
    {
      config: surface,
      schema: {
        ...material,
        response: {
          200: z.object({
            kind: z.enum(["agent", "look", "person", "group", "message"]),
            note: z.string(),
            hasPicture: z.boolean(),
            // A message report the reporter attached the message to: that one message, its words, its files' names and what its card says.
            message: z
              .object({
                text: z.string(),
                files: z.array(z.object({ id: z.string(), name: z.string(), inline: z.boolean(), index: z.number().int() })),
                more: z.array(z.object({ label: z.string(), text: z.string() })).optional(),
              })
              .optional(),
          }),
        },
      },
    },
    async (req, reply) => {
      const m = await granted(req);
      void reply.header("cache-control", "no-store");
      return { kind: m.kind, note: m.note, hasPicture: m.pictureKey !== null, ...(m.message ? { message: m.message } : {}) };
    },
  );
  typed.get("/api/admin/reports/:id/picture", { config: surface, schema: material }, async (req, reply) => {
    const m = await granted(req);
    // The reported revision while it is still the Agent's picture: the site's own re-encoded WebP (agents/look-store.ts), nothing else.
    const bytes = m.pictureKey === null ? null : await readLookFile(app.deps.blobs, m.pictureKey);
    if (bytes === null) throw new AppError(404, "not_found");
    return reply.header("content-type", LOOK_MIME).header("cache-control", "no-store").header("x-content-type-options", "nosniff").send(bytes);
  });
}
