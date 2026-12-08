import type { FastifyBaseLogger } from "fastify";
import type { z } from "zod";
import type { DbAgentPort } from "../agents/port-impl.ts";
import type { MailPolicy } from "../auth/mailer.ts";
import type { SessionEvents } from "../auth/auth.ts";
import type { Config } from "../config.ts";
import type { Tx } from "../db.ts";
import type { Built } from "../errands/basis.ts";
import type { ErrandsDeps } from "../errands/seams.ts";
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
  log: Pick<FastifyBaseLogger, "error">;
}

/**
 * What a command of the back office is (docs/design/2026-12-07-admin-foundation.md §2c): declared once, in the registry
 * (src/admin/commands.ts `COMMANDS`), with its one permission, a strict zod schema of its input (unknown fields refused), its danger, the
 * reason categories it takes, its target, its audit field list, and `run(t, ctx, input)` on the dispatcher's transaction.
 */

/** `money` and `stops-someone` need a factor proof made for the operation id within 5 minutes (src/admin/sessions.ts `consumeProof`). */
export type Danger = "normal" | "money" | "stops-someone";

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
  input: z.ZodType<I>;
  reasons: readonly ReasonCategory[];
  /** What the operation id is bound to besides the input (an id token), or null (something new). */
  target(input: I): string | null;
  audit: Readonly<Record<string, AuditFieldKind>>;
  run(t: Tx, ctx: CommandContext, input: I): Promise<CommandResult>;
}

export type Registry = Readonly<Record<string, Command>>;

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
