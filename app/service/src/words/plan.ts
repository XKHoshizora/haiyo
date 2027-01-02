/**
 * What becomes of everybody's words: one list of every column that can hold some, with two decisions for each — what an erasure does with it
 * (accounts/erase.ts) and whether it lies locked (docs/design/2026-12-23-sealed-at-rest.md). It imports nothing: the door to the database
 * (door.ts) reads it.
 */

/** What becomes of the words, names or settings a text column can hold. */
export type WordsAct =
  /** Cleared by its own statement (`sql`, run on `$1`: the person's id and their Agents'). */
  | "clear"
  /** Handled by one of the erasure's own steps, or gone with a row a step or a cascade deletes (named in `why`). */
  | "step"
  /** Its row goes whole: every entry of the table above is `delete`. */
  | "whole"
  /** Stays: another person's record, or one kept for safety or the accounts. */
  | "keep"
  /** Never holds anybody's words: a code, a hash, a number, an id, or the site's own text. */
  | "none";

/**
 * Whether what a column holds can be read by whoever has the database, a dump or a disk (docs/design/2026-12-23-sealed-at-rest.md):
 * `locked` — every string of it is a token of src/words/lock.ts, migration 177 has an index of the rows where one is not, and the job
 * (src/words/job.ts) locks what it finds there — or it stays readable, and why. Who, where, when, what kind and how many stay; what
 * somebody wrote, or had written for them, does not.
 */
export type Lock = "locked" | `stays, because ${string}`;

export interface WordsEntry {
  table: string;
  columns: readonly string[];
  act: WordsAct;
  lock: Lock;
  why: string;
  sql?: string;
}

/** Said of many: */
const CODES = "stays, because it is ids, codes, numbers and times";
const HASH = "stays, because it is a hash, and one of words is made with a key (lock.ts `keyed`)";
const MODEL = "stays, because it is the name or the address of a model or of who runs it";
const NAMES = "stays, because it is a name everybody is shown, or a handle";
const FILE_KEY = "stays, because it is a file's random key or type; the file itself is locked";
const SITE = "stays, because it is the site's own, not a person's";
const LOGIN = "stays, because the login is found by it";

/**
 * The second question of the erasure: `ERASURE_PLAN` (accounts/erase.ts) decides the rows that NAME the person; this decides what can hold their WORDS, and
 * whether the column is locked. Every text, JSON or bytes column of the service's tables is here, but those whose values the schema itself
 * closes to a fixed list. (The operators' login has a schema of its own, `operator_auth`: no person's words are in it.)
 * tests/erasure-words.test.ts reads the schema and fails when a new column is not here: a row kept as a shell (a run, an errand) was twice
 * found still holding a sentence of theirs (2026-12-23). A column that becomes `locked` needs a migration with its index (177 says how).
 */
export const WORDS_PLAN: readonly WordsEntry[] = [
  // ── Rows that stay as shells and lose their words
  {
    table: "agent_runs",
    columns: ["errand_basis"],
    act: "clear",
    lock: "locked",
    sql: "update agent_runs set errand_basis = null where owner_id = any($1::uuid[]) and errand_basis is not null",
    why: "an errand's running summary",
  },
  {
    table: "agent_runs",
    columns: ["error"],
    act: "clear",
    lock: "stays, because it is one of the service's own codes, and an index (174), a trigger (100) and later replies look for some of them",
    sql: "update agent_runs set error = null where owner_id = any($1::uuid[]) and error is not null",
    why: "the code a reply ended with",
  },
  {
    table: "agent_runs",
    columns: ["timed"],
    act: "clear",
    lock: "locked",
    // (`timed` stays an object: a timer's run must have one, migration 154. Without its sentence nothing reads it back: timers/words.ts `timedOf`.)
    sql: "update agent_runs set timed = timed - 'said' - 'what' where owner_id = any($1::uuid[]) and timed is not null",
    why: "what their timer was asked to do, in their own words",
  },
  {
    table: "agent_runs",
    columns: ["shown_notes", "diagnostics", "route"],
    act: "clear",
    lock: "stays, because it is the ids of the notes a reply was shown, closed codes and counts, and the address of a model",
    sql: "update agent_runs set shown_notes = null, diagnostics = null, route = null where owner_id = any($1::uuid[])",
    why: "the notes a reply was shown, its diagnostics, their provider's address",
  },
  {
    table: "errands",
    columns: ["opening_text"],
    act: "clear",
    lock: "locked",
    sql: "update errands set opening_text = null where owner_id = any($1::uuid[]) and opening_text is not null",
    why: "what their Agent was about to say, shown to them alone; one that was sent stays in the thread, where the other side reads it",
  },
  {
    table: "errand_reports",
    columns: ["text"],
    act: "clear",
    lock: "locked",
    sql: `update errand_reports p set text = '' from errands e
           where e.id = p.errand_id and case p.side when 'initiator' then e.owner_id else e.target_owner_id end = any($1::uuid[])`,
    why: "what their Agent told them of an errand; the other side's reports are the other owner's and stay",
  },
  {
    table: "errand_extensions",
    columns: ["held_text", "held_cited"],
    act: "clear",
    lock: "locked",
    sql: `update errand_extensions x set held_text = null, held_cited = null, held_run = null, hold_until = null from errands e
           where e.id = x.errand_id and e.owner_id = any($1::uuid[]) and x.held_text is not null`,
    why: "a supplement of theirs that was never sent",
  },
  {
    table: "errand_marks",
    columns: ["record"],
    act: "step",
    lock: "locked",
    why: "an ask's record holds the names they typed and those it was matched with (errands/askback.ts `forgetAsked`)",
  },
  { table: "errand_marks", columns: ["key"], act: "none", lock: "stays, because rows are found by it, and it is ids and codes", why: "ids and codes" },
  // ── Rows whose words the steps take
  { table: "agents", columns: ["persona", "owner_appellation"], act: "step", lock: "locked", why: "their Agents: cleared (step: Agents)" },
  { table: "agents", columns: ["field", "intro"], act: "step", lock: "stays, because it is what an Agent says of itself to everybody", why: "their Agents: cleared (step: Agents)" },
  { table: "agents", columns: ["provider_model", "site_model_id"], act: "step", lock: MODEL, why: "their Agents: cleared (step: Agents)" },
  { table: "messages", columns: ["body"], act: "step", lock: "locked", why: "in their own chats the content goes (step: own chats); what was said where others are stays theirs to read, and a notice there names 已注销用户 (step: names)" },
  { table: "messages", columns: ["mentions"], act: "step", lock: "stays, because it is who is called and where in the text, by numbers", why: "as the body" },
  { table: "messages", columns: ["client_fingerprint"], act: "step", lock: HASH, why: "as the body" },
  { table: "attachments", columns: ["name", "made", "preview"], act: "step", lock: "locked", why: "a file of their own chats goes, row and bytes (step: own chats); one sent where others are stays for them" },
  { table: "attachments", columns: ["blob_key", "original_key"], act: "step", lock: FILE_KEY, why: "as its name" },
  { table: "conversations", columns: ["title"], act: "step", lock: "locked", why: "of their own chats: cleared (step: own chats); a group others are in keeps its name" },
  { table: "conversations", columns: ["avatar_key"], act: "step", lock: FILE_KEY, why: "as its title" },
  { table: "principals", columns: ["display_name", "handle"], act: "step", lock: NAMES, why: "the tombstones (step: login)" },
  { table: "principals", columns: ["avatar_key"], act: "step", lock: FILE_KEY, why: "the tombstones (step: login)" },
  { table: "principals", columns: ["auth_user_id"], act: "step", lock: CODES, why: "the tombstones (step: login)" },
  { table: "errands", columns: ["owner_name", "initiator_name", "target_name", "target_owner_name"], act: "step", lock: NAMES, why: "become 已注销用户 (step: names)" },
  { table: "agent_hearsay", columns: ["speaker_name"], act: "step", lock: NAMES, why: "becomes 已注销用户 (step: names)" },
  { table: "external_waiting_notices", columns: ["text"], act: "step", lock: "locked", why: "another owner's notice of a message they left: their name in it becomes 已注销用户 (step: names)" },
  { table: "admin_operations", columns: ["receipt"], act: "step", lock: "locked", why: "keeps ids, loses names, handles and the e-mail (step: receipts)" },
  { table: "mail_outbox", columns: ["body", "html", "subject"], act: "step", lock: "locked", why: "their mails go (step: login); every other mail goes after 30 days" },
  { table: "mail_outbox", columns: ["recipient"], act: "step", lock: "stays, because it is the sign-in address", why: "as the mail" },
  { table: "mail_outbox", columns: ["last_error", "provider_id", "notice_key", "kind"], act: "step", lock: CODES, why: "as the mail" },
  { table: "user", columns: ["id", "name", "email", "image"], act: "step", lock: LOGIN, why: "the login goes (step: login)" },
  { table: "account", columns: ["id", "accountId", "providerId", "userId", "accessToken", "refreshToken", "idToken", "scope", "password"], act: "step", lock: "stays, because the password is a hash and the rest is ids and codes", why: "goes with the login" },
  { table: "session", columns: ["id", "token", "userId", "ipAddress", "userAgent"], act: "step", lock: LOGIN, why: "goes with the login" },
  { table: "verification", columns: ["id", "identifier", "value"], act: "step", lock: "stays, because a reset link in it is a hash (auth/reset-links.ts) and the rest is ids and codes", why: "their links go (step: login)" },
  { table: "provider_endpoints", columns: ["base_url"], act: "step", lock: MODEL, why: "goes with its provider (cascade)" },
  // ── Rows that go whole
  { table: "email_changes", columns: ["new_email", "old_email"], act: "whole", lock: "stays, because it is the sign-in address", why: "the address they changed to, and the one they left" },
  { table: "email_changes", columns: ["code_hash", "undo_link"], act: "whole", lock: HASH, why: "the code of a change, and the link that takes it back" },
  { table: "owner_notes", columns: ["text"], act: "whole", lock: "locked", why: "what their Agents remember of them, the vault included" },
  { table: "agent_notes", columns: ["text"], act: "whole", lock: "locked", why: "what an Agent remembers for itself" },
  { table: "agent_manners", columns: ["text"], act: "whole", lock: "locked", why: "how they want to be spoken to" },
  { table: "agent_self_lines", columns: ["text"], act: "whole", lock: "locked", why: "what an Agent says of itself, to its owner alone" },
  { table: "lesson_digests", columns: ["text"], act: "whole", lock: "locked", why: "what an Agent learned in a week" },
  { table: "memory_changes", columns: ["ops"], act: "whole", lock: "locked", why: "each change of a note, its words before and after" },
  { table: "conversation_summaries", columns: ["text", "items"], act: "whole", lock: "locked", why: "what an Agent keeps of a long conversation" },
  { table: "persona_proposals", columns: ["persona", "intro", "field", "appellation", "about", "kept_appellation", "not_kept"], act: "whole", lock: "locked", why: "a draft of what an Agent is, for its owner alone" },
  { table: "agent_appellations", columns: ["appellation"], act: "whole", lock: "locked", why: "what an Agent calls somebody" },
  { table: "contact_remarks", columns: ["remark"], act: "whole", lock: "locked", why: "what somebody calls a contact, for themselves alone" },
  { table: "friend_requests", columns: ["note"], act: "whole", lock: "locked", why: "what was written with a friend request, for the two of them alone" },
  { table: "tell_permits", columns: ["called", "matter", "words"], act: "whole", lock: "locked", why: "whom their Agents may tell what, in their words" },
  { table: "agent_timers", columns: ["what", "said"], act: "whole", lock: "locked", why: "what a timer is to do, in the words it was asked with" },
  { table: "agent_timers", columns: ["what_mac"], act: "whole", lock: HASH, why: "as its words" },
  { table: "agent_timers", columns: ["rule", "zone"], act: "whole", lock: "stays, because it is when the timer is due", why: "as its words" },
  { table: "agent_looks", columns: ["description"], act: "whole", lock: "locked", why: "what an Agent looks like, in words" },
  { table: "agent_looks", columns: ["full_key", "card_key"], act: "whole", lock: FILE_KEY, why: "as the description" },
  { table: "agent_first_looks", columns: ["points"], act: "whole", lock: CODES, why: "what the first picture was to cost" },
  { table: "whispers", columns: ["body"], act: "whole", lock: "locked", why: "what an Agent says to its owner alone" },
  { table: "image_generations", columns: ["subject"], act: "whole", lock: "locked", why: "what a picture was asked to show" },
  { table: "image_generations", columns: ["model", "price_version", "refusal_class"], act: "whole", lock: CODES, why: "as its subject" },
  { table: "external_desk_jobs", columns: ["command"], act: "whole", lock: "locked", why: "what they typed for the Agent on their own computer" },
  { table: "external_desk_jobs", columns: ["request_id", "login", "turn"], act: "whole", lock: CODES, why: "as the command" },
  { table: "external_desk_turns", columns: ["turn", "session", "request_id"], act: "whole", lock: CODES, why: "which turn of their computer's session this was" },
  { table: "external_desk_turns", columns: ["hash"], act: "whole", lock: HASH, why: "as the turn" },
  { table: "external_agents", columns: ["form_why", "doorbell", "schedule"], act: "whole", lock: CODES, why: "how an outside Agent is reached" },
  { table: "external_agents", columns: ["processor"], act: "whole", lock: MODEL, why: "who reads what the Agent reads: shown to everybody in a chat with it" },
  { table: "external_connections", columns: ["label", "machine"], act: "whole", lock: "stays, because it is what a computer or an app calls itself", why: "their computers" },
  { table: "external_connections", columns: ["public_key", "oauth_client", "client_version", "capabilities"], act: "whole", lock: CODES, why: "as above" },
  { table: "external_oauth_requests", columns: ["handle_hash", "client_id", "state", "code_challenge", "login", "code_hash"], act: "whole", lock: CODES, why: "one sign-in of an outside app" },
  { table: "external_pairings", columns: ["code", "claimed_key", "claimed_machine", "session_id", "claimed_products"], act: "whole", lock: "stays, because it is a code of ten minutes and what a computer calls itself", why: "one pairing" },
  { table: "external_sessions", columns: ["prefix_digest"], act: "whole", lock: HASH, why: "a session of an outside Agent" },
  { table: "external_tokens", columns: ["token_hash", "dpop_jkt"], act: "whole", lock: HASH, why: "an outside Agent's key" },
  { table: "providers", columns: ["name", "base_url", "models", "listing", "key_origins"], act: "whole", lock: MODEL, why: "their own model providers" },
  { table: "providers", columns: ["key_cipher", "key_last4"], act: "whole", lock: "stays, because it is locked already, with a key of its own (providers/crypto.ts), but for four letters to know it by", why: "their key" },
  { table: "accounts", columns: ["tier", "memory_model", "memory_language", "time_zone"], act: "whole", lock: "stays, because it is a setting", why: "their account" },
  { table: "push_devices", columns: ["session_id", "token", "app_version", "p256dh", "auth"], act: "whole", lock: CODES, why: "their phones and browsers" },
  { table: "operator_link_requests", columns: ["token_hash"], act: "whole", lock: HASH, why: "an operator's link to their account" },
  { table: "pending_invites", columns: ["code_hash"], act: "whole", lock: HASH, why: "the invitation they signed up with" },
  { table: "reserved_handles", columns: ["handle"], act: "whole", lock: NAMES, why: "the handles they gave up" },
  { table: "terms_acceptances", columns: ["terms_version", "privacy_version"], act: "whole", lock: CODES, why: "what they agreed to" },
  // ── Kept: another person's record, or for safety
  { table: "agent_hearsay", columns: ["text"], act: "keep", lock: "locked", why: "another Agent's memory of what they said in a group, as the message stays (the owner's ruling of 2026-12-16)" },
  { table: "agent_reports", columns: ["note"], act: "keep", lock: "locked", why: "a report stays, for safety" },
  { table: "look_reports", columns: ["note"], act: "keep", lock: "locked", why: "a report stays, for safety" },
  // ── Nobody's words
  {
    table: "agent_runs",
    columns: ["attachment_coverage", "claimed_by", "external_launch", "external_mark", "fetched", "group_cause", "model", "outcome_at_deadline", "prepared_by", "processor", "ratio_key", "site_price", "triggered_by"],
    act: "none",
    lock: CODES,
    why: "ids, codes, counts and the names of models and companies",
  },
  { table: "usage_records", columns: ["model"], act: "none", lock: MODEL, why: "a model's name" },
  { table: "balance_ledger", columns: ["note"], act: "none", lock: SITE, why: "an operator's word on a grant made at the command line" },
  { table: "agents", columns: ["kind"], act: "none", lock: CODES, why: "a code" },
  { table: "principals", columns: ["owner_kind"], act: "none", lock: CODES, why: "a code" },
  { table: "agent_groups", columns: ["causes"], act: "none", lock: CODES, why: "ids, codes and scores" },
  { table: "attachments", columns: ["mime", "original_mime"], act: "none", lock: FILE_KEY, why: "a type" },
  { table: "messages", columns: ["client_txn"], act: "none", lock: CODES, why: "a client's random key, or a run's id" },
  { table: "message_cards", columns: ["closed_why"], act: "none", lock: CODES, why: "a code" },
  { table: "card_answer_retries", columns: ["request_hash"], act: "none", lock: HASH, why: "a hash" },
  { table: "errand_deliveries", columns: ["code", "owed_key"], act: "none", lock: CODES, why: "codes and ids" },
  { table: "errand_notes", columns: ["note_version"], act: "none", lock: CODES, why: "a time" },
  { table: "lesson_digest_items", columns: ["version"], act: "none", lock: CODES, why: "a time (and the row goes with its digest)" },
  { table: "errand_obligations", columns: ["delivery_key"], act: "none", lock: CODES, why: "codes and ids" },
  { table: "invites", columns: ["code_hash"], act: "none", lock: HASH, why: "a hash" },
  { table: "invite_uses", columns: ["code_hash"], act: "none", lock: HASH, why: "a hash" },
  { table: "erased_handles", columns: ["hash"], act: "none", lock: HASH, why: "a hash" },
  { table: "pending_blobs", columns: ["key"], act: "none", lock: FILE_KEY, why: "a file's random key" },
  { table: "look_days", columns: ["scope"], act: "none", lock: CODES, why: "a daily counter: an owner's id or the site" },
  { table: "web_search_days", columns: ["scope"], act: "none", lock: CODES, why: "a daily counter: an owner's id or the site" },
  { table: "token_ratios", columns: ["key"], act: "none", lock: MODEL, why: "a provider's id and a model's name" },
  { table: "memory_stats", columns: ["name"], act: "none", lock: CODES, why: "a counter's name" },
  { table: "accounting_fresh_days", columns: ["time_zone"], act: "none", lock: SITE, why: "the site's zone" },
  { table: "admin_audit", columns: ["actor", "case_ref", "command", "fields", "hash", "outcome", "target_ids"], act: "none", lock: CODES, why: "ids, codes and numbers by its own checks (092)" },
  { table: "admin_checkpoints", columns: ["hash"], act: "none", lock: HASH, why: "a hash" },
  { table: "admin_operations", columns: ["command", "input_hash", "target"], act: "none", lock: CODES, why: "a code, a hash, an id" },
  { table: "operator_sessions", columns: ["session_id"], act: "none", lock: CODES, why: "an operator's session" },
  { table: "operators", columns: ["login_id", "name"], act: "none", lock: SITE, why: "an operator, not a person" },
  { table: "security_log", columns: ["code", "ip"], act: "none", lock: SITE, why: "the back office's own log, 30 days" },
  { table: "site_connections", columns: ["base_url", "key_origins", "listing", "name", "slot", "variable", "vendor"], act: "none", lock: SITE, why: "the site's own vendors" },
  { table: "site_secrets", columns: ["last4", "name", "sealed"], act: "none", lock: SITE, why: "the site's own keys" },
  { table: "site_settings", columns: ["name", "value"], act: "none", lock: SITE, why: "the site's own numbers" },
  { table: "site_switches", columns: ["banner"], act: "none", lock: SITE, why: "the site's own notice" },
  { table: "site_versions", columns: ["body"], act: "none", lock: SITE, why: "the site's own models (the note under ERASURE_PLAN)" },
  { table: "text_keys", columns: ["known"], act: "none", lock: SITE, why: "one word everybody may know, locked with each key" },
  { table: "text_keys", columns: ["files_after"], act: "none", lock: FILE_KEY, why: "the last file the locking looked at" },
  { table: "words_found_open", columns: ["place"], act: "none", lock: SITE, why: "a column's name" },
  { table: "pgmigrations", columns: ["name"], act: "none", lock: SITE, why: "a migration's name" },
];

/** The locked columns as `table.column`: what migration 177 indexes, the job (job.ts) looks at, and the door locks on the way in. */
export const LOCKED_COLUMNS: readonly string[] = WORDS_PLAN.flatMap((e) => (e.lock === "locked" ? e.columns.map((c) => `${e.table}.${c}`) : []));

/** Those of them that hold JSON: its shape stays and its strings are locked (lock.ts `sealBody`). tests/words-list.test.ts asks the schema. */
export const JSON_WORDS: ReadonlySet<string> = new Set([
  "agent_runs.timed",
  "errand_extensions.held_cited",
  "messages.body",
  "attachments.made",
  "attachments.preview",
  "admin_operations.receipt",
  "memory_changes.ops",
  "conversation_summaries.items",
  "persona_proposals.about",
  "persona_proposals.not_kept",
  "whispers.body",
]);

const byTable = new Map<string, Set<string>>();
for (const place of LOCKED_COLUMNS) {
  const [table, column] = place.split(".") as [string, string];
  byTable.set(table, (byTable.get(table) ?? new Set()).add(column));
}
/** The locked columns of a table; undefined when it has none. */
export const lockedIn = (table: string): ReadonlySet<string> | undefined => byTable.get(table);
export const isLockedColumn = (table: string, column: string): boolean => byTable.get(table)?.has(column) === true;

/** The `clear` entries of `WORDS_PLAN`, as statements on `$1` (the person's id and their Agents'). */
export const wordsStatements = (): string[] => WORDS_PLAN.flatMap((e) => (e.sql === undefined ? [] : [e.sql]));
