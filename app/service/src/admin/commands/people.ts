import { z } from "zod";
import { hubControl } from "../../agents/external/contracts.ts";
import { announceEnded } from "../../agents/group-leave.ts";
import { sendMail } from "../../auth/mailer.ts";
import type { Db, Queryable, Tx } from "../../db.ts";
import { operatorDisabledSql } from "../../principals/active.ts";
import { personWorkCounts, stopPersonWork } from "../../social/agent-contacts.ts";
import { accountDisabledMail, accountRestoredMail } from "../mail.ts";
import { CommandRefused, type Command, type CommandServices } from "../registry.ts";

/**
 * 停用账号 / 恢复账号 (docs/design/2026-12-07-admin-foundation.md §3 "What 停用账号 stops", task B3): `person.disable` and `person.restore`,
 * through the dispatcher (src/admin/commands.ts), each in ONE transaction with its receipt and audit row. A disable stops the person at four
 * boundaries — each one re-reads `principals.disabled_at`, which this writes:
 *  - Session: their sessions are deleted here and `requirePrincipal` refuses any made since (src/session.ts, 401 `account_disabled`); after
 *    commit each ended session is announced (sync/routes.ts: its socket tickets revoked, its sockets closed).
 *  - Visibility: to everyone else their Agents are not there (social/reach.ts `ownerDisabledSql`).
 *  - Admission: no call of theirs is admitted (metering/admit.ts `AccountDisabled`).
 *  - Worker: everything at work stops, every lane, and their live errands end with cause `operator` (social/agent-contacts.ts
 *    `stopPersonWork`); before each further round the worker reads the disable again (agents/port-impl.ts `extend`).
 * One neutral mail, through `mail_outbox` in the same transaction (no reason given); a restore writes one that the account can be used again. What the confirmation says BEFORE it is confirmed:
 * `disablePreview` (`GET /api/admin/people/:id/disable-preview`). A restore lifts the person's disable alone: nothing that was ended
 * resumes, and no Agent's own operator ban (`agents.disabled_at`) is lifted.
 */

const PERSON = z.strictObject({ personId: z.uuid() });
type PersonInput = z.infer<typeof PERSON>;

/** A disable is a decision about a person, never a top-up's reasons (§2g): a test, or anything else, with a case reference. */
const REASONS = ["test", "other"] as const;

/**
 * The person's row, locked `for no key update` of `principals` (the disable changes no key; B34 review B8): a reply settling under one of
 * their Agents' locks still takes its usage row's key-share lock on this row, so it finishes and the disable then takes that Agent — `for
 * update` would wait on each other for good. 404 `not_found` for no principal, 400 `not_a_person` for an Agent.
 */
async function lockPerson(t: Tx, personId: string): Promise<{ id: string; disabled: boolean; email: string | null }> {
  const { rows } = await t.query<{ id: string; kind: string; disabled: boolean; email: string | null }>(
    `select p.id, p.kind, ${operatorDisabledSql("p")} as disabled, u.email
       from principals p left join public."user" u on u.id = p.auth_user_id
      where p.id = $1 for no key update of p`,
    [personId],
  );
  const row = rows[0];
  if (!row) throw new CommandRefused(404, "not_found");
  if (row.kind !== "human") throw new CommandRefused(400, "not_a_person");
  return { id: row.id, disabled: row.disabled, email: row.email };
}

/**
 * The confirmation's numbers (§3: 「会立刻结束：{n} 个正在进行的回复、{m} 个排队的回复、{k} 个进行中的托办；恢复账号后它们不会自动继续。」) and whether
 * the person is disabled already, read in a read-only transaction under the reads' statement timeout; null for no person. What the
 * disable then ends is counted again under its own locks and said in its receipt.
 */
export async function disablePreview(
  db: Db,
  personId: string,
  timeoutMs: number,
): Promise<{ personId: string; disabled: boolean; running: number; queued: number; errands: number } | null> {
  return db.tx(async (t) => {
    await t.query("set transaction read only");
    await t.query(`set local statement_timeout = ${Math.max(1, Math.trunc(timeoutMs))}`);
    const person = await t.query<{ disabled: boolean }>(`select ${operatorDisabledSql("p")} as disabled from principals p where p.id = $1 and p.kind = 'human'`, [personId]);
    if (!person.rows[0]) return null;
    return { personId, disabled: person.rows[0].disabled, ...(await personWorkCounts(t, personId)) };
  });
}

/** The people's sessions of `personId`, deleted; their ids. */
async function endSessions(q: Queryable, personId: string): Promise<string[]> {
  const { rows } = await q.query<{ id: string }>(
    `delete from public."session" s using principals p where p.id = $1 and s."userId" = p.auth_user_id returning s.id`,
    [personId],
  );
  return rows.map((r) => r.id);
}

export const personDisable: Command<PersonInput> = {
  name: "person.disable",
  permission: "people.disable",
  danger: "stops-someone",
  input: PERSON,
  reasons: REASONS,
  target: (input) => `principal:${input.personId}`,
  audit: { alreadyDisabled: "bool", running: "int", queued: "int", errands: "int", sessions: "int" },
  async run(t, ctx, input) {
    const person = await lockPerson(t, input.personId);
    if (!person.disabled) await t.query("update principals set disabled_at = now() where id = $1", [person.id]);
    // Disabled already: everything is stopped again (nothing should be at work), its sessions ended again, and no second mail.
    const stopped = await stopPersonWork(t, person.id, ctx.services?.config);
    const sessions = await endSessions(t, person.id);
    if (!person.disabled && person.email !== null) {
      const mail = accountDisabledMail();
      await sendMail(t, "account_disabled", person.email, mail.subject, mail.body, ctx.mailPolicy);
    }
    const services = ctx.services;
    if (services) ctx.afterCommit(() => afterPersonStopped(services, person.id, sessions, stopped));
    const { running, queued, errands } = stopped.counts;
    return {
      result: { personId: person.id, alreadyDisabled: person.disabled, ended: { running, queued, errands }, sessions: sessions.length },
      targetIds: [`principal:${person.id}`],
      fields: { alreadyDisabled: person.disabled, running, queued, errands, sessions: sessions.length },
    };
  },
};

/**
 * After the disable — or a person's own request to delete their account (accounts/deletion.ts) — committed, in this order: each ended
 * session announced (its sockets closed now, not at the heartbeat's next look), then
 * the runs (their calls abandoned, the cancelled ones announced, what waited behind them taken), then each errand through its one door
 * (its lines delivered; a halted one ended now — the sweep does whatever this misses), then those who have a chat with the person or with one
 * of their Agents (accounts/announce.ts).
 */
export async function afterPersonStopped(
  s: Pick<CommandServices, "sessions" | "runs" | "errands" | "presence" | "log">,
  personId: string,
  sessions: readonly string[],
  stopped: Awaited<ReturnType<typeof stopPersonWork>>,
): Promise<void> {
  for (const id of sessions) s.sessions.emit(personId, id, s.log);
  if (s.runs !== null) await announceEnded(s.runs, stopped);
  // Their external Agents' work, which no in-site worker holds (B34 review B1): each running reply told to stop and ended, their connector
  // sockets here closed (agents/external/hub.ts `disableOwner`). Without a hub (external off) nothing of theirs is connected.
  try {
    await hubControl()?.disableOwner?.(personId);
  } catch (err) {
    s.log.error({ err, code: "disable_external" }, "停用账号: the person's external work could not be ended now (its leases run out)");
  }
  for (const id of stopped.errands) s.errands.afterCommit(id);
  await s.presence?.(personId);
}

export const personRestore: Command<PersonInput> = {
  name: "person.restore",
  permission: "people.disable",
  danger: "normal",
  input: PERSON,
  reasons: REASONS,
  target: (input) => `principal:${input.personId}`,
  audit: { wasDisabled: "bool" },
  async run(t, ctx, input) {
    const person = await lockPerson(t, input.personId);
    // The person's disable only: no Agent's own (`agents.disabled_at`), nothing that was ended.
    if (person.disabled) {
      ctx.afterCommit(() => ctx.services?.presence?.(person.id));
      await t.query("update principals set disabled_at = null where id = $1", [person.id]);
      // A session made while they were disabled (a sign-in whose check ran just before the disable committed; auth.ts refuses every later
      // one) is no way back in: the person signs in again (B34 review B9). None of theirs is legitimate now — the disable ended them all.
      await endSessions(t, person.id);
      if (person.email !== null) {
        const mail = accountRestoredMail();
        await sendMail(t, "account_restored", person.email, mail.subject, mail.body, ctx.mailPolicy);
      }
    }
    return {
      result: { personId: person.id, wasDisabled: person.disabled },
      targetIds: [`principal:${person.id}`],
      fields: { wasDisabled: person.disabled },
    };
  },
};
