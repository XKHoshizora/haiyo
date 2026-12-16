import type { FastifyBaseLogger } from "fastify";
import type { z } from "zod";
import type { DbAgentPort } from "../agents/port-impl.ts";
import type { MailPolicy } from "../auth/mailer.ts";
import type { SessionEvents } from "../auth/auth.ts";
import type { Config } from "../config.ts";
import type { Tx } from "../db.ts";
import type { Built } from "../errands/basis.ts";
import type { ErrandsDeps } from "../errands/seams.ts";
import type { SiteKeyTester } from "../site-key-test.ts";
import type { SiteKeys } from "../site-keys.ts";
import type { FieldValue, ReasonCategory } from "./audit.ts";
import type { Permission, Role } from "./permissions.ts";

/**
 * What a command may reach of the running app besides its transaction (the people's configuration, what is built, and the in-process
 * listeners its after-commit work tells): the route passes the app's own (src/admin/commands.ts `registerCommandRoutes`). Absent — a
 * test that drives `dispatch` alone —, a command decides as with the defaults and tells nobody in this process: the sockets' heartbeat
 * and the stale-run sweep find what it ended.
 */
export interface CommandServices {
  config: Config;
  built?: Built;
  /** The reply worker's port: running replies stopped, cancelled ones announced, what waited behind them taken (group-leave.ts `announceEnded`). */
  runs: Pick<DbAgentPort, "interruptRuns" | "announce" | "consumeIdle"> | null;
  /** Errands' one door after commit (`AfterCommit`): an ending's lines delivered, a halted errand ended now. */
  errands: Pick<ErrandsDeps, "afterCommit">;
  /** "A session ended": its socket tickets revoked and its sockets closed (sync/routes.ts). */
  sessions: SessionEvents;
  /** A message an operator removed (`message.hide`): every reader connected now is told (sync/hub.ts `pushRemoved`). Absent: nobody now. */
  removed?: (conversationId: string, seq: number) => void;
  /** A notice whose lines changed, sent again to its owner's open pages (sync/hub.ts `pushNoticeAgain`). Absent: nobody now. */
  noticeAgain?: (conversationId: string, ownerId: string, seq: number) => void;
  log: Pick<FastifyBaseLogger, "error">;
  /**
   * The site's keys for outside services (src/site-keys.ts): which uses (slots) may be given a key, where each one's comes from now,
   * and the hold a committed `secret.set` / `secret.clear` replaces so the next call has the change. And `secret.test`'s one cheap call
   * for one use (src/site-key-test.ts). Absent — `dispatch` driven alone —, the commands decide the slots from the configuration, tell no
   * hold, and `secret.test` answers `cannot_test`.
   */
  siteKeys?: SiteKeys;
  testSiteKey?: SiteKeyTester;
  /**
   * 模型与功能 and 供应商 (src/site-config.ts): after a committed change of the site's models or connections, the running app's list
   * rebuilt from what is committed (`publishSite`). Absent — `dispatch` driven alone —, nothing in this process is told.
   */
  siteModels?: { publish(): Promise<unknown> };
  /**
   * 每日额度 (src/site-numbers.ts): after a committed `siteNumber.set` / `siteNumber.clear`, the running app's numbers published from what
   * is committed (`publishSiteNumbers`). Absent — `dispatch` driven alone —, nothing in this process is told.
   */
  siteNumbers?: { publish(): Promise<unknown> };
}

/**
 * What a command of the back office is (docs/design/2026-12-07-admin-foundation.md §2c): declared once, in the registry
 * (src/admin/commands.ts `COMMANDS`), with its one permission, a strict zod schema of its input (unknown fields refused), its danger, the
 * reason categories it takes, its target, its audit field list, and `run(t, ctx, input)` on the dispatcher's transaction.
 */

/**
 * `money` (also what people pay: 站点模型's prices), `stops-someone` and `site-key` (a key the whole site calls an outside service with is
 * set or cleared: 外部服务) need a factor proof made for the operation id within 5 minutes (src/admin/sessions.ts `consumeProof`); so
 * does an ordinary command marked `proof`. The danger says what the command does (it colours the page's button); `needsProof` decides.
 */
export type Danger = "normal" | "money" | "stops-someone" | "site-key";

/** The kinds of value an audit field may hold (§2e): a whole number, an id/token, an amount in micro-points (a digit string), a UTC day, a flag. */
export type AuditFieldKind = "int" | "id" | "micro" | "day" | "bool";

export interface CommandContext {
  /** The actor, from the session (never from the request). */
  operatorId: string;
  role: Role;
  sessionId: string;
  operationId: string;
  reasonCategory: ReasonCategory;
  caseRef: string | null;
  /** The service's configuration (the wallet's allowance and day, the admin origin of a mailed link). */
  config: Config;
  /** Mail goes to `mail_outbox` on `t` (`sendMail`) under this policy. */
  mailPolicy: MailPolicy;
  /** The id of this command's audit row, taken now, before the row is written (a ledger entry names it: migration 116). */
  auditId(): Promise<string>;
  /** In-process work to do after the transaction commits (a notice, a socket): never mail, which goes to `mail_outbox` on `t`. */
  afterCommit(fn: () => void | Promise<void>): void;
  /**
   * Whether a factor proof made for exactly this operation was spent for it (a command that `proofWindow`s may run on the session's
   * last proof alone: then false). What makes somebody a new recipient of people's words asks for this one
   * (docs/design/2026-12-16-admin-models-and-services.md, After review 4).
   */
  boundProof: boolean;
  /** The running app's (see `CommandServices`); absent when `dispatch` is driven alone. */
  services?: CommandServices;
}

export interface CommandResult {
  /** The receipt's result: ids, counts, states. Never a code or a key. */
  result: Record<string, unknown>;
  /** The audit row's target ids (each an id token: `invite:3fa9c2e1`, `principal:<uuid>`). */
  targetIds: string[];
  /** The audit row's declared fields, exactly the command's `audit` names. */
  fields: Record<string, FieldValue>;
  /** Answered ONCE, beside the receipt, to the operator who made it (a new invite code): never stored, audited or logged. */
  once?: Record<string, string>;
}

export interface Command<I = any> {
  name: string;
  permission: Permission;
  danger: Danger;
  /**
   * An ordinary command (`danger: "normal"`) whose dialog asks for password + code all the same — a decision about a person or a report
   * that is not a stop (恢复账号, 恢复 Agent, 驳回举报) and the opening of a report's material (查看举报材料, which is more than metadata):
   * the dispatcher refuses it without a proof made for it, exactly as a dangerous one (`needsProof`). A page never asks for a proof the
   * service does not check.
   */
  proof?: true;
  /**
   * The pages of the site's models and vendors (src/admin/sessions.ts `PAGE_PROOF_SECONDS`): a command needing a proof may run on the
   * session's last factor proof within 15 minutes, when none was made for it. It refuses what needs one made for it itself
   * (`CommandContext.boundProof`).
   */
  proofWindow?: true;
  input: z.ZodType<I>;
  reasons: readonly ReasonCategory[];
  /** What the operation id is bound to besides the input (an id token), or null (something new). */
  target(input: I): string | null;
  /**
   * What of the input the stored fingerprints cover — the operation's (`admin_operations.input_hash`) and a factor proof's
   * (`operator_sessions.proof_hash`), both unkeyed SHA-256 — when not all of it: `secret.set` leaves its `value` out, so that no stored
   * hash can be used to check a guess of a key (docs/design/2026-12-09-admin-external-services.md, revision 2 §5). Given the input as
   * the request carries it (a proof is made before the schema reads it), it must only pick fields. Absent: the whole input.
   */
  digest?(input: Record<string, unknown>): Record<string, unknown>;
  audit: Readonly<Record<string, AuditFieldKind>>;
  run(t: Tx, ctx: CommandContext, input: I): Promise<CommandResult>;
}

export type Registry = Readonly<Record<string, Command>>;

/** Whether `command` is refused without a factor proof made for its operation (src/admin/sessions.ts `consumeProof`): every danger but `normal`, and an ordinary command that says so (`proof`). */
export const needsProof = (command: Pick<Command, "danger" | "proof">): boolean => command.danger !== "normal" || command.proof === true;

/**
 * A refusal decided by the dispatcher or a command: its HTTP status and code, and the values its sentence names (`left` of
 * `over_ceiling`, `n` of `over_unreserved`: point amounts as text). The transaction rolls back; the audit row holds the code only; the
 * answer carries the values and the sentence (src/admin/copy.ts `refusalMessage`).
 */
export class CommandRefused extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly values: Readonly<Record<string, string>> = {},
  ) {
    super(code);
    this.name = "CommandRefused";
  }
}
