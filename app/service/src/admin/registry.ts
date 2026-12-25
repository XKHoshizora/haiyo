import type { FastifyBaseLogger } from "fastify";
import type { z } from "zod";
import type { DbAgentPort } from "../agents/port-impl.ts";
import type { MailPolicy } from "../auth/mailer.ts";
import type { SessionEvents } from "../auth/auth.ts";
import type { Config } from "../config.ts";
import type { Tx } from "../db.ts";
import type { ErrandsDeps } from "../errands/seams.ts";
import type { SiteKeyTester } from "../site-key-test.ts";
import type { SiteKeys } from "../site-keys.ts";
import type { FieldValue, ReasonCategory } from "./audit.ts";
import type { OperatorAuth } from "./auth.ts";
import type { Permission, Role } from "./permissions.ts";

/**
 * What a command may reach of the running app besides its transaction (the people's configuration, and the in-process
 * listeners its after-commit work tells): the route passes the app's own (src/admin/commands.ts `registerCommandRoutes`). Absent — a
 * test that drives `dispatch` alone —, a command decides as with the defaults and tells nobody in this process: the sockets' heartbeat
 * and the stale-run sweep find what it ended.
 */
export interface CommandServices {
  config: Config;
  /** The reply worker's port: running replies stopped, cancelled ones announced, what waited behind them taken (group-leave.ts `announceEnded`). */
  runs: Pick<DbAgentPort, "interruptRuns" | "announce" | "consumeIdle"> | null;
  /** Errands' one door after commit (`AfterCommit`): an ending's lines delivered, a halted errand ended now. */
  errands: Pick<ErrandsDeps, "afterCommit">;
  /** "A session ended": its socket tickets revoked and its sockets closed (sync/routes.ts). */
  sessions: SessionEvents;
  /**
   * A message an operator removed (`message.hide`), or with `files` (ids) those files of it alone: every reader connected now is told
   * (sync/hub.ts `pushRemoved`), and the stored bytes `keys` go. Absent: nobody now.
   */
  removed?: (conversationId: string, seq: number, keys: string[], files?: string[]) => Promise<void> | void;
  /** A notice whose lines changed, sent again to its owner's open pages (sync/hub.ts `pushNoticeAgain`). Absent: nobody now. */
  noticeAgain?: (conversationId: string, ownerId: string, seq: number) => void;
  /** A person is gone or there again (accounts/announce.ts): whoever has a chat with them is told it changed. Absent: nobody now. */
  presence?: (personId: string) => Promise<void>;
  /** A conversation's timers changed (agents/timers/announce.ts): whoever sees them reads them again. Absent: nobody now. */
  timersChanged?: (conversationId: string) => void;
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

/** The kind of consequence a command has, including prices (`money`) and shared service keys (`site-key`). */
export type Danger = "normal" | "money" | "stops-someone" | "site-key";

/** The kinds of value an audit field may hold (§2e): a whole number, an id/token, an amount in micro-points (a digit string), a UTC day, a flag. */
export type AuditFieldKind = "int" | "id" | "micro" | "day" | "bool";

export interface CommandContext {
  /** Only for operator management, inside this instance's transaction. */
  op?: OperatorAuth;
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
  /** New recipients of people's words, with custom addresses identified only by id in mail. */
  newCompanies?: string[];
  /** Answered ONCE, beside the receipt, to the operator who made it (a new invite code): never stored, audited or logged. */
  once?: Record<string, string>;
}

export interface Command<I = any> {
  name: string;
  permission: Permission;
  danger: Danger;
  input: z.ZodType<I>;
  reasons: readonly ReasonCategory[];
  /** What the operation id is bound to besides the input (an id token), or null (something new). */
  target(input: I): string | null;
  /**
   * What of the validated input the operation's fingerprint covers. By default it covers the whole input.
   * For example, secret.set leaves out the value so a stored hash cannot be used to check a guess of the key.
   */
  digest?(input: Record<string, unknown>): Record<string, unknown>;
  audit: Readonly<Record<string, AuditFieldKind>>;
  run(t: Tx, ctx: CommandContext, input: I): Promise<CommandResult>;
}

export type Registry = Readonly<Record<string, Command>>;

/**
 * A refusal decided by the dispatcher or a command: its HTTP status and code, and the values its sentence names (`left` of
 * `over_ceiling`, `n` and `held` of `over_unreserved`: point amounts as text; `role` of `no_ceiling`). The transaction rolls back; the audit row holds the code only; the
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
