import { sweepDiagnostics } from "./agents/diagnostics.ts";
import { ledgerRead } from "./images/records.ts";
import { config as loadDotenv } from "dotenv";
import { createBlobStore } from "./attachments/blob.ts";
import { applyConnectTuning } from "./net-tuning.ts";
import { DEFAULT_UNSENT_AFTER_MINUTES, runSweep } from "./attachments/sweeper.ts";
import { applyLedger, ensureAccount, formatPoints, freshAccountingDay, lockAccount, parsePoints, readAccount } from "./accounts/store.ts";
import { mailCounts } from "./auth/mail-sender.ts";
import { INVITE_PREFIX, MAX_INVITE_USES, listInvites } from "./auth/invites.ts";
import { MAX_INVITE_TTL_HOURS } from "./admin/commands/invites.ts";
import { loadConfig } from "./config.ts";
import { createDb, type Db } from "./db.ts";
import { roleState } from "./db-role.ts";
import { errorLine, exitOnUncaught } from "./log-errors.ts";
import { describeSiteModels, loadSiteModels } from "./site-models.ts";
import { configureStats, formatStats, readStats } from "./memory/stats.ts";
import { CHANGE_KEEP_DAYS, sweepMemoryChanges } from "./memory/sweep.ts";
import { expireWhispers, removeOldWhispers, WHISPER_KEEP_DAYS, WHISPER_OPEN_DAYS } from "./whispers/store.ts";
import { deliverReminders } from "./metering/reminders.ts";
import { askHidden } from "./prompt.ts";
import { checkTextKeys, holdTextKeys } from "./words/known.ts";
import { parseTextKeys } from "./words/lock.ts";
import { CONFIRM_FLAG, DOWN_REMOVES, PRODUCTION_FLAG, migrateForDeploy, undoMigration } from "./migrate.ts";

// An error a command does not catch is written as the service's log writes one (log-errors.ts): never a database error's row.
exitOnUncaught();

loadDotenv({ quiet: true });
applyConnectTuning(); // the sweep reaches an S3 endpoint and every command a database: the same allowance as the service

const USAGE =
  "usage: cli.ts migrate | migrate:down --name <the last migration applied> [--i-understand-this-deletes-data] [--in-production] (the take-back of a deploy: README, Deployment) | database:account (whether DATABASE_URL names the small account; changes nothing) | invite:create --reason trial|compensation|test|other [--case <ref>] [--ttl-hours <n>] [--uses <n>] | invite:list | invite:revoke --prefix <hash prefix> --reason trial|compensation|test|other [--case <ref>] (create and revoke sign in to ADMIN_ORIGIN as an operator: e-mail, password, code) | inbox:list [--to <email>] | mail:status | attachments:sweep [--older-than <minutes>] | " +
  "credits:grant --handle <h> --points <n> [--note <text>] | credits:show --handle <h> | tier:set --handle <h> --tier <name> | models:list | memory:stats [--days <n>] | accounting:fresh-day (once, the day SITE_TIMEZONE changes) | " +
  "demo:seed --email <address> [--handle <h>] [--name <text>] (password from DEMO_PASSWORD or asked) | " +
  "agent:disable <full handle> | agent:enable <full handle> | reports:list [--open] | reports:close <id prefix> --outcome disabled|dismissed (disabled also disables the Agent, as agent:disable) | " +
  "look:list [--open|--held] | look:save <report id prefix> <dir> (the reported picture, while it is the current one) | look:save --held <full handle> <dir> (the held Agent's current private picture: what look:release would show) | look:hide <report id prefix> (that revision only; later uploads private until released) | look:release <full handle> <revision> (the revision you reviewed) | " +
  "operator:bootstrap --email <address> [--name <text>] (only when no operator exists) | operator:recover --email <the owner's address> (the sole owner who lost everything) | " +
  "ceiling:set --role owner|support|moderator|finance|readonly --points <n> | --none (the most that role may issue in a UTC day, from today; --none: it cannot grant)";

function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  return url;
}

/**
 * The database, for a command that prints what people wrote or writes it: with the keys, and only when they are this database's, as the
 * server makes sure at its start (words/known.ts). A command locks what it writes, as the server does, so the first of the two makes the
 * key's record. (`migrate` and `database:account` have to do with no word of anybody's, and run without.)
 */
async function openDb(url: string, options?: Parameters<typeof createDb>[1]): Promise<Db> {
  const sealWords = process.env.TEXT_SEAL !== "read";
  holdTextKeys({ textKeys: process.env.TEXT_KEYS ? parseTextKeys(process.env.TEXT_KEYS) : null, sealWords });
  const db = createDb(url, options);
  try {
    await checkTextKeys(db, sealWords);
  } catch (err) {
    await db.close().catch(() => {});
    throw err;
  }
  return db;
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const value = args[i + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`${name} needs a value`);
  return value;
}

/**
 * The person (never an Agent: accounts belong to humans) whose handle is given. An Agent's handle is its owner's, a dot
 * and its name part (`owner.name`): found as an Agent, and refused.
 */
async function humanByHandle(db: Db, handle: string): Promise<{ id: string; handle: string }> {
  const [person, namePart] = handle.split(".", 2) as [string, string | undefined];
  const { rows } = await db.query<{ id: string; handle: string; kind: string }>(
    namePart === undefined
      ? "select id, handle::text as handle, kind from principals where kind = 'human' and handle = $1"
      : `select p.id, o.handle::text || '.' || p.handle::text as handle, p.kind from principals o join principals p on p.owner_id = o.id and p.kind = 'agent'
          where o.kind = 'human' and o.handle = $1 and p.handle = $2`,
    namePart === undefined ? [person] : [person, namePart],
  );
  const row = rows[0];
  if (!row) throw new Error(`no such handle: ${handle}`);
  if (row.kind !== "human") throw new Error(`${row.handle} is an Agent; accounts belong to people`);
  return row;
}

function requiredFlag(args: string[], name: string): string {
  const value = flag(args, name);
  if (value === undefined) throw new Error(`${name} is required`);
  return value;
}

const [command, ...args] = process.argv.slice(2);

if (command === "migrate") {
  await migrateForDeploy(databaseUrl(), process.env.MIGRATION_DATABASE_URL);
} else if (command === "migrate:down") {
  // The operator's way back from a deploy that went wrong (README, Deployment): one migration, the last, and only the one named.
  const name = flag(args, "--name");
  if (!name || !/^[0-9]{3}_[a-z0-9_]+$/.test(name)) throw new Error("--name must be a migration's name, such as 074_others_step_l");
  // What it removes is said first, whatever follows; without the operator's confirmation nothing is undone (and in production, without a second one).
  console.log(DOWN_REMOVES[name] ?? `what ${name}'s Down removes is not declared here: read the Down part of migrations/${name}.sql before going on`);
  // (By the account that owns the tables, when the server has a smaller one of its own: db-role.ts.)
  await undoMigration(process.env.MIGRATION_DATABASE_URL || databaseUrl(), name, { confirmed: args.includes(CONFIRM_FLAG), nodeEnv: process.env.NODE_ENV, inProduction: args.includes(PRODUCTION_FLAG) });
  console.log(`undone: ${name}`);
} else if (command === "database:account") {
  // Whether the server's account is the small one (db-role.ts): what Postgres says of its rights, and a removal it is asked for that
  // could take no row whoever asks.
  const db = createDb(databaseUrl());
  try {
    const { owns, open } = await roleState(db);
    const said = await db.query("delete from balance_ledger where false").then(() => null, (err: { code?: string; message: string }) => (err.code === "42501" ? err.message : Promise.reject(err)));
    if (!owns && open.length === 0 && said !== null) console.log(`small: this account cannot empty or rewrite the audit log and the ledger (Postgres: ${said})`);
    else {
      console.log(`LARGE: this account ${owns ? "owns the tables" : `may still: ${open.join(", ")}`}, so it can empty the audit log and the ledger`);
      process.exitCode = 1;
    }
  } finally {
    await db.close();
  }
} else if (command === "invite:create" || command === "invite:revoke") {
  // Routine commands of the back office (docs/design/2026-12-07-admin-foundation.md §2d): the CLI signs in as a named operator over
  // HTTPS to ADMIN_ORIGIN and sends the command to the same dispatcher as the admin app (one permission, the operation id and its
  // receipt, the audit row). Every argument is checked before the sign-in; no database credential is used.
  const { REASON_CATEGORIES, CASE_REF } = await import("./admin/audit.ts");
  const reason = requiredFlag(args, "--reason");
  if (!(REASON_CATEGORIES as readonly string[]).includes(reason)) throw new Error(`--reason must be one of ${REASON_CATEGORIES.join(", ")} (the audit's reason category)`);
  const caseRef = flag(args, "--case");
  if (caseRef !== undefined && !CASE_REF.test(caseRef)) throw new Error("--case must be 1 to 32 letters, digits or hyphens (a case reference, never a message)");
  let input: Record<string, unknown>;
  if (command === "invite:create") {
    const ttlText = flag(args, "--ttl-hours") ?? "72";
    const ttlHours = /^[0-9]+$/.test(ttlText) ? Number(ttlText) : Number.NaN;
    if (!Number.isInteger(ttlHours) || ttlHours < 1 || ttlHours > MAX_INVITE_TTL_HOURS) throw new Error(`--ttl-hours must be a whole number from 1 to ${MAX_INVITE_TTL_HOURS}`);
    const usesText = flag(args, "--uses") ?? "1";
    const uses = /^[0-9]+$/.test(usesText) ? Number(usesText) : Number.NaN;
    if (!Number.isInteger(uses) || uses < 1 || uses > MAX_INVITE_USES) {
      throw new Error(`--uses must be a whole number from 1 to ${MAX_INVITE_USES}`);
    }
    input = { uses, ttlHours };
  } else {
    const prefix = requiredFlag(args, "--prefix").toLowerCase();
    if (!INVITE_PREFIX.test(prefix)) throw new Error("--prefix must be at least 6 hex characters (see invite:list)");
    input = { prefix };
  }
  const { RemoteRefused, adminOriginFromEnv, credentialsAsker, runRemoteCommand } = await import("./admin/cli-client.ts");
  const origin = adminOriginFromEnv();
  try {
    const r = await runRemoteCommand(origin, credentialsAsker(), { name: command === "invite:create" ? "invite.create" : "invite.revoke", input, reasonCategory: reason, ...(caseRef === undefined ? {} : { caseRef }) });
    const result = r.receipt.result as { hashPrefix: string; maxUses?: number; expiresAt?: string; alreadyRevoked?: boolean };
    if (command === "invite:create") {
      if (r.once?.code === undefined) {
        // The first answer was lost and this is the receipt alone: the code is never shown again (§2g).
        console.error(`the invite ${result.hashPrefix} was made but its answer was lost, and its code is never shown again: revoke it (invite:revoke --prefix ${result.hashPrefix}) and create another (operation ${r.receipt.operationId})`);
        process.exitCode = 1;
      } else {
        console.log(r.once.code);
        console.error(`made invite ${result.hashPrefix}: ${result.maxUses} sign-up(s), until ${result.expiresAt}; the code above is shown this once. The link to send, which fills it in: ${r.once.link} (operation ${r.receipt.operationId}, audit ${r.receipt.auditId})`);
      }
    } else {
      console.log(
        result.alreadyRevoked
          ? `${result.hashPrefix} was revoked already (operation ${r.receipt.operationId})`
          : `revoked ${result.hashPrefix}: no more sign-ups; accounts already made are untouched (operation ${r.receipt.operationId}, audit ${r.receipt.auditId})`,
      );
    }
  } catch (err) {
    if (!(err instanceof RemoteRefused)) throw err;
    const said: Record<string, string> = {
      not_found: "no code starts with that prefix",
      ambiguous: "more than one code starts with that prefix; give more of it",
      forbidden: "your operator role may not manage invites",
      rate_limited: "too many commands this minute; try again shortly",
      session_expired: "the session ended; run the command again",
    };
    console.error(`${command} refused: ${said[err.code] ?? err.message}`);
    process.exitCode = 1;
  }
} else if (command === "invite:list") {
  const db = await openDb(databaseUrl());
  try {
    // Hash prefixes only, never a code (a code is shown once, when it is made).
    const rows = await listInvites(db);
    console.log("hash\tuses\texpires\tcreated\tstate");
    const now = Date.now();
    for (const r of rows) {
      const state = r.revoked ? "revoked" : r.expiresAt.getTime() <= now ? "expired" : r.uses >= r.maxUses ? "used up" : "open";
      console.log([r.hashPrefix, `${r.uses}/${r.maxUses}`, r.expiresAt.toISOString(), r.createdAt.toISOString(), state].join("\t"));
    }
  } finally {
    await db.close();
  }
} else if (command === "inbox:list") {
  const to = flag(args, "--to");
  const db = await openDb(databaseUrl());
  try {
    const { rows } = await db.query<{ id: string; created_at: Date; recipient: string; kind: string; subject: string; body: string }>(
      `select id, created_at, recipient, kind, subject, body from mail_outbox
        where ($1::text is null or recipient = lower($1::text)) order by id`,
      [to ?? null],
    );
    for (const m of rows) {
      console.log(`#${m.id} ${m.created_at.toISOString()} to=${m.recipient} kind=${m.kind}\n  ${m.subject}\n${m.body.split("\n").map((line) => `  ${line}`).join("\n")}\n`);
    }
  } finally {
    await db.close();
  }
} else if (command === "mail:status") {
  // Counts only (no address, no text): how many mails wait for the sender, were sent, or failed (README "Mail").
  const db = await openDb(databaseUrl());
  try {
    const c = await mailCounts(db);
    console.log("day         queued  sent  failed  expired  capped  retries");
    for (const d of c.days) {
      console.log(`${d.day}  ${String(d.queued).padStart(6)}  ${String(d.sent).padStart(4)}  ${String(d.failed).padStart(6)}  ${String(d.expired).padStart(7)}  ${String(d.capped).padStart(6)}  ${String(d.retries).padStart(7)}`);
    }
    if (c.days.length === 0) console.log("(no mail was to be delivered in the last 7 days)");
    console.log(`rows written in outbox mode, never to be sent: ${c.outboxOnly}`);
    if (c.refused > 0) console.log(`THE PROVIDER REFUSES OUR KEY OR SENDER: ${c.refused} mail(s) wait on a 401/403 answer; the sender is paused and probes every 5 minutes, or at once after the key is changed (check the mail key — 外部服务 in the back office, else RESEND_API_KEY —, MAIL_FROM and the domain)`);
  } finally {
    await db.close();
  }
} else if (command === "attachments:sweep") {
  // The server runs this on a timer itself (SWEEP_INTERVAL_MINUTES); this is for running it by hand.
  const raw = flag(args, "--older-than") ?? String(DEFAULT_UNSENT_AFTER_MINUTES);
  if (!/^\d+$/.test(raw)) throw new Error("--older-than must be a whole number of minutes");
  const olderThan = Number(raw);
  const config = loadConfig(); // the blob store settings, as the server uses them
  const db = await openDb(config.databaseUrl, { statementTimeoutMs: config.dbStatementTimeoutMs, acquireTimeoutMs: config.dbAcquireTimeoutMs });
  // What it counts (the cards it discards, `card_expired`) is counted on the site's day, as the server counts it.
  configureStats({ siteTimezone: config.siteTimezone, log: null });
  try {
    const log = {
      error: ({ err, ...what }: Record<string, unknown>, msg: string) =>
        console.error(`${msg} (${Object.entries(what).map(([k, v]) => `${k} ${String(v)}`).join(", ")}): ${errorLine(err)}`),
    };
    // (Pictures in chat: while the picture ledger is read — the switch, or a record an earlier run left open, as the server's start reads
    // it: IMG-8 — a picture a `stored` record still holds is not swept.)
    const { unsent, abandoned } = await runSweep({ db, blobs: createBlobStore(config) }, config, log, olderThan, { keepStoredPictures: await ledgerRead(db, config) });
    console.log(`swept ${unsent} unsent attachment(s) older than ${olderThan} minutes and ${abandoned} abandoned blob(s)`);
    // The record of what memory changed too (kept 30 days): the server does this on its own timer as well.
    const changes = await sweepMemoryChanges(db);
    const cleared = await sweepDiagnostics(db);
    console.log(`cleared ${cleared} reply record(s) older than 30 days`);
    console.log(`swept ${changes.deleted} memory change record(s) older than ${CHANGE_KEEP_DAYS} days and discarded ${changes.discarded} that nobody answered`);
    // And the whispers left open (the server does this on the same timer; their owners are told at their next sync), and the old answered ones.
    const whispers = await expireWhispers(db, new Date(), { elsewhereTtlHours: config.whispers.elsewhereTtlHours });
    console.log(`expired ${whispers.length} whisper(s) left open ${WHISPER_OPEN_DAYS} days (a found-elsewhere one ${config.whispers.elsewhereTtlHours} hours)`);
    const removed = await removeOldWhispers(db);
    console.log(`deleted ${removed} answered or expired whisper(s) made ${WHISPER_KEEP_DAYS} days ago`);
    // And the reminders about money a settlement recorded but whose whisper was never made (their owners see them at their next sync).
    const reminded = await deliverReminders(db, config, { warn: (what, msg) => console.error(`${msg} (code ${String(what.code)})`) });
    console.log(`made ${reminded.filter((r) => r.whisper).length} reminder(s) about money left undelivered (${reminded.filter((r) => !r.whisper).length} of owners with no Agent left)`);
  } finally {
    await db.close();
  }
} else if (command === "credits:grant" || command === "credits:show" || command === "tier:set") {
  const handle = requiredFlag(args, "--handle");
  // Every argument is checked before the database is touched.
  let micro = 0n;
  if (command === "credits:grant") {
    const parsed = parsePoints(requiredFlag(args, "--points"));
    if (parsed === null || parsed === 0n) {
      throw new Error("--points must be a non-zero decimal number with at most 6 fraction digits (negative takes points back)");
    }
    micro = parsed;
  }
  let tier = "";
  if (command === "tier:set") {
    tier = requiredFlag(args, "--tier");
    const known = Object.keys(loadConfig().agentTiers);
    if (!known.includes(tier)) throw new Error(`unknown tier "${tier}"; AGENT_TIERS has: ${known.join(", ")}`);
  }
  const db = await openDb(databaseUrl());
  try {
    const person = await humanByHandle(db, handle);
    if (command === "credits:grant") {
      const note = flag(args, "--note") ?? null;
      const balance = await db.tx(async (t) => {
        await lockAccount(t, person.id);
        // Taking points back is an adjustment, not a grant.
        return applyLedger(t, person.id, micro, micro < 0n ? "adjust" : "grant", note);
      });
      console.log(formatPoints(balance));
    } else if (command === "tier:set") {
      await db.tx(async (t) => {
        await ensureAccount(t, person.id);
        await t.query("update accounts set tier = $2 where principal_id = $1", [person.id, tier]);
      });
      console.log(`${person.handle} is now on tier ${tier}`);
    } else {
      const { tier, balanceMicro } = await readAccount(db, person.id);
      console.log(`${person.handle}\ntier ${tier}\nbalance ${formatPoints(balanceMicro)}`);
    }
  } finally {
    await db.close();
  }
} else if (command === "models:list") {
  // The list the site uses (src/site-config.ts: the deployment's SITE_MODELS with what the back office says, and the models it added),
  // each with where it comes from. Prices are micro-points per token. No key (nor its variable) is ever read or printed.
  const config = loadConfig();
  const db = await openDb(config.databaseUrl, { statementTimeoutMs: config.dbStatementTimeoutMs, acquireTimeoutMs: config.dbAcquireTimeoutMs });
  try {
    const { models, live } = await loadSiteModels(db, config.siteModels, { warn: (_details, msg) => console.error(msg) });
    for (const line of describeSiteModels(models, live)) console.log(line);
  } finally {
    await db.close();
  }
} else if (command === "demo:seed") {
  // The App Review account (src/demo.ts): made, or put back. The password comes from the operator and is never printed.
  const email = requiredFlag(args, "--email");
  const handle = flag(args, "--handle");
  const name = flag(args, "--name");
  const password = process.env.DEMO_PASSWORD || (process.stdin.isTTY ? await askHidden("Password for the demo account (not shown): ") : "");
  if (!password) {
    console.error("demo:seed needs the demo account's password: set DEMO_PASSWORD, or run it in a terminal to be asked (it is never printed)");
    process.exit(1);
  }
  // Loaded here only: the other commands never load Better Auth or the Agents' code.
  const { createAuth, createSessionEvents } = await import("./auth/auth.ts");
  const { DemoRefused, seedDemo } = await import("./demo.ts");
  const config = loadConfig();
  const db = await openDb(config.databaseUrl, { statementTimeoutMs: config.dbStatementTimeoutMs, acquireTimeoutMs: config.dbAcquireTimeoutMs });
  // Better Auth's own errors, by their message only (it logs no secret; there is no request log here).
  const auth = createAuth(config, db, createSessionEvents(), { error: ((what: unknown, msg?: string) => console.error(msg ?? String(what))) as never });
  try {
    // The list the site uses (the back office's changes over SITE_MODELS): the demo Agent is given a model on the shelf.
    config.siteModels = (await loadSiteModels(db, config.siteModels)).models;
    const r = await seedDemo(db, config, auth, { email, password, ...(handle === undefined ? {} : { handle }), ...(name === undefined ? {} : { name }) });
    console.log(`${r.created ? "made" : "put back"} the demo account ${r.email} (@${r.handle}): Agent @${r.agentHandle}, group "${r.groupTitle}"`);
    if (r.model === null) console.log("warning: the site has no models (SITE_MODELS), so the demo Agent cannot reply");
  } catch (err) {
    if (!(err instanceof DemoRefused)) throw err;
    console.error(`demo:seed refused: ${err.message}`);
    process.exitCode = 1;
  } finally {
    await db.close();
  }
} else if (command === "agent:disable" || command === "agent:enable") {
  // The operator's switch on one Agent (README "Agent social"): by its full handle `<owner>.<name>`. Prints an id prefix and counts, nothing anyone wrote.
  const handle = args[0];
  if (handle === undefined || handle.startsWith("--")) throw new Error(`${command} needs the Agent's full handle (<owner>.<name>)`);
  const { disableAgent, enableAgent } = await import("./social/reports.ts");
  const db = await openDb(databaseUrl());
  try {
    if (command === "agent:disable") {
      const r = await db.tx((t) => disableAgent(t, handle));
      if (r === null) throw new Error(`no such Agent: ${handle}`);
      console.log(`disabled agent ${r.agentId.slice(0, 8)}: ${r.ended.cancelled.length} queued replies cancelled, ${r.ended.running.length} running replies interrupted; its rows are untouched; it is gone to everyone but its owner through the one access decision (refusedSql), in groups too`);
    } else {
      const r = await db.tx((t) => enableAgent(t, handle));
      if (r === null) throw new Error(`no such Agent: ${handle}`);
      console.log(`enabled agent ${r.agentId.slice(0, 8)}`);
    }
  } finally {
    await db.close();
  }
} else if (command === "reports:list") {
  // One line per report: the id's prefix, never the note, a message or the reporter's name (their id's prefix only).
  const { listReports, REPORT_PREFIX_MIN } = await import("./social/reports.ts");
  const db = await openDb(databaseUrl());
  try {
    console.log("id	created	agent	reason	reporter	note	conversation	state");
    for (const r of await listReports(db, { open: args.includes("--open") })) {
      console.log(
        [r.id.slice(0, REPORT_PREFIX_MIN), r.createdAt.toISOString(), r.agentHandle, r.reason, r.reporterId.slice(0, 8), r.hasNote ? "yes" : "no", r.hasConversation ? "yes" : "no", r.outcome ?? "open"].join("	"),
      );
    }
  } finally {
    await db.close();
  }
} else if (command === "reports:close") {
  const prefix = args[0];
  if (prefix === undefined || prefix.startsWith("--")) throw new Error("reports:close needs the report's id (the prefix reports:list prints)");
  const outcome = requiredFlag(args, "--outcome");
  if (outcome !== "disabled" && outcome !== "dismissed") throw new Error("--outcome must be disabled or dismissed");
  const { closeReport } = await import("./social/reports.ts");
  const db = await openDb(databaseUrl());
  try {
    const r = await db.tx((t) => closeReport(t, prefix, outcome));
    if ("refused" in r) {
      throw new Error(
        r.refused === "short" ? "give at least 8 characters of the report's id (see reports:list)"
        : r.refused === "not_found" ? "no report starts with that"
        : r.refused === "ambiguous" ? "more than one report starts with that; give more of it"
        : r.refused === "not_an_agent" ? "that report is not of an Agent: close it as dismissed, or in the back office"
        : "that report is closed already",
      );
    }
    console.log(
      r.disabled
        ? `closed ${r.closed.slice(0, 8)}: ${outcome}; disabled agent ${r.disabled.agentId.slice(0, 8)}: ${r.disabled.ended.cancelled.length} queued replies cancelled, ${r.disabled.ended.running.length} running replies interrupted`
        : `closed ${r.closed.slice(0, 8)}: ${outcome}`,
    );
  } finally {
    await db.close();
  }
} else if (command === "look:list") {
  // The reports of looks (design 2026-12-07 §5), oldest first; or, with --held, the Agents whose later uploads stay private. For the
  // operator's eyes: the reporter's note (one quoted field, its line breaks and tabs escaped, last) and the reported picture's file while
  // it is still the current one ("-" once replaced, removed or hidden: nothing of it is left). Never a conversation.
  const { listHeldLooks, listLookReports } = await import("./agents/look-moderation.ts");
  const { REPORT_PREFIX_MIN } = await import("./social/reports.ts");
  const db = await openDb(databaseUrl());
  try {
    if (args.includes("--held")) {
      console.log("agent	id	revision	state");
      for (const h of await listHeldLooks(db)) console.log([h.agentHandle, h.agentId.slice(0, 8), h.revision, h.state].join("	"));
    } else {
      console.log("id	created	agent	revision	now	reporter	file	state	note");
      for (const r of await listLookReports(db, { open: args.includes("--open") })) {
        console.log(
          [
            r.id.slice(0, REPORT_PREFIX_MIN),
            r.createdAt.toISOString(),
            r.agentHandle,
            r.revision,
            `${r.currentRevision} ${r.currentState}`,
            r.reporterId.slice(0, 8),
            r.fileKey ?? "-",
            r.outcome ?? "open",
            r.note === "" ? "-" : JSON.stringify(r.note),
          ].join("	"),
        );
      }
    }
  } finally {
    await db.close();
  }
} else if (command === "look:save" && args[0] === "--held") {
  // The held Agent's current private picture (by its full handle): what look:release would show, saved for the operator to look at
  // first. As look:save, never over a file already there.
  const [, handle, out] = args;
  if (handle === undefined || handle.startsWith("--")) throw new Error("look:save --held needs the Agent's full handle (<owner>.<name>)");
  if (out === undefined || out.startsWith("--")) throw new Error("look:save --held needs a directory to write the file to");
  const { heldLookFile } = await import("./agents/look-moderation.ts");
  const { readLookFile } = await import("./agents/look-store.ts");
  const config = loadConfig(); // the blob store, as the server uses it
  const blobs = createBlobStore(config);
  const db = await openDb(config.databaseUrl, { statementTimeoutMs: config.dbStatementTimeoutMs, acquireTimeoutMs: config.dbAcquireTimeoutMs });
  try {
    const r = await heldLookFile(db, handle);
    if ("refused" in r) {
      throw new Error(
        r.refused === "no_agent" ? `no such Agent: ${handle}`
        : r.refused === "not_held" ? "that Agent is not held: look:release has nothing to show (look:save <report> saves a reported picture)"
        : "that Agent is held with no picture uploaded since: look:release would show nothing",
      );
    }
    const bytes = await readLookFile(blobs, r.key);
    if (bytes === null) throw new Error("the held picture was replaced or removed meanwhile; run look:save --held again");
    const { writeFile } = await import("node:fs/promises");
    const path = await import("node:path");
    const file = path.join(out, `look-held-${r.agentId.slice(0, 8)}-r${r.revision}.webp`);
    await writeFile(file, bytes, { flag: "wx" }); // never over a file already there
    console.log(`saved held agent ${r.agentId.slice(0, 8)}'s current private picture (revision ${r.revision}) to ${file}`);
  } finally {
    await db.close();
  }
} else if (command === "look:save" || command === "look:hide") {
  const prefix = args[0];
  if (prefix === undefined || prefix.startsWith("--")) throw new Error(`${command} needs the report's id (the prefix look:list prints)`);
  const out = command === "look:save" ? args[1] : undefined;
  if (command === "look:save" && (out === undefined || out.startsWith("--"))) throw new Error("look:save needs a directory to write the file to");
  const { hideLook, reportedLookFile } = await import("./agents/look-moderation.ts");
  const config = loadConfig(); // the blob store, as the server uses it
  const blobs = createBlobStore(config);
  const db = await openDb(config.databaseUrl, { statementTimeoutMs: config.dbStatementTimeoutMs, acquireTimeoutMs: config.dbAcquireTimeoutMs });
  const refusal = (r: string): string =>
    r === "short" ? "give at least 8 characters of the report's id (see look:list)"
    : r === "not_found" ? "no look report starts with that"
    : r === "ambiguous" ? "more than one look report starts with that; give more of it"
    : r === "already" ? "that report is closed already"
    : "the reported picture is no longer the current one (replaced, removed or hidden): there is nothing of it to save";
  try {
    if (command === "look:save") {
      const r = await reportedLookFile(db, prefix);
      if ("refused" in r) throw new Error(refusal(r.refused));
      const { readLookFile } = await import("./agents/look-store.ts");
      const bytes = await readLookFile(blobs, r.key);
      if (bytes === null) throw new Error(refusal("not_current"));
      const { writeFile } = await import("node:fs/promises");
      const path = await import("node:path");
      const file = path.join(out!, `look-${r.reportId.slice(0, 8)}-r${r.revision}.webp`);
      await writeFile(file, bytes, { flag: "wx" }); // never over a file already there
      console.log(`saved report ${r.reportId.slice(0, 8)}'s picture (agent ${r.agentId.slice(0, 8)}, revision ${r.revision}) to ${file}`);
    } else {
      // A file that could not be deleted now stays held and the sweep deletes it: said by its outcome code alone (no file name).
      const log = { error: (what: Record<string, unknown>, msg: string) => console.error(`${msg} (outcome ${String(what.outcome)})`) };
      const r = await hideLook({ db, blobs }, prefix, log);
      if ("refused" in r) throw new Error(refusal(r.refused));
      console.log(
        "hidden" in r
          ? `hid revision ${r.hidden.revision} of agent ${r.hidden.agentId.slice(0, 8)}: its files and text purged; later uploads stay private until look:release; ${r.hidden.closed} open report(s) closed hidden`
          : `revision ${r.superseded.revision} of agent ${r.superseded.agentId.slice(0, 8)} is no longer its current picture (now revision ${r.superseded.current}): nothing hidden, no hold; ${r.superseded.closed} open report(s) closed superseded`,
      );
    }
  } finally {
    await db.close();
  }
} else if (command === "look:release") {
  // By the Agent's full handle, as agent:enable, and the look's revision the operator reviewed (look:list --held, look:save --held):
  // a picture uploaded since then is not shown unseen.
  const [handle, revision] = args;
  if (handle === undefined || handle.startsWith("--")) throw new Error("look:release needs the Agent's full handle (<owner>.<name>)");
  if (revision === undefined || !/^[1-9][0-9]{0,9}$/.test(revision)) throw new Error("look:release needs the look's revision you reviewed (look:list --held shows it)");
  const { releaseLook } = await import("./agents/look-moderation.ts");
  const db = await openDb(databaseUrl());
  try {
    const r = await releaseLook(db, handle, Number(revision));
    if (r === null) throw new Error(`no such Agent: ${handle}`);
    if ("refused" in r) {
      throw new Error(`that Agent's look is at revision ${r.current} now, not ${revision}: look at it first (look:save --held ${handle} <dir>), then look:release ${handle} ${r.current}`);
    }
    console.log(
      !r.wasHeld ? `agent ${r.agentId.slice(0, 8)} was not held; nothing changed`
      : r.shown ? `released agent ${r.agentId.slice(0, 8)}: later uploads are shown; its current picture is shown now`
      : `released agent ${r.agentId.slice(0, 8)}: later uploads are shown`,
    );
  } finally {
    await db.close();
  }
} else if (command === "accounting:fresh-day") {
  // The day SITE_TIMEZONE changes (the default's change to UTC, task TZ; README "Metering", The accounting day): every person's daily
  // counters of today's accounting date start at nothing, so the moved boundary costs nobody an allowance. Counts only. Once an accounting
  // date (migration 117): a second run that date changes nothing and fails, saying when the first ran.
  const config = loadConfig();
  const db = await openDb(config.databaseUrl);
  try {
    const { rows, already } = await freshAccountingDay(db, new Date(), config.siteTimezone);
    if (already !== null) throw new Error(`today's accounting date in ${config.siteTimezone} was already started afresh at ${already.toISOString()}: nothing changed`);
    console.log(`started the accounting day afresh in ${config.siteTimezone}: ${rows} daily counter row(s) of today's date or later removed`);
  } finally {
    await db.close();
  }
} else if (command === "operator:bootstrap" || command === "operator:recover") {
  // The back office's two maintenance commands (docs/design/2026-12-07-admin-foundation.md §2d), run with the database owner credential:
  // the one-time owner, and the sole owner's recovery. Each mails a setup link to the address given; neither prints it, nor the address.
  const email = requiredFlag(args, "--email");
  if (!/^[^\s@]+@[^\s@]+$/.test(email) || email.length > 254) throw new Error("--email must be an e-mail address");
  const name = flag(args, "--name") ?? "所有者";
  if (name.length < 1 || name.length > 64) throw new Error("--name must be 1 to 64 characters");
  const config = loadConfig();
  if (config.admin === null) throw new Error("ADMIN_ORIGIN and ADMIN_AUTH_SECRET must be set (the setup link points at the back office)");
  const { createOperatorAuth } = await import("./admin/auth.ts");
  const { OperatorRefused, bootstrapOwner, recoverOwner } = await import("./admin/operators.ts");
  const { witness } = await import("./admin/audit.ts");
  // The audit row's outside witness (§2e), as the service emits it: one structured line with the row's fields and hash, on stdout.
  const out = { info: (details: Record<string, unknown>) => console.log(JSON.stringify(details)) };
  const { mailPolicy } = await import("./auth/mailer.ts");
  const db = await openDb(config.databaseUrl, { statementTimeoutMs: config.dbStatementTimeoutMs, acquireTimeoutMs: config.dbAcquireTimeoutMs });
  const op = createOperatorAuth({
    adminOrigin: config.admin.origin,
    secret: config.admin.authSecret,
    databaseUrl: config.databaseUrl,
    statementTimeoutMs: config.dbStatementTimeoutMs,
    mailDb: db,
    mailPolicy: mailPolicy(config),
    log: { error: (what) => console.error(`operator auth error (code ${String(what.code)})`) },
  });
  try {
    if (command === "operator:bootstrap") {
      const r = await bootstrapOwner(op, { email, name });
      witness(out, r.audit);
      console.log(`made the owner, operator ${r.operatorId}; a setup link (valid as long as a reset link, once) was mailed to the address given (actor: maintenance)`);
    } else {
      const r = await recoverOwner(op, email);
      witness(out, r.audit);
      console.log(`recovered operator ${r.operatorId}: sessions ended, authenticator, backup codes and password void; a new setup link and a notice were mailed (actor: maintenance)`);
    }
  } catch (err) {
    if (!(err instanceof OperatorRefused)) throw err;
    console.error(`${command} refused: ${err.message}`);
    process.exitCode = 1;
  } finally {
    await op.close();
    await db.close();
  }
} else if (command === "ceiling:set") {
  // The back office's ceiling per role and UTC day (docs/design/2026-12-07-admin-foundation.md §2g): maintenance, with the database owner
  // credential — no role sets its own number (§2d), so it is not a dispatcher command. From today on; what today issued stays counted.
  const { ROLES } = await import("./admin/permissions.ts");
  const role = requiredFlag(args, "--role");
  if (!(ROLES as readonly string[]).includes(role)) throw new Error(`--role must be one of: ${ROLES.join(", ")}`);
  const none = args.includes("--none");
  const points = flag(args, "--points");
  if (none === (points !== undefined)) throw new Error("give either --points <n> (the most that role may issue in a UTC day) or --none (it cannot grant)");
  let micro: bigint | null = null;
  if (points !== undefined) {
    const parsed = parsePoints(points);
    if (parsed === null || parsed < 0n) throw new Error("--points must be 0 or more, a decimal number with at most 6 fraction digits");
    micro = parsed;
  }
  const { setCeiling } = await import("./admin/ceilings.ts");
  const { witness } = await import("./admin/audit.ts");
  const db = await openDb(databaseUrl());
  try {
    const r = await setCeiling(db, role as (typeof ROLES)[number], micro);
    // The audit row's outside witness (§2e), as operator:bootstrap prints it.
    witness({ info: (details: Record<string, unknown>) => console.log(JSON.stringify(details)) }, r.audit);
    console.log(`${role}: ${micro === null ? "cannot grant" : `at most ${formatPoints(micro)} points a UTC day`}, from ${r.day} on (actor: maintenance)`);
  } finally {
    await db.close();
  }
} else if (command === "memory:stats") {
  // The memory counters (README "Memory counters"): counts only, no owner, conversation or text; days as columns.
  const days = Number(flag(args, "--days") ?? "7");
  if (!Number.isInteger(days) || days < 1 || days > 366) throw new Error("--days needs a whole number from 1 to 366");
  const db = await openDb(databaseUrl());
  try {
    console.log(formatStats(await readStats(db, days), days));
  } finally {
    await db.close();
  }
} else {
  console.error(USAGE);
  process.exit(1);
}
