import { PG_MIGRATE_LOCK_ID, runner } from "node-pg-migrate";
import { fileURLToPath } from "node:url";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations", import.meta.url));

/**
 * Applies every pending migration, ALL IN ONE TRANSACTION (`singleTransaction`): the migrations one deploy brings commit together or
 * not at all. So a deploy whose later migration fails leaves the database exactly as the code that is still serving knows it (074
 * without 075 cannot exist: README, Deployment). No migration here does what a transaction cannot hold (no `create index
 * concurrently`, no enum value added and used, no `vacuum`); one that ever must has to be deployed alone. A fresh database (a test
 * database, a new site) applies the whole chain in one transaction.
 */
export async function runMigrations(databaseUrl: string, opts: { quiet?: boolean } = {}): Promise<void> {
  const quiet = opts.quiet ?? false;
  await runner({
    databaseUrl,
    dir: MIGRATIONS_DIR,
    direction: "up",
    migrationsTable: "pgmigrations",
    count: Infinity,
    singleTransaction: true,
    log: quiet ? () => {} : (msg: string) => console.log(msg),
  });
}

/**
 * What a migration's Down removes, in words an operator can weigh before running it (`migrate:down` prints it). Declared for the
 * migrations a deploy may have to take back (ring 1a's three, 074 to 076, deploy together, and 073 under them; 077 and 078, the
 * limits redesign's; 079 and 080, the errands'; 083, 084 and 085, the external Agents' asks, 留言 and billing); for any other the operator is told to read the
 * file's Down.
 */
export const DOWN_REMOVES: Readonly<Record<string, string>> = {
  "073_others_columns_and_social_skeleton":
    "073's Down drops the tables social_pairs and agent_contacts (every Agent contact and request) and the columns accounts.others_answers, others_points_micro, others_notice_seen_at (every owner's own daily numbers, and who has seen the notice), agents.others_answers, agent_runs.admitted_at, shown_notes, withheld_notes. Only when 074 and 075 are already undone.",
  "074_others_step_l":
    "074's Down writes 20 points on EVERY Agent that has no others' number of its own (also one whose owner chose no limit before), puts a proactive budget at exactly 70 back to 20 (also one an owner set to 70), and restores both column defaults (20). No row is deleted. It is the state the code from before 074 needs.",
  "075_agent_social_access":
    "075's Down DELETES, for good: every 停止往来 (the stop rows of access_bars) and the bars made from blocks, every report of an Agent (agent_reports), every Agent's contact policy and picks (agents.contact_policy, contact_picked, agent_contact_picks), every operator's disable (agents.disabled_at), every answer to a persona card (social_card_answers), whose bar ended an access (agent_contacts.barred_by) and which personas were read (agents.persona_checked_version). People who were stopped can reach those Agents again, and a later Up brings back only the bars that come from blocks.",
  "076_others_reasoning":
    "076's Down drops agents.others_reasoning and agents.proactive_reasoning: every Agent's thinking level for replies to other people and for proactive replies, the ones 076 copied from each Agent's own level and every one an owner chose since (and the index that keeps one open report per reporter and Agent), and agent_runs.owner_call_seqs (which calls of each reply were accepted as its owner's own). No other row changes. The code before 074 makes such replies at the Agent's own level again. It must be undone before 075 and 074 can be.",
  "077_call_refusals":
    "077's Down drops the table call_refusals: every line a sender is shown under a message of theirs that a limit kept from an Agent (the owner's daily number for others' use reached, or too often). No other row changes; the code before 077 never told the sender.",
  "078_deferred_calls":
    "078's Down drops the table deferred_calls: every call on an Agent that waits for the Agent's reply under way in that conversation to end. Those calls are never answered. It drops agent_runs.origin_seq too, after writing each reply's origin back among its calls (as the code before 078 reads a reply nobody asked for). No other row changes back: the replies 078's Up ended stay ended. It must be undone before 077 can be.",
  "079_errands":
    "079's Down drops the seven tables errands, errand_instructions, errand_notes, errand_reports, errand_deliveries, errand_judge_usage and errand_marks, and the six columns agent_runs.errand_id, errand_step, errand_report, errand_turn, errand_revision and errand_thread_seq: every errand, the notes it listed, its reports and what was still to be delivered are deleted for good, and runs keep no trace of which errand they served. It must be undone before 078 can be.",
  "080_name_changed_at":
    "080's Down drops principals.name_changed_at: when each name was last given or changed is lost, so no name is held back from matching any more. No other row changes. It must be undone before 079 can be.",
  "083_external_run_asks":
    "083's Down drops the tables external_run_asks, external_run_asks_left and external_deferred_asks (with their guard triggers and functions): who authorised each external Agent's run, what it was asked to answer, which of its asks left it as a 留言, and the authority of each call waiting for an external Agent are lost for good. Nothing of any other table changes. It must be undone before 080 can be.",
  "084_external_waiting":
    "084's Down drops the tables external_waiting, external_waiting_notices and external_releases (with their guard triggers and functions), and the trigger external_run_asks_release_evidence it put on 083's external_run_asks: every 留言 kept for an external Agent (each call, its sender's receipt, the owner's notices) and the record of every release are lost for good; those calls are never answered. Nothing of any other table changes. It must be undone before 083 can be.",
  "085_external_billing":
    "085's Down drops agent_runs.billing (only when 085's Up added it, as the column's comment records; one an earlier migration made is kept) and puts back the checks of agent_runs and usage_records that knew only site and provider: every external Agent's run admitted so far is left as never admitted (its source, billing and admitted_at cleared), so what pays for each of them is lost for good, the nominal 6 points of each chain on a key or a hosted vendor no longer count toward its owner's daily number for others' use, and an errand's external answers no longer count as its asker's turns; their usage rows, which charged nothing, lose their source. No other row changes. It must be undone before 084 can be.",
  "086_external_agents":
    "086's Down drops the tables external_connections, external_pairings, external_agents, external_sessions, external_tokens, external_wakes and external_notices_due, the column agents.producer and the columns of agent_runs it added (producer, offered_at only when 086 added it, offer_id, attempt, offers, generation, socket_seq, accepted_at, lease_until, deadline_at, outcome_at_deadline, claimed_by, claimed_at, fetched, prepared_by) with their checks and triggers: every paired computer, pairing code, external Agent's product, billing, form and schedule, every product session, run or hosted token and wake, every owner's notice still due, and every run's delivery, claim and preparer state are lost for good; an external Agent left behind is an ordinary Agent with no model, which replies to nothing until its owner chooses one. No other row changes. It must be undone before 085 can be.",
  "087_external_hub":
    "087's Down drops agent_runs.external_mark and agent_runs.may_ask with their checks (and the check on the deadline outcomes): every external run's stored mark and whether it may ask another Agent are lost for good, so a group reply of an external Agent admitted but not yet posted is refused at its post and its deadline ends it. No other row changes. It must be undone before 086 can be.",
  "088_external_disclosures":
    "088's Down drops the table external_member_disclosures: which later-joining group memberships have already received their one-time first-open external-Agent processor disclosure is lost, so the next open of such a membership with S8 on would deliver it again. No other row changes. It must be undone before 087 can be.",
};

/**
 * THE migration lock: the advisory lock the runner itself takes for every Up and Down (node-pg-migrate's own key). `runMigrations`
 * takes it through the runner, which FAILS when it is held ("Another migration is already running"): a deploy that meets a
 * migration command at work applies nothing and says so. `undoMigration` takes the same lock itself, WAITING for it, before its
 * name check and holds it to the end of its Down (fix round 4, F6): so neither another Down nor a deploy's Up can change which
 * migration is the last one between the check and the Down.
 */
const MIGRATION_LOCK = PG_MIGRATE_LOCK_ID;

export const CONFIRM_FLAG = "--i-understand-this-deletes-data";
export const PRODUCTION_FLAG = "--in-production";

/**
 * Undoes ONE migration, the last one applied, and only when it is the one named (its file name without `.sql`): the Down of that file,
 * through the same runner as `runMigrations`. For the operator, when a deploy must be taken back (README, Deployment): never run on its
 * own by the service. Safe by default, in this order, and nothing is undone when it throws:
 *  - the last migration applied is another one (or none is applied);
 *  - the operator has not confirmed the loss (`confirmed`: the command's `--i-understand-this-deletes-data`);
 *  - the process runs with `NODE_ENV=production` (`nodeEnv`) and the operator has not said so too (`inProduction`: `--in-production`).
 */
export async function undoMigration(
  databaseUrl: string,
  name: string,
  opts: { quiet?: boolean; confirmed?: boolean; nodeEnv?: string | undefined; inProduction?: boolean } = {},
): Promise<void> {
  const quiet = opts.quiet ?? false;
  const { Client } = await import("pg");
  // ONE connection for the check and the Down, under THE migration lock (`MIGRATION_LOCK`: the one every Up takes too), which the
  // session holds from before the check until after the Down. Two operators who both name the last migration take turns, and the
  // second one's check is made after the first one's Down, so it finds another migration last and undoes nothing (fix round 3,
  // point 5); and a deploy's Up cannot apply a migration between this check and this Down — it is refused while the lock is held,
  // and a Down that starts while an Up runs waits for it and then checks against what that Up left (fix round 4, F6: with a lock
  // of this command's own, an Up could finish 076 after the check found 075 last, and the Down would undo 076 as "075"). The
  // runner below is told not to take the lock again (`noLock`): this session holds it.
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query("select pg_advisory_lock($1)", [MIGRATION_LOCK]);
    try {
      const last = (await client.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]?.name ?? null;
      if (last !== name) throw new Error(`the last migration applied is ${last ?? "none"}, not ${name}: nothing was undone`);
      if (opts.confirmed !== true) throw new Error(`a Down removes data: nothing was undone. Read what it removes (above) and, if that is what you mean, run it again with ${CONFIRM_FLAG}`);
      if (opts.nodeEnv === "production" && opts.inProduction !== true) {
        throw new Error(`this is a production environment (NODE_ENV=production): nothing was undone. If you mean to undo ${name} here, add ${PRODUCTION_FLAG}`);
      }
      await runner({
        dbClient: client,
        dir: MIGRATIONS_DIR,
        direction: "down",
        migrationsTable: "pgmigrations",
        count: 1,
        noLock: true,
        log: quiet ? () => {} : (msg: string) => console.log(msg),
      });
    } finally {
      await client.query("select pg_advisory_unlock($1)", [MIGRATION_LOCK]).catch(() => {});
    }
  } finally {
    await client.end();
  }
}
