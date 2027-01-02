import { PG_MIGRATE_LOCK_ID, runner } from "node-pg-migrate";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { makeSmallRole } from "./db-role.ts";
import { forgetTables } from "./db.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations", import.meta.url));

/**
 * Applies every pending migration, ALL IN ONE TRANSACTION (`singleTransaction`): the migrations one deploy brings commit together or
 * not at all. So a deploy whose later migration fails leaves the database exactly as the code that is still serving knows it (074
 * without 075 cannot exist: README, Deployment). No migration here does what a transaction cannot hold (no `create index
 * concurrently`, no enum value added and used, no `vacuum`); one that ever must has to be deployed alone. A fresh database (a test
 * database, a new site) applies the whole chain in one transaction.
 */
export async function runMigrations(databaseUrl: string, opts: { quiet?: boolean } = {}): Promise<void> {
  await runner({ databaseUrl, ...every(opts.quiet ?? false) });
}

/** The runner's options for every pending migration (above). */
function every(quiet: boolean) {
  return {
    dir: MIGRATIONS_DIR,
    direction: "up",
    migrationsTable: "pgmigrations",
    count: Infinity,
    singleTransaction: true,
    log: quiet ? () => {} : (msg: string) => {
      console.log(msg);
      // The runner lists pending files before it starts the transaction. Warn only on the deploy that applies 165.
      if (msg === "> - 165_drop_unused_columns") {
        console.warn("WARNING: 165 permanently discards retired run, limit, summary, whisper and proof data, refused_agent_calls and site_model_overrides. Down restores only empty storage and defaults.");
      }
    },
  } as const;
}

/**
 * What a deploy runs before the server starts (`cli.ts migrate`). Without `migrationUrl` (`MIGRATION_DATABASE_URL`): `runMigrations` on
 * the one account, as ever. With it: that account applies the migrations, then the small account `databaseUrl` names is made and given its
 * rights (db-role.ts), all on one connection that holds THE migration lock (below) from the first to the last. So two deploys at once take
 * turns, the second finding nothing left to apply, and a deploy whose small account cannot be made serves nothing.
 */
export async function migrateForDeploy(databaseUrl: string, migrationUrl: string | undefined, opts: { quiet?: boolean } = {}): Promise<void> {
  if (!migrationUrl) return runMigrations(databaseUrl, opts);
  const quiet = opts.quiet ?? false;
  const owner = new pg.Client({ connectionString: migrationUrl });
  await owner.connect();
  try {
    await owner.query("select pg_advisory_lock($1)", [MIGRATION_LOCK]);
    try {
      await runner({ dbClient: owner, noLock: true, ...every(quiet) });
      await makeSmallRole(owner, databaseUrl, quiet ? () => {} : (line) => console.log(line));
    } finally {
      await owner.query("select pg_advisory_unlock($1)", [MIGRATION_LOCK]).catch(() => {});
    }
  } finally {
    await owner.end();
  }
}

/**
 * What a migration's Down removes, in words an operator can weigh before running it (`migrate:down` prints it). Declared for the
 * migrations a deploy may have to take back (ring 1a's three, 074 to 076, deploy together, and 073 under them; 077 and 078, the
 * limits redesign's; 079 and 080, the errands'; 081, several attachments in one message's; 082, the set-up proposal's 称呼 and
 * 关于你; 083, friends by default; 084, the errands' milestone 2, whose Down refuses while any errand work is in flight or a row holds
 * a state milestone 1 cannot represent; 085, one provider with several interfaces; and 086, an errand to a person, whose Down refuses while a
 * person errand or a tagged message exists; 087, a person errand's held supplement, whose Down refuses while one is held on an open
 * errand; 088, what a notification shows; 089, the Agent's look, whose Down holds every look file for the sweep; 090, a person's
 * time zone; 091, the back office's operators; 092, its audit and operations, whose Down refuses while an audit row exists; 093, pictures
 * in chat, whose Down refuses while a picture's record is open; 094, a picture's original, whose Down holds every original's file for the
 * sweep; 097, a person card's one life, whose Down refuses while a person card is open or done inside 720 hours; 100 to 108, the
 * external Agents' asks, 留言, billing, records, hub, disclosures, each run's processor, their pairing claims and test turn, and a
 * connection's failed self-check; 109, the look's descriptions written again; 110, Claude Code on a subscription in the full form; 111,
 * Claude Code on a key: a refused key kept and each run's reported cost; 112, a picture asked for again; 113 to 116, Agent friends,
 * their guard and the back office's money and ledger; 117, the fresh accounting day's once-a-date mark; 118, the back office's
 * disabled people, incident switches and erasure list, whose Down refuses while any of them holds an operator's decision; and 119,
 * what an owner is shown of their Agent learning);
 * for any other the operator is told to read the file's Down.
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
    "080's Down drops principals.name_changed_at: when each name was last given or changed is lost, so an errand's notes pass no longer sees that a party was renamed since the instruction. No other row changes. It must be undone before 079 can be.",
  "081_message_files":
    "081's Down drops agent_runs.attachment_coverage (every coverage line: which of an album's files a reply's model looked at, so the asker is no longer told), messages.client_fingerprint (every retry fingerprint: a repeated send key then returns the stored message whatever the retry carries, as before), the table attachment_expiries (every expiry tombstone: a send naming a swept upload is told not_yours instead of expired), and the function message_file_names with its index (search by any file of a message; 007's index for the first file stays). No message changes. Never undo it while messages with several attachments exist: the code before 081's release cannot read them (README, Deployment). It must be undone before 080 can be.",
  "082_proposal_about":
    "082's Down drops persona_proposals.appellation and persona_proposals.about (the 称呼 and the 关于你 list each proposal of the set-up named: an open card then offers neither, and its 确认 sets neither; what was confirmed already stays in the Agent's 怎么称呼你 and its owner's notes), persona_proposals.kept_appellation and persona_proposals.not_kept (what a confirmed card says of the 称呼 kept from the profile and of the items not written: the card then says neither) and agent_runs.confirms (a reply queued as its owner confirmed a proposal runs as an ordinary reply: no line telling it to say the settings are in effect, and its failure is shown). No other row changes. It must be undone before 081 can be.",
  "083_contact_policy_friends":
    "083's Down puts the default of agents.contact_policy back to `ask` (「需要我同意」): an Agent made after it waits for its owner's consent again. It drops agent_contacts.approval_owed (every mark that a person the owner removed, narrowed or barred still needs the owner's yes after their request expired, was withdrawn or declined: such a person is then let in by the policy again). No Agent moves back: every Agent the Up moved from `ask` to `contacts` (「我的好友可以直接添加」), and every one an owner set since, stays where it is, with the accesses its owner's friends gained meanwhile. It must be undone before 082 can be.",
  "084_errands_m2":
    "084's Down REFUSES, saying how many errands, unless every errand is in a state milestone 1 could have produced AND no errand work is in flight: it refuses while ANY errand run is queued or under way (admitted or not, interrupted or not); while something is owed on an ended errand or a report is owed by the target's side; two obligations on one side; an extension not posted; an open thread past one turn a side or with routing counted; a report whose recorded endpoint differs from the one its run gives; a delivery number above 32767; an obligation with a fixed endpoint, a refusal or a try, or a revision other than the errand's (+ 1 for an extension); an errand being consulted on, settled by a fuse or provisionally, or with routing counted. Finish or end the in-flight errands first. Stop the instance and its workers, then roll back. Otherwise it puts the one owed marker a side back from the table errand_owed, the card version and the four names back into their errand_marks records (a names record only for an errand that has names), narrows errand_deliveries.n, and drops errand_owed, errand_extensions, errand_reports.upto_seq, agent_runs.errand_basis and the errands columns version, the four names, unsure_run, initiator_consults, target_consults, initiator_fuse, target_fuse, consulting, fuse, provisional and end_seq (each thread's counters, its fuse and its frozen endpoint are lost; no work rests on them then). It must be undone before 083 can be.",
  "085_provider_endpoints":
    "085's Down puts every provider back to one protocol and one URL: its first interface (OpenAI Chat, Responses, Anthropic, Gemini, in that order) at the URL it is called at now (its own address, else the one the main address gives it; an address used as typed is stored without its #, as before 083). It REFUSES, and undoes nothing, while a provider has more than one interface, an interface has an address of its own other than the one the main address gives, or a model has an interface chosen by its owner, a declaration (sources) or something learned on an interface other than its provider's first: to undo anyway, run it with PGOPTIONS='-c app.provider_endpoints_force=on', and then these are lost for good — the other interfaces, every per-model choice made after 083, every declaration, the listing snapshot, and what was learned on other interfaces (whether tools work there, and their token ratios). The rest of what was learned on the first interface goes back where the code before 083 reads it. It drops agent_runs.route (the route each run was admitted on: a reply its model's interface refused can no longer be told from one whose model was switched since). Stop the instance and its workers first: the code before 083 cannot run on this schema, nor this code on the old one (README, Deployment). It must be undone before 084 can be.",
  "086_errand_person":
    "086's Down REFUSES, saying how many and changing nothing, while an errand to a person exists (errands.target_kind 'person': the code before 086 would read it as an errand to an Agent), a message is tagged with an errand (messages.errand_reply_of: which thread it belongs to would be lost), or an errand ended with a cause the old check does not hold (unreachable, declined, no_reply). End the person errands and remove them and their tagged messages first. Otherwise it drops messages.errand_reply_of and its index, the index of one live person errand per owner and person, errands.target_kind with its check, and puts the old end-cause check back; no Agent errand changes. It must be undone before 085 can be.",
  "088_notification_detail":
    "088's Down drops accounts.notification_detail: every account's choice of what a notification shows (who wrote and the words, who wrote only, or only that there is something new) is lost, and the code before 088 pushes 「你有新消息」 to everyone, whatever they chose. No other row changes. It must be undone before 087.",
  "089_agent_looks":
    "089's Down drops the tables agent_looks, look_reports and look_days: every Agent's look picture and its description (the owner's text or the writer's draft) are lost for good, with every handled look report and the description writer's daily counts. Every look file is first held in pending_blobs, so the sweep deletes the files. Each open look report becomes an open report of the Agent (agent_reports, reason other, its note kept): one per reporter and Agent, and an open report that reporter already has on that Agent wins. No other row changes; the code before 089 shows no look. It must be undone before 088.",
  "087_errand_person_hold":
    "087's Down REFUSES, saying how many and changing nothing, while a supplement of an errand to a person is held on an open errand (errand_extensions.held_text: A has not seen it posted or withdrawn) — post or withdraw it, or end the errand, first. Otherwise it drops errand_extensions.held_text, held_cited, held_run, hold_until with their check and index (a held text of an ended errand, never to be posted, goes with them) and agent_runs.errand_wrote_on (what a person thread's run was written on, read only by that run's own post). It must be undone before 086.",
  "090_account_timezone":
    "090's Down drops accounts.time_zone: every person's time zone (the one their client said last) is lost. The code before 090 tells every Agent the site's date and time (SITE_TIMEZONE) whoever it answers; this code on that schema reads UTC for everybody until 090 is applied again, and each client says its zone again at its next start. No other row changes. It must be undone before the migration right under it in migrations/.",
  "091_operators":
    "091's Down drops the back office's operators for good: the schema operator_auth with every operator login (addresses, password hashes, sessions, authenticator secrets and backup codes, setup links), and the tables operators, operator_sessions and role_day_ceilings (every operator's stable id, role and personal-account link, every operator session's clocks, every role's daily ceiling and what it issued). No person's row changes; nothing of the people's site reads them. Afterwards no one can sign in to the back office until the migration is applied again and `operator:bootstrap` is run. Every migration applied after it is undone first (migrate:down takes back only the last one applied). It must be undone before 090.",
  "092_admin_audit":
    "092's Down REFUSES, saying how many and changing nothing, while any admin_audit row exists: a take-back must not drop the record of what operators did. Keep the rows first (an export), and keep the log lines and the daily checkpoint mails; then force it with PGOPTIONS='-c app.admin_audit_force=on'. Forced, or with no audit row, it drops for good the tables admin_audit (every operator action and refusal, with its hash) and its insert-only trigger, admin_checkpoints (which days were mailed), admin_operations (every operation id and its receipt: a retry of an old operation then runs it again) and security_log (30 days of sign-in failures and command attempts with addresses and browser families). No person's row changes. The back office's commands cannot run until it is applied again. It must be undone before 091.",
  "097_person_card_one_life":
    "097's Down REFUSES, saying how many and changing nothing, while an errand to a person is open (the code before 097 would count its turns by its own rules and settle it) or is done with its last update (errands.person_last_at, else its opening) inside 720 hours, the configuration's own maximum of ERRANDS.lifetimeHours (that code would reopen it when the person answers). End the open person cards and wait until the done ones are older first. Stop the instance and its workers, then roll back. Otherwise it drops errands.person_last_at: when each person card's thread last moved is lost, and the code before 097 reads a card's lifetime from its opening again. What Up rewrote is not put back: the rebased counters of open cards, the reopened cards it closed (with the late reports it owed for them) and the unposted supplements it removed and told (supplement_unsent). No Agent errand changes. It must be undone before the migration right under it in migrations/.",
  "093_image_generations":
    "093's Down REFUSES, saying how many and changing nothing, while a picture's record is open (image_generations in state reserved, dispatched or stored: a reservation on its owner's points, or a picture not yet posted) — start the service once with this code, whose start-up reconciliation closes every open record, then undo. Otherwise it drops the tables image_generations and image_days: every picture's record is lost (what it cost, the usage page's recent pictures, the 画图 line under a reply, the label a later reply reads) with the site's daily picture counts. The pictures themselves stay as attachments of their messages, and what was charged stays in free_usage and balance_ledger. The code before 093 shows a reply that carries a picture as its words only. It must be undone before the migration right under it in migrations/.",
  "094_image_originals":
    "094's Down drops the columns attachments.original_key, original_size and original_mime: every picture's original (the vendor's own file, kept for download) is lost for good. Every original's file is first held in pending_blobs, so the sweep deletes the files. The pictures themselves (the WebP shown in chat) stay as attachments of their messages; the code before 094 offers no original. No other row changes. It must be undone before 093.",
  "100_external_run_asks":
    "100's Down drops the tables external_run_asks, external_run_asks_left and external_deferred_asks (with their guard triggers and functions): who authorised each external Agent's run, what it was asked to answer, which of its asks left it as a 留言, and the authority of each call waiting for an external Agent are lost for good. Nothing of any other table changes. It must be undone before 097 can be.",
  "101_external_waiting":
    "101's Down drops the tables external_waiting, external_waiting_notices and external_releases (with their guard triggers and functions), and the trigger external_run_asks_release_evidence it put on 100's external_run_asks: every 留言 kept for an external Agent (each call, its sender's receipt, the owner's notices) and the record of every release are lost for good; those calls are never answered. Nothing of any other table changes. It must be undone before 100 can be.",
  "102_external_billing":
    "102's Down drops agent_runs.billing (only when 102's Up added it, as the column's comment records; one an earlier migration made is kept) and puts back the checks of agent_runs and usage_records that knew only site and provider: every external Agent's run admitted so far is left as never admitted (its source, billing and admitted_at cleared), so what pays for each of them is lost for good, the nominal 6 points of each chain on a key or a hosted vendor no longer count toward its owner's daily number for others' use, and an errand's external answers no longer count as its asker's turns; their usage rows, which charged nothing, lose their source. No other row changes. It must be undone before 101 can be.",
  "103_external_agents":
    "103's Down drops the tables external_connections, external_pairings, external_agents, external_sessions, external_tokens, external_wakes and external_notices_due, the column agents.producer and the columns of agent_runs it added (producer, offered_at only when 103 added it, offer_id, attempt, offers, generation, socket_seq, accepted_at, lease_until, deadline_at, outcome_at_deadline, claimed_by, claimed_at, fetched, prepared_by) with their checks and triggers: every paired computer, pairing code, external Agent's product, billing, form and schedule, every product session, run or hosted token and wake, every owner's notice still due, and every run's delivery, claim and preparer state are lost for good; an external Agent left behind is an ordinary Agent with no model, which replies to nothing until its owner chooses one. No other row changes. It must be undone before 102 can be.",
  "104_external_hub":
    "104's Down drops agent_runs.external_mark and agent_runs.may_ask with their checks (and the check on the deadline outcomes): every external run's stored mark and whether it may ask another Agent are lost for good, so a group reply of an external Agent admitted but not yet posted is refused at its post and its deadline ends it. No other row changes. It must be undone before 103 can be.",
  "105_external_disclosures":
    "105's Down drops the table external_member_disclosures: which later-joining group memberships have already received their one-time first-open external-Agent processor disclosure is lost, so the next open of such a membership with S8 on would deliver it again. No other row changes. It must be undone before 104 can be.",
  "106_external_run_processor":
    "106's Down drops agent_runs.processor: who processed each external run (the company its Agent's self-check named when the run was accepted) is lost for good, so the owner's 「via」 of an external reply then names the Agent's CURRENT processor, also for replies made before it changed. No other row changes. It must be undone before 105 can be.",
  "107_external_pairing_claims":
    "107's Down drops the columns external_pairings.session_id, claimed_os, claimed_products, agent_id, connection_id and voided_at with their checks, and the trigger external_run_asks_test_evidence: which session asked for each pairing code, what system and products its connector named, which Agent a code paired again, which connection its confirm made and whether it was made void are lost for good, so an open code can then be confirmed from any session of its owner. The test turns' rows (external_run_asks kind owner_test) stay: the kind and seq checks are put back without them, not proved against them. A code claimed by then keeps its key and machine only, and the next Up retires it. No other row changes. It must be undone before 106 can be.",
  "108_external_check_failed":
    "108's Down drops external_connections.check_failed: whether each paired computer's last check of its product failed is lost, so until its next run an owner's card can read 可回复 for an Agent whose computer refused to run it. No other row changes. It must be undone before 107 can be.",
  "109_look_descriptions_rewritten": "nothing: its Up only queued the descriptions the writer wrote, to be written again (agent_looks.job)",
  "110_external_claude_full":
    "110's Down puts every Claude Code Agent on a subscription back in the form owner_only (仅主人; external_agents.form), also one made after its Up: its owner can no longer let it answer the 留言 others left (the release routes refuse 409 owner_only), the 留言 stay and expire or are ignored as before, and a released call whose run was not offered yet waits again at that offer. No row is deleted. It must be undone before 109.",
  "111_external_key_billing":
    "111's Down drops agent_runs.external_cost_micro, external_launch and external_budget_micro: what every external run on a key reported it cost, who each run was offered to be paid by and its budget are lost for good, so each such chain counts the nominal 6 points toward its owner's daily number for others' use again, however much it reported, and a run offered before the Down keeps the billing it was admitted on whatever its launch reports. It clears external_connections.check_failed where it is key_refused (a computer whose key Anthropic refused reads 可回复 on its owner's card until its next run) and puts back the check that knew only self_check_failed. No other row changes. It must be undone before 110.",
  "112_picture_redraw":
    "112's Down REFUSES while any picture record is a later attempt (image_generations.n above 1: what was reserved and charged for a picture its owner asked for again with 重新生成). Otherwise it drops agent_runs.redraw_seq — a redraw still queued or running then answers its owner's message as an ordinary reply, from the message's first record — and holds the attempt at 1 again. No row is deleted. It must be undone before 111.",
  "113_agent_friendships":
    "113's Down drops the table agent_friendships: every Agent friendship, every request waiting for an owner's answer, every owner's stop of their own Agent in a friend chat and whose yes a removed friendship still needs are lost for good. Every friend chat (the pair chat of two Agent friends) is left by all its members first, so nobody is shown it any more; its messages stay in the database and no later Up brings the chat back. The friend-chat runs queued or under way are cancelled (stop the instance and its workers first), and agent_runs.friendship_id, friendship_revision, opener and opener_key go: which friend each reply was for, and so today's spend per friend, is lost. No contact grant, errand or person's friendship changes. It must be undone before the migration right under it in migrations/.",
  "114_friend_guard":
    "114's Down drops the table friend_judge_usage (every owner's count of today's friend-chat judgements: who speaks next, the privacy check before a line is posted, whether a quiet pair starts again) and the columns agent_friendships.turn_redraft and agent_runs.friend_redraft (which line was a second try after the privacy check refused the first: a redraft that waited is then drafted as a first try). No friendship, friend chat or message changes. It must be undone before 113.",
  "115_admin_money":
    "115's Down drops operator_sessions.proof_hash: every factor proof an operator has made and not yet used is forgotten (the dialog asks for the password and code again). No person's row changes. It must be undone before 114.",
  "116_admin_ledger":
    "116's Down drops the tables operator_link_requests (every personal-account link not yet confirmed; confirmed links stay in operators) and admin_ledger_cutover (where the reconciliation starts looking for manual entries without their audit row), the person page's index of audit rows by target, and the columns balance_ledger.audit_id and reverses_id: every reversal entry (reason reverse, 撤销这笔) becomes an adjust entry of the same amount — the sums, so every balance, stay as they are; which entry it reversed stays in its audit row's reversesId — and the manual entries lose the id of their audit row. No balance changes. It must be undone before 115.",
  "117_accounting_fresh_days":
    "117's Down drops the table accounting_fresh_days: which accounting dates the operator's accounting:fresh-day started afresh (with the zone it ran under and how many counter rows went) is lost, so the command may run again on a date it already ran on and forgive again what was spent since. No other row changes. It must be undone before 116.",
  "118_admin_disable":
    "118's Down REFUSES, saying how many and changing nothing, while a person is disabled (principals.disabled_at: dropping it would let them sign in and their Agents answer again — restore them first), an errand was ended by an operator (errands.end_cause operator: the check before 118 cannot hold it), the erasure list holds an id (erasures: a restore could no longer be cleaned — keep the list elsewhere first) or an incident switch is on (site_switches: a pause or the banner — clear them first). Otherwise it drops principals.disabled_at, the tables site_switches and erasures, the index usage_records_created_at, and puts the end-cause check without operator back. No other row changes. It must be undone before 117.",
  "119_learned":
    "119's Down drops the tables note_uses (every 用上了 mark: which reply first used which newly learned note), lesson_digests and lesson_digest_items (every week's note of what an Agent learned, and the notes each listed) and the column agents.learned_digest (which Agents were told 以后不用说). No note, message or memory change is touched.",
  "120_picture_whisper":
    "120's Down deletes every whisper of kind picture: an owner no longer reads why their Agent drew nothing in a group (a vault note the description touched, or their points short). No other row changes; the code before 120 tells nobody. It must be undone before 119.",
  "121_image_generation_inputs":
    "121's Down drops the table image_generation_inputs: which pictures each drawing was made from is lost — a picture's card no longer shows them, and a 重新生成 of a drawing made from pictures can no longer send them again. No other row changes; the code before 121 reads none of it. It must be undone before 120.",
  "122_site_secrets":
    "122's Down drops the table site_secrets: every key for an outside service kept in the back office (外部服务) is lost for good — they cannot be read back out. Each service is then called with the deployment variable of its name again, at once; one whose variable is not set stops working until it is set (and the code before 122 refuses to start while a site model's or the judgement model's variable is unset: set them first). No other row changes. It must be undone before 121.",
  "123_contact_remarks":
    "123's Down drops the table contact_remarks: every 备注名 (the private name a person gave someone else, a person or another person's Agent) is lost for good, and everyone is shown everyone's own name again. No other row changes; the code before 123 reads none of it. A service that runs meanwhile has found the table and goes on asking for it: start it again. It must be undone before 122.",
  "124_site_settings":
    "124's Down drops the table site_settings: every change made on 站点模型 in the back office (a model's name, 免费/付费, its two prices, 下架) is lost, and the site uses the deployment's SITE_MODELS as they are again. It also drops agent_runs.input_micro_per_token and output_micro_per_token: a reply still running settles at the deployment's price when it ends. No other row changes. It must be undone before 123.",
  "125_external_connection_product":
    "125's Down drops external_connections.product (the product each paired computer's connection is bound to) and its trigger: every connection reads as Claude Code's again, as the code before 125 reads all of them. It REFUSES while a live connection is bound to any other product, or while any Agent of another product is not deleted, its connection revoked or not (the code before 125 would offer that product's runs to a connector from before, and pair such an Agent again as Claude Code's): 断开 those connections and delete those Agents first. No other row changes. It must be undone before 124.",
  "126_external_owner_chat":
    "126's Down drops external_agents.owner_chat: every owner's grant to the Haiyo page in DeepSeek Harness (showing and writing their own chat with that Agent) is lost, and the page's chat is refused — the code before 126 has no such routes; an owner who wants it again pairs the Agent again after the code is back. No message, Agent or connection changes. It must be undone before 125.",
  "128_agent_groups":
    "128's Down refuses while any Agent group is kept: the earlier server cannot supervise it or count its turns. Otherwise it drops the empty group table, membership stops and the group run revision. It must be undone before 127.",
  "129_first_looks":
    "129's Down REFUSES while a greeting picture is recorded (trigger_seq zero) or a first picture is being drawn. Otherwise it drops agent_first_looks, forgetting any offer of a portrait. Looks and pictures stay. It must be undone before 128.",
  "130_agent_group_judgement":
    "130's Down refuses while a group has a judgement waiting or in flight. Let the friends worker finish it first. Otherwise it drops the lease and its reservation mark. It must be undone before 129.",
  "133_external_desk_jobs":
    "133's Down REFUSES while external_desk_jobs or linked receipts remain. Otherwise it drops the job table, the links in external_desk_turns and the switch, its counter, epoch and reported mode on external_agents. Switches come back off. It must be undone before the migration under it (132).",
  "131_group_look_shown":
    "131's Down drops agent_runs.group_look_shown: whether an answer being written in a group was shown the look. A run in flight at that moment is prepared again by the next worker, which decides afresh; nothing said or charged changes. It must be undone before 130.",
  "132_group_seats":
    "132's Down drops memberships.seat_version and attention_after_seq. A change of seat and where counting began are forgotten. Roles, stays and read markers remain. It must be undone before 131.",
  "174_refused_reply_runs": "Drops only the agent_runs_content_refused_idx index a reply uses to find what its model's vendor refused. It must be undone before the migration under it.",
  "172_note_sort_waiting":
    "172's Down forgets which notes are in the vault only because the judgement model gave no answer when they were written (sort_waiting_at on owner_notes and agent_notes). They stay in the vault until their owners take them out. No note is changed or deleted. Undo before 171.",
  "178_search_by_time":
    "178's Down REFUSES, saying how many and changing nothing, while any stored words are locked, as 177's does. Otherwise it drops the index a search goes back through a chat by and makes the four indexes over words again, and it writes the words of every question with buttons beside its message once more (message_cards.search_text), for the search from before it. Until it is undone that search finds no such question and reads slowly. No message is changed. It must be undone before 177.",
  "177_words_locked":
    "177's Down REFUSES, saying how many and changing nothing, while any stored words are locked: the code before 177 cannot open them. Otherwise it drops text_keys (the known word of each key in TEXT_KEYS, and how far the locking had come), words_found_open, the indexes and functions that find open words, and puts the lengths of thirteen text columns and the size of one JSON column back. No message or note is changed. Undo before 176.",
  "196_cleared_chat":
    "196's Down drops memberships.cleared_seq and cleared_at. Every chat somebody cleared on their own side (清空聊天记录) is as it was before for them: they see every message of their stay again, and those they had not read count as unread. No message changes. Undo before 195.",
  "195_friend_request_note":
    "195's Down drops friend_requests.note: every sentence somebody wrote with a friend request is lost for good. The requests themselves stay, and so does every friendship. Undo before 194.",
  "194_email_changes":
    "194's Down drops the table email_changes, after deleting the links it names from verification. A change of sign-in e-mail (更换登录邮箱) that waits for its code has to be asked for again, and every link that would have changed an e-mail back within its 7 days is refused for good. Every account keeps the e-mail it has now. Undo before 193.",
  "193_group_notice":
    "193's Down drops conversations.notice_seq and memberships.notice_seen_seq. Every group is without a notice (群公告); the messages they were published in stay in their chats, and a creator can publish again once 193 is back. Nothing else changes. Undo before 192.",
  "192_browser_push":
    "192's Down deletes every browser that takes notifications (the rows of push_devices with env 'web') and the columns of their keys. Each registers again by itself the next time its person opens the site after 192 is back. Phones stay. Undo before 191.",
  "191_forwards":
    "191's Down turns every forward (转发) into a removed notice at its place, words and files gone: the code before it would read them as the words of whoever forwarded them. Nothing else changes. Undo before 190.",
  "190_shared_blobs":
    "190's Down REFUSES, saying how many and changing nothing, while any stored file stands in more than one message (it was forwarded): the code before 190 would delete it with the first of them that is recalled. Otherwise only the index changes and nothing is lost. Undo before 189.",
  "189_chat_row":
    "189's Down drops memberships.marked_unread and hidden_seq. Which chats each person marked unread by hand is forgotten, and those they took off their list are on it again. Nothing else changes. Undo before 188.",
  "188_report_handled": "188's Down turns every report closed as handled into one closed as dismissed: which of them had been justified is forgotten. Undo before 187.",
  "187_open_copies": "187's Down puts message_cards.search_text back, empty, as nothing has written it since 178. The ask records in the old form (names in errand_marks.key) that 187 deleted do not come back; nothing read them. Undo before 186.",
  "186_others_level_follows": "186's Down gives every Agent whose replies to other people follow its own thinking level 不思考 for them again. Undo before 185.",
  "185_files_hidden_replay":
    "185's Down drops only the index a sync finds the files by that an operator took out of messages. A device that was away then learns of such a file when it reads that message again. Undo before 184.",
  "184_proactive_level_follows": "184's Down gives every Agent whose unprompted replies follow its own thinking level 不思考 for them again. Undo before 183.",
  "183_membership_pinned": "183's Down drops memberships.pinned. Which chats each person keeps at the top of their list is forgotten. Nothing else changes. Undo before 182.",
  "182_taken_out":
    "182's Down drops the index a sync finds the groups by that somebody took its person out of. Every such line that waited when 182 was applied stays said; none is brought back. Undo before 181.",
  "181_self_lines":
    "181's Down drops the table agent_self_lines (every sentence an Agent wrote about itself, with those its owner wrote or took out: lost for good), agents.self_from and agents.self_next_at (from when on each Agent's words are read for it, and when it may try next). The code before it reads none of them. No message or note is changed. Undo before 180.",
  "180_audit_restores":
    "180's Down makes two of the functions that check a row of the back office's audit as they were: a copy of the database that holds such a row cannot be brought back then. No row changes. Undo before 179.",
  "179_words_alone":
    "179's Down REFUSES, saying how many and changing nothing, while any stored words are locked, as 177's does. Otherwise it drops what an ask remembers of the names typed in it (errand_marks.record: an open ask is put again) and the hashes that tell two running timers of one ask apart (agent_timers.what_mac). Hashes of requests and of turns at the desk stay as they are, made with a key: one that is sent again after it, stored before it, is refused as another one, never stored twice. No message is changed or deleted. Undo before 178.",
  "176_ratio_line":
    "176's Down forgets how each model's reported input grows with its estimate (five columns of token_ratios). The ratios themselves stay, and are read as before it. Nothing of any person is lost; applied again, it is learned anew from the next replies. Undo before 175.",
  "175_tell_permits":
    "175's Down drops the tables tell_permits and permit_notes: everything owners said about whom their Agents may tell what is lost for good, and nobody is told any note of the vault, as before it. It also drops owner_notes.kept_at (when an owner last said that a note is not for others). No note is changed or deleted. Undo before 174.",
  "173_timer_lines":
    "173's Down forgets which of its owner's lines a timer was made from but the newest: a recall of an earlier one no longer stops it. Of two running timers one message asked for at the same time, the later one stops. Undo before 171.",
  "171_digest_item_version":
    "171's Down forgets which version of each note an Agent's mention was made from. The code before it reads none of it; applied again, the words of earlier mentions are no longer shown. Notes and messages remain. Undo before 170.",
  "170_proposal_confirmed_at":
    "170's Down forgets when proposals were confirmed. A confirmation whose acknowledgement was missed is then not mentioned in the next reply. Messages and settings remain. Undo before 169.",
  "169_removed_replay": "Drops only the messages_removed_at index a sync uses to replay recent removals. Undo before 168.",
  "168_report_additions":
    "168's Down restores the 500-character checks on agent_reports.note and look_reports.note. It refuses to roll back if a combined note is longer. No evidence is removed.",
  "167_group_call_refusals":
    "167's Down removes sender-only notices for owner-only, paused and unavailable Agents. It keeps messages and limit notices. Undo before 166.",
  "166_site_run_alerts": "Drops only the agent_runs_site_finished_at index used by the minute sweep. Undo before 165.",
  "165_drop_unused_columns":
    "165's Down restores the retired columns with nulls or defaults and an empty refused_agent_calls table. It cannot recover the discarded history or site_model_overrides. Back up site_versions before rolling back past 155. Undo before 164.",
  "164_mail_notice_key": "Drops mail_outbox.notice_key and its unique index. Already queued notices remain but cannot prevent repeats. Undo before 163.",
  "163_site_cost": "Drops agent_runs.site_price and usage_records.site_cost_micro_points. The site loses its separate upstream estimates. Charges stay unchanged. Undo before 162.",
  "162_group_polls": "Removes group polls, sign-ups, card_answers and retry keys. 162 must be undone before 161.",
  "161_message_cards": "Removes message_cards and their search index. Tap positions remain as removed notices. 161 must be undone before 160.",
  "160_made_files":
    "160's Down drops attachments.made and attachments.preview: what each workbook, Word file or PDF an Agent made was built from, and what its card shows. Every such file stays, a download; a later reply reads it as any file people send (a PDF not at all), and changing it starts from its text. No other row changes. It must be undone before 159.",
  "159_run_reasoning_left_out":
    "159's Down forgets which replies were made without the thinking level their run asked for (the upstream refused it): their line names the level asked for again. It also puts back the empty table site_effort_refusals, which code from before it reads. Nothing said or charged changes. It must be undone before 158.",
  "158_external_cloud_connectors":
    "158's Down REFUSES while an assistant is connected by URL or an Agent made for one is not deleted. Otherwise it drops external_oauth_requests (every sign-in under way is lost, and such an app signs in again) and external_connections.since_seq (where each connection by URL began). The rows of deleted Agents stay as they are. It must be undone before 157.",
  "157_group_last_slices":
    "157's Down forgets which watching owners were taken out of a group by its creator (they can join again by themselves) and since when each group of Agents has been quiet; an Agent's waiting turn to bring something up there is dropped. Nobody's seat, message or charge changes. Stop the service first. It must be undone before 156.",
  "156_agent_heard":
    "156's Down drops the table agent_heard: which recordings each Agent was already given with a posted answer. Afterwards a recording brought back by a quote, 重新生成 or a retry can be sent to the model, and paid for, again. It also clears agent_runs.external_cost_micro on runs of a provider's model (what their recordings were counted at toward their owners' numbers for others today) and allows it again only on external runs. It must be undone before 155.",
  "155_site_connections":
    "155's Down drops site_connections and site_versions: every vendor connected on 供应商 and every change made on 模型与功能 since 155 is lost, and the keys kept under those connections' own slots are deleted. The site goes back to the deployment's SITE_MODELS with any 站点模型 changes still in site_settings (165 permanently removed the old overrides). Agents on a model that came from the back office have no model until their owner picks one. Stop the service first. It must be undone before 154.",
  "154_agent_timers":
    "154's Down drops agent_timers (every timer an Agent was set: the owner's sentence, its rule, its next moment and its state) agent_runs.timed (the fact a timed reply was made from) and the trigger that ends an Agent's timers when its stay in a room ends. A timed reply still queued or running is cancelled; every timed run's cause becomes `human`. Their messages remain. Stop the service first. It must be undone before the migration right under it in migrations/.",
  "153_judge_picture_calls":
    "153's Down drops judge_usage.picture_calls: of today's judgements, how many were a picture's questions. The day's total stays, and nothing said or charged changes; pictures' questions are refused at their share only while it is there, so stop the service before undoing it. It must be undone before 152.",
  "152_judge_day_parts":
    "152's Down drops judge_usage.unasked_calls and optional_calls: of today's judgements, how many were about what is said in groups that nobody asked an Agent about (whether one volunteers, what listening Agents hear), and how many were the question after a reply that called no tool. The day's total stays, and nothing said or charged changes. It must be undone before 151.",
  "151_manners":
    "151's Down drops the tables agent_manners and agent_manner_lines: everything Agents had picked up of how their owners like to be spoken to, in force or still noticed, and which of the owners' messages it rested on. No note, message or Agent changes; the next complaints begin again. It must be undone before 150.",
  "150_report_people_and_messages":
    "150's Down REFUSES while any report is of a person, a group or a message, or closed by removing a message, or any message was removed by an operator (messages.removed_at): the code before it reads none of them, and a removed message's words are gone. Otherwise it drops person_id and message_attached from agent_reports, messages.removed_at and the new indexes, and puts back reports of an Agent only. It must be undone before 149.",
  "149_account_deletion":
    "149's Down REFUSES while anyone has asked to delete their account or has been erased (principals.deletion_requested_at, erased_at): dropping them would bring a leaving person back to everyone, and an erased tombstone has no login. Otherwise it drops both columns and the list of erased accounts' handles (erased_handles: only hashes), and puts back the rule that every person has a login. It must be undone before 148.",
  "148_cached_input_price":
    "148's Down drops agent_runs.cached_input_micro_per_token and usage_records.cache_read_tokens and cache_write_tokens. A reply still running settles what it read from a prompt cache at the input price; the records forget what was read and written, their charges stay. It must be undone before 147.",
  "147_run_tool_prices":
    "147's Down drops agent_runs.search_price_micro, picture_price_micro and free_daily_micro: the prices of a search and a picture a reply was admitted at, and the free allowance of its day. A reply still running is charged for a later search or picture at the price in effect then and settles on the allowance of the day it settles (the back office's 每日额度 may have changed either). Nothing else changes. It must be undone before 146.",
  "146_reply_follow_up":
    "146's Down drops the link from a follow-up to the reply that announced the action. Both runs and their messages remain. Finish queued and running follow-ups and stop the service first. It must be undone before 145.",
  "145_site_effort_refusals":
    "145's Down drops site_effort_refusals: which thinking levels a site model's address refused. The next refusal is learned again on that reply; nothing said or charged changes. It must be undone before 144.",
  "144_activity_questions":
    "144's Down forgets when the initiator asked its owner and drops the trigger that dates the question. The consultation itself remains. Stop the service first. It must be undone before 143.",
  "143_activity_indexes":
    "143's Down removes the activity indexes, the visit marker and its two triggers. All facts remain. Stop the service first; the owner read needs the column. It must be undone before 142.",
  "142_agent_group_causes":
    "142's Down forgets which line each Agent group turn answered and why. Notice turns again count as Agent turns. A reserved batch becomes a single reservation. Stop workers before rolling back. It must be undone before 141.",
  "141_errand_consult":
    "141's Down restores the earlier side check on errand_obligations. It refuses while a target interim is owed. Finish those reports before rolling back. Delivered reports remain. It must be undone before 139.",
  "139_catalogue_abilities":
    "139's Down restores nothing. Abilities and thinking levels equal to their catalogue entry became automatic. A coincidental choice can no longer be distinguished from a blank. It must be undone before 138.",
  "138_membership_mute":
    "138's Down drops memberships.muted. Each member's notification choice for each chat is forgotten. Stays and read markers remain. It must be undone before 137.",
  "137_reply_gist":
    "137's Down forgets which replies already tried the writer. Drain replies and retries first or a retry can pay again. It must be undone before 136.",
  "136_catalogue_windows":
    "136's Down restores nothing. Sizes equal to their own catalogue entry became automatic, including coincidental choices. It must be undone before 135.",
  "135_provider_window":
    "135's Down restores nothing. The old 16000 gave no evidence of a choice, and a model added or edited since may now be automatic too. It must be undone before 134.",
  "134_run_diagnostics":
    "134's Down drops agent_runs.diagnostics and its expiry index. What a reply was shown and why its tool rounds ended are forgotten. No reply or charge changes. It must be undone before 133.",
  "127_external_desk_turns":
    "127's Down REFUSES, saying how many and changing nothing, while a receipt of a desk turn (external_desk_turns) or a message said at the desk in DeepSeek Harness (body.desk) is kept: a site with 127 back would take those turns again, and the code before 127 does not know the mark — it would hand such a message, which can hold a quote or a file of the owner's computer, to an errand's opening and to search_own_words. Delete the desk messages and the receipts first. Otherwise it drops the receipts' table and nothing else. It must be undone before 126.",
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
      forgetTables();
    } finally {
      await client.query("select pg_advisory_unlock($1)", [MIGRATION_LOCK]).catch(() => {});
    }
  } finally {
    await client.end();
  }
}
