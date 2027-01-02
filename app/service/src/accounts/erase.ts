import { randomBytes } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import { announceEnded, leaveGroupsOfDeleted } from "../agents/group-leave.ts";
import type { DbAgentPort } from "../agents/port-impl.ts";
import { interruptRuns } from "../agents/runs.ts";
import { lockAgent, setAgentState } from "../agents/store.ts";
import { ERASURE_LIST_KEY, isMissingBlob, type BlobStore } from "../attachments/blob.ts";
import { holdBlob } from "../attachments/pending.ts";
import { accountErasedMail } from "../auth/mail-copy.ts";
import { mailPolicy, sendMail, type MailPolicy } from "../auth/mailer.ts";
import type { Config } from "../config.ts";
import type { ConversationEvents } from "../conversations/events.ts";
import { removeMember } from "../conversations/groups.ts";
import { renameInNotices } from "../conversations/system.ts";
import type { Db, Tx } from "../db.ts";
import { WAITING_COPY } from "../agents/external/waiting.ts";
import { forgetAsked } from "../errands/askback.ts";
import { discardPendingOf } from "../memory/apply.ts";
import { forgetSelf } from "../memory/self.ts";
import { leaveAgentGroups, lockGroupsForDeletion } from "../social/agent-groups.ts";
import { endFriendshipsOfAgent } from "../social/friendships.ts";
import { forgetSpeakers, type NoticeChanged } from "../memory/heard-notices.ts";
import { pollsNaming } from "../messages/polls.ts";
import { handleHash } from "../principals/store.ts";
import { expireOfAgent } from "../whispers/store.ts";
import { didOpen, givenUp } from "../words/lock.ts";
import { wordsStatements } from "../words/plan.ts";
import { DELETION_GRACE_DAYS } from "./withdraw.ts";

/**
 * Erasing an account for good (docs/design/2026-12-16-public-trial-readiness.md, "Deleting an account"): 14 days after its person asked
 * (accounts/deletion.ts), or again for an id on the erasure list after a backup was restored (`erasures`, migration 118).
 *
 * The person's `principals` row, and each of their Agents', stays as a TOMBSTONE: 「已注销用户」, no avatar, no login, a random handle; the
 * names they held are nobody's ever again (only their hashes are kept, `erased_handles`). What others can still read references it — the messages they or their Agents wrote where other
 * people are, the errands and pair chats with another owner — and so do the site's own records of cost and points (`usage_records`,
 * `balance_ledger`), the reports made against them and the audit. Everything only they could see goes: their login and sessions, their
 * e-mail and personal mail, settings and balance, their Agents' personas, memory, vault, looks and pictures, the content of every
 * conversation only they and their Agents were in (notices included), provider keys, push tokens, friends, requests, blocks, remarks,
 * external connections; the back office's receipts keep their ids but not their handles, names or e-mail.
 *
 * `ERASURE_PLAN` says, for EVERY column that names a principal — each foreign key to `principals`, to the login (`"user"`) and to `agents`,
 * and each column that holds a principal's id without one — what happens to its rows. tests/account-deletion.test.ts reads the schema
 * and fails when a column is not in it: a new table that names a person must decide here before it can ship. `WORDS_PLAN` (words/plan.ts) decides, the same
 * way, every column that can hold somebody's words.
 */

/** What becomes of the rows a column names the person (or one of their Agents) in. */
export type ErasureAct =
  /** The rows go (`delete … where column = any(the ids)`), in the plan's order. */
  | "delete"
  /** The column is set null on those rows; the rows stay. */
  | "null"
  /** The rows stay and keep naming the tombstone. */
  | "keep"
  /** Handled by one of the erasure's own steps (named in `why`). */
  | "step";

export interface ErasureEntry {
  /** `table.column`, as the schema spells them. */
  column: string;
  act: ErasureAct;
  /** Why, as two people would expect it. */
  why: string;
}

const OWN = "only they could see it";
const COUNTER = "a daily counter of theirs";

/**
 * The plan. Order matters for `delete` and `null` (they run in this order, after the steps that come first in `eraseRows`); `keep` and
 * `step` entries are where they are for the reader.
 */
export const ERASURE_PLAN: readonly ErasureEntry[] = [
  // ── Foreign keys to principals
  { column: "access_bars.other_id", act: "delete", why: "a bar about them" },
  { column: "access_bars.setter_id", act: "delete", why: "a bar they set" },
  { column: "accounts.principal_id", act: "delete", why: "their settings, balance and time zone: the points go with the account" },
  { column: "agent_appellations.principal_id", act: "delete", why: "what Agents called them" },
  { column: "agent_contact_picks.agent_id", act: "delete", why: OWN },
  { column: "agent_contact_picks.person_id", act: "delete", why: OWN },
  { column: "agent_contacts.agent_id", act: "delete", why: "their Agents' contacts" },
  { column: "agent_contacts.person_id", act: "delete", why: "contacts with them" },
  { column: "agent_contacts.subject_id", act: "delete", why: "contacts with them" },
  { column: "agent_contacts.barred_by", act: "null", why: "another person's contact stays; who barred it is forgotten" },
  { column: "agent_conversations.agent_id", act: "keep", why: "their own chats with their Agents stay as empty shells (usage rows reference their runs); the content goes (step: own chats)" },
  { column: "agent_conversations.owner_id", act: "keep", why: "as above" },
  { column: "agent_first_looks.agent_id", act: "delete", why: OWN },
  { column: "agent_friendships.asked_by", act: "keep", why: "a friend chat stays readable for the other owner; the friendship ended with the Agent (step: Agents)" },
  { column: "agent_friendships.asked_by_person", act: "keep", why: "as above" },
  { column: "agent_friendships.ended_by", act: "keep", why: "as above" },
  { column: "agent_friendships.hi_id", act: "keep", why: "as above" },
  { column: "agent_friendships.lo_id", act: "keep", why: "as above" },
  { column: "agent_friendships.owed_by", act: "keep", why: "as above" },
  { column: "agent_group_state.agent_id", act: "delete", why: OWN },
  { column: "agent_heard.agent_id", act: "delete", why: "which recordings their Agents were already given with an answer" },
  { column: "agent_hearsay.agent_id", act: "delete", why: "their Agents' memory of what others said" },
  { column: "agent_hearsay.speaker_id", act: "step", why: "another Agent's memory of what they said in a group stays, as the message does; the name in it becomes 已注销用户 (step: names)" },
  { column: "agent_looks.agent_id", act: "delete", why: "their Agents' looks; the files are held for the blob sweep first (step: files)" },
  { column: "agent_manners.agent_id", act: "delete", why: "how they like their Agents to speak to them (their lines go with them)" },
  { column: "agent_notes.agent_id", act: "delete", why: "their Agents' memory" },
  { column: "agent_reports.agent_id", act: "keep", why: "a report against their Agent stays, for safety" },
  { column: "agent_reports.reporter_id", act: "keep", why: "a report they made stays: the reported Agent is someone else's" },
  { column: "agent_reports.person_id", act: "keep", why: "a report against them (as a person, or of a message they wrote) stays, for safety" },
  { column: "agent_self_lines.agent_id", act: "delete", why: "what their Agents say of themselves, to them alone" },
  { column: "agent_runs.agent_id", act: "keep", why: "the reply records usage rows hang on; what they carried of notes and words is cleared (`WORDS_PLAN`)" },
  { column: "agent_runs.caller_id", act: "keep", why: "a reply of someone else's Agent they asked for: the other owner's record" },
  { column: "agent_runs.owner_id", act: "keep", why: "as agent_runs.agent_id" },
  { column: "agent_timers.agent_id", act: "delete", why: "what they asked their Agents to do at a set time, their words with it (the replies it made stay as messages)" },
  { column: "agent_timers.owner_id", act: "delete", why: "as above" },
  { column: "agents.kind", act: "step", why: "their Agents: deleted, persona, profile and model cleared (step: Agents)" },
  { column: "agents.principal_id", act: "step", why: "as agents.kind" },
  { column: "allowance_reminders.owner_id", act: "delete", why: OWN },
  { column: "attachment_expiries.uploader_id", act: "delete", why: OWN },
  { column: "attachments.uploader_id", act: "step", why: "a file in their own chats goes, with its blob; one sent where others are stays for them (step: own chats)" },
  { column: "balance_ledger.owner_id", act: "keep", why: "the points history: amounts and reasons, naming nobody but the tombstone" },
  { column: "blocks.blocked_id", act: "delete", why: "a block of someone who is gone" },
  { column: "blocks.blocker_id", act: "delete", why: "their blocks" },
  { column: "call_refusals.agent_id", act: "delete", why: OWN },
  { column: "call_refusals.sender_id", act: "delete", why: OWN },
  { column: "contact_remarks.owner_id", act: "delete", why: "the remark names they gave" },
  { column: "contact_remarks.target_id", act: "delete", why: "remark names others gave them: they would show instead of 已注销用户" },
  { column: "conversations.creator_id", act: "keep", why: "a group they made passes to the earliest person left when they leave it (step: groups); a direct chat keeps its maker" },
  { column: "deferred_calls.agent_id", act: "delete", why: COUNTER },
  { column: "deferred_calls.caller_id", act: "delete", why: COUNTER },
  { column: "deferred_calls.owner_id", act: "delete", why: COUNTER },
  { column: "demo_principals.principal_id", act: "delete", why: OWN },
  { column: "direct_pairs.a_id", act: "keep", why: "a direct chat stays readable for the other person" },
  { column: "direct_pairs.b_id", act: "keep", why: "as above" },
  { column: "email_changes.principal_id", act: "delete", why: "a change of their sign-in e-mail, and the address they left" },
  { column: "errand_deliveries.agent_id", act: "keep", why: "an errand with another owner is theirs too" },
  { column: "errand_deliveries.owner_id", act: "keep", why: "as above" },
  { column: "errand_instructions.matched_id", act: "keep", why: "as above" },
  { column: "errand_judge_usage.owner_id", act: "delete", why: COUNTER },
  { column: "errands.ended_by", act: "keep", why: "an errand with another owner is theirs too; the names stored in it become 已注销用户 (step: names)" },
  { column: "errands.initiator_id", act: "keep", why: "as above" },
  { column: "errands.owner_id", act: "keep", why: "as above" },
  { column: "errands.target_id", act: "keep", why: "as above" },
  { column: "errands.target_owner_id", act: "keep", why: "as above" },
  { column: "external_agents.agent_id", act: "delete", why: "their external Agents: the connection is revoked" },
  { column: "external_connections.owner_id", act: "delete", why: "their computers' connections" },
  { column: "external_desk_jobs.agent_id", act: "delete", why: OWN },
  { column: "external_desk_jobs.owner_id", act: "delete", why: OWN },
  { column: "external_desk_turns.agent_id", act: "delete", why: OWN },
  { column: "external_notices_due.agent_id", act: "delete", why: OWN },
  { column: "external_notices_due.owner_id", act: "delete", why: OWN },
  { column: "external_oauth_requests.agent_id", act: "delete", why: "an assistant's sign-in they were answering: its code opens nothing" },
  { column: "external_oauth_requests.owner_id", act: "delete", why: "as above" },
  { column: "external_pairings.agent_id", act: "delete", why: OWN },
  { column: "external_pairings.owner_id", act: "delete", why: OWN },
  { column: "external_releases.agent_id", act: "delete", why: OWN },
  { column: "external_releases.owner_id", act: "delete", why: OWN },
  { column: "external_sessions.agent_id", act: "delete", why: OWN },
  { column: "external_tokens.agent_id", act: "delete", why: "the connector's keys: void" },
  { column: "external_tokens.owner_id", act: "delete", why: "as above" },
  { column: "external_waiting.agent_id", act: "delete", why: "messages left for their external Agents" },
  { column: "external_waiting.owner_id", act: "delete", why: "as above" },
  { column: "external_waiting_notices.agent_id", act: "delete", why: OWN },
  { column: "external_waiting_notices.owner_id", act: "delete", why: OWN },
  { column: "free_usage.owner_id", act: "delete", why: COUNTER },
  { column: "friend_judge_usage.owner_id", act: "delete", why: COUNTER },
  { column: "friend_requests.from_id", act: "delete", why: "requests to or from someone who is gone" },
  { column: "friend_requests.to_id", act: "delete", why: "as above" },
  { column: "friendships.a_id", act: "delete", why: "they leave every friends list" },
  { column: "friendships.b_id", act: "delete", why: "as above" },
  { column: "hearsay_mutes.owner_id", act: "delete", why: OWN },
  { column: "hearsay_mutes.speaker_id", act: "delete", why: "a mute of someone who is gone" },
  { column: "image_generations.agent_id", act: "delete", why: "the record of pictures their Agents drew (a request's first words); a picture posted where others are stays as its message" },
  { column: "image_generations.owner_id", act: "delete", why: "as above" },
  { column: "image_generations.requester_id", act: "delete", why: "as above" },
  { column: "invite_uses.principal_id", act: "null", why: "an invite's count of uses stays; who used it is forgotten" },
  { column: "invites.used_by", act: "null", why: "as above" },
  { column: "lesson_digests.agent_id", act: "delete", why: "their Agents' memory" },
  { column: "lesson_digests.owner_id", act: "delete", why: "as above" },
  { column: "look_reports.agent_id", act: "keep", why: "a report against their Agent's look stays, for safety (its picture went with the look)" },
  { column: "look_reports.reporter_id", act: "keep", why: "a report they made stays" },
  { column: "memberships.principal_id", act: "step", why: "they and their Agents leave every group, with the usual notice (step: groups); a direct, pair or errand chat keeps their stay so the other side reads on" },
  { column: "memory_catchups.agent_id", act: "delete", why: "their Agents' memory" },
  { column: "memory_changes.agent_id", act: "delete", why: "as above" },
  { column: "memory_changes.owner_id", act: "delete", why: "as above" },
  { column: "memory_flags.agent_id", act: "delete", why: "as above" },
  { column: "memory_judge_usage.owner_id", act: "delete", why: COUNTER },
  { column: "memory_review_state.agent_id", act: "delete", why: "their Agents' memory" },
  { column: "memory_usage.owner_id", act: "delete", why: COUNTER },
  { column: "card_answers.person_id", act: "keep", why: "group answers stay on the tombstone and display its current name" },
  { column: "message_cards.agent_id", act: "keep", why: "the maker of a group question remains on its tombstone, as for messages.sender_id" },
  { column: "message_cards.asked_id", act: "keep", why: "the addressee of a group question stays on the tombstone. Erasing an own chat removes its cards" },
  { column: "messages.sender_id", act: "keep", why: "a message where others are stays readable for them, from 已注销用户; in their own chats the content goes (step: own chats)" },
  { column: "note_uses.agent_id", act: "delete", why: "their Agents' memory" },
  { column: "operator_link_requests.principal_id", act: "delete", why: "an operator's link to their account" },
  { column: "operators.linked_principal_id", act: "step", why: "an operator's own account link goes, with its confirmation (step: link); the operator stays" },
  { column: "owner_notes.owner_id", act: "delete", why: "their notes, the vault included" },
  { column: "pending_invites.principal_id", act: "delete", why: OWN },
  { column: "persona_proposals.agent_id", act: "delete", why: "their Agents' persona" },
  { column: "principals.auth_user_id", act: "step", why: "the login goes: the e-mail is free for a new account (step: login)" },
  { column: "principals.owner_id", act: "keep", why: "their Agents' tombstones name theirs" },
  { column: "principals.owner_kind", act: "keep", why: "as above" },
  { column: "providers.owner_id", act: "delete", why: "their provider keys (after their Agents let go of them, step: Agents)" },
  { column: "push_devices.principal_id", act: "delete", why: "their phones' push tokens and their browsers' push addresses" },
  { column: "reserved_handles.principal_id", act: "delete", why: "the handles they gave up are never free again: kept only as hashes (step: handles), as their own is" },
  { column: "social_pairs.a_id", act: "keep", why: "a chat between a person and an Agent stays readable for the other side" },
  { column: "social_pairs.b_id", act: "keep", why: "as above" },
  { column: "tell_permits.owner_id", act: "delete", why: "what they said about whom their Agents may tell what, in their words" },
  { column: "tell_permits.person_id", act: "delete", why: "what others allowed them to be told: there is nobody left to tell" },
  { column: "terms_acceptances.principal_id", act: "delete", why: "what they agreed to: no account, no contract" },
  { column: "usage_records.agent_id", act: "keep", why: "the site's record of what it paid for: model, tokens, cost, naming the tombstone" },
  { column: "usage_records.owner_id", act: "keep", why: "as above" },
  { column: "whispers.owner_id", act: "delete", why: OWN },
  // ── Foreign keys to an Agent's own row (`agents`): what an Agent's deletion would have cascaded into
  { column: "agent_appellations.agent_id", act: "delete", why: "what their Agents called people" },
  { column: "conversation_summaries.agent_id", act: "delete", why: "their Agents' summaries" },
  { column: "conversation_summary_attempts.agent_id", act: "delete", why: "as above" },
  { column: "whispers.agent_id", act: "delete", why: OWN },
  // ── Foreign keys to the login (`"user"`): it is deleted (step: login), and these go with it
  { column: "account.userId", act: "step", why: "the password goes with the login" },
  { column: "session.userId", act: "step", why: "every session goes with the login" },
  // ── Columns that hold a principal's id with no foreign key
  { column: "admin_audit.target_ids", act: "keep", why: "the operators' audit: ids, never content; insert-only" },
  { column: "agent_friendships.turn_agent", act: "keep", why: "as agent_friendships" },
  { column: "agent_runs.asker_ids", act: "keep", why: "who asked another owner's reply: that owner's record" },
  { column: "agent_runs.held_back_by", act: "keep", why: "as above" },
  { column: "allowance_reminders.agent_id", act: "keep", why: "goes with its owner's rows (allowance_reminders.owner_id)" },
  { column: "deferred_calls.asker_ids", act: "keep", why: "a call waiting for someone else's Agent: that owner's" },
  { column: "erasures.principal_id", act: "step", why: "the erasure list: their id is added, to erase again after a restore" },
  { column: "external_deferred_asks.authorised_by", act: "keep", why: "goes with its call" },
  { column: "external_run_asks.authorised_by", act: "keep", why: "goes with its run" },
  { column: "external_run_asks.caller_id", act: "keep", why: "as above" },
  { column: "external_waiting.askers", act: "keep", why: "a message waiting for someone else's external Agent" },
  { column: "external_waiting.caller_id", act: "keep", why: "as above" },
  { column: "external_waiting_notices.sender_id", act: "keep", why: "as above" },
  { column: "security_log.operator_id", act: "keep", why: "an operator, not a person" },
  // (Not a column, so not in the plan: 模型与功能's versions (`site_versions.body`, migration 155) name a person only as the `me` of a model
  // offered to the operator alone — the operator's own linked account. Kept, as the audit keeps its ids: an id, never content, in an
  // append-only history; after an erasure such a model is offered to nobody new. `site_connections` names nobody.)
];

/** The name every tombstone shows. */
export const ERASED_NAME = "已注销用户";

/** A handle nobody chose: `x` and 23 random letters and digits (a person's shape, 3–24 of a-z0-9_). */
function tombstoneHandle(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  return `x${[...randomBytes(23)].map((b) => alphabet[b % alphabet.length]).join("")}`;
}

/** What the erasure needs of the app. */
export interface EraseDeps {
  db: Db;
  /** The file store: the erasure list's copy outside the database lives there (`recordErasure`). */
  blobs: BlobStore;
  conversations: ConversationEvents;
  log: Pick<FastifyBaseLogger, "error" | "info" | "warn">;
  config: Pick<Config, "errands" | "mailMode" | "mailPerAddressHour">;
  /** A memory notice whose lines changed, sent again to its owner's open pages (sync/hub.ts `pushNoticeAgain`). Absent: nobody now. */
  noticeAgain?: (conversationId: string, ownerId: string, seq: number) => void;
  /** The reply worker's port, to announce what an Agent's leaving ended (none: nothing is at work, the request stopped it all). */
  runs?: Pick<DbAgentPort, "interruptRuns" | "announce" | "consumeIdle"> | null;
}

/**
 * Step "Agents", for one Agent not yet deleted: what `DELETE /api/agents/:id` does in its transaction (agents/routes.ts), in its lock order —
 * the Agent groups it is in, the Agent, its friendships, the groups' stays, its runs, its pending memory cards, its appellations, its open
 * whispers — then, with nobody to answer, what the route's answer would have announced is published here.
 */
async function retireAgent(deps: EraseDeps, ownerId: string, agentId: string): Promise<void> {
  const done = await deps.db.tx(async (t) => {
    const leaving = { ownerId, agentId };
    const groupIds = await lockGroupsForDeletion(t, leaving);
    const agent = await lockAgent(t, agentId);
    if (agent.deleted) return null;
    // (The look's files are held for the blob sweep by `dropLook`, which deletes them: nothing to discard after commit.)
    await setAgentState(t, agent, { deleted: true }, []);
    const friends = await endFriendshipsOfAgent(t, agentId);
    const groups = await leaveAgentGroups(t, leaving, groupIds);
    const interrupted = await interruptRuns(t, agent, "agent_deleted", deps.config);
    await discardPendingOf(t, ownerId, agentId);
    await t.query("delete from agent_appellations where agent_id = $1", [agentId]);
    await forgetSelf(t, agentId);
    await expireOfAgent(t, agentId);
    return { friends, groups, interrupted };
  });
  if (!done) return;
  if (deps.runs) await announceEnded(deps.runs, { cancelled: done.interrupted.cancelled, running: done.interrupted.running }).catch(() => {});
  for (const change of done.groups) {
    if (deps.runs) await announceEnded(deps.runs, change).catch(() => {});
    deps.conversations.publish(change, deps.log);
  }
  if (done.friends.ended > 0) {
    deps.conversations.publish({ messages: [], conversations: done.friends.chats.map((c) => ({ conversationId: c.conversationId, principalIds: c.ownerIds })) }, deps.log);
  }
  await leaveGroupsOfDeleted({ db: deps.db, conversations: deps.conversations, log: deps.log }, agentId);
}

/** Step "groups": the person leaves every group they still speak in, a transaction a group (the leave route's own path). */
async function leaveGroups(deps: EraseDeps, personId: string): Promise<void> {
  const { rows } = await deps.db.query<{ id: string }>(
    `select c.id from memberships m join conversations c on c.id = m.conversation_id
      where m.principal_id = $1 and m.left_seq is null and m.role = 'speaker' and c.closed_at is null
        and (c.type = 'group' or (c.type = 'agent_social' and exists (select 1 from agent_groups g where g.conversation_id = c.id)))
      order by c.id`,
    [personId],
  );
  for (const { id } of rows) {
    try {
      const left = await deps.db.tx((t) => removeMember(t, id, personId, { keepAgents: false, agentGroups: true }));
      if (deps.runs) await announceEnded(deps.runs, left.ended).catch(() => {});
      deps.conversations.publish(left.change, deps.log);
    } catch (err) {
      deps.log.error({ err, code: "erase_leave_group", conversationId: id }, "an erased person could not leave a group; the next sweep tries again");
    }
  }
}

/** The `delete` and `null` entries of the plan, as statements on `$1` (the person's id and their Agents'). */
export function planStatements(): string[] {
  return ERASURE_PLAN.flatMap(({ column, act }) => {
    const [table, col] = column.split(".") as [string, string];
    const c = `"${col}"`;
    if (act === "delete") return [`delete from ${table} where ${c} = any($1::uuid[])`];
    if (act === "null") return [`update ${table} set ${c} = null where ${c} = any($1::uuid[])`];
    return [];
  });
}

/**
 * The erasure's one transaction for `personId` (their Agents retired and their groups left already): everything the plan says goes, the
 * content of their own chats, the login, the tombstones, the erasure list, and every file held for the blob sweep. Idempotent: run again
 * (after a restore) it erases what came back. `tell`: the person is written one last time. Returns how many files were held.
 */
async function eraseRows(t: Tx, personId: string, tell: MailPolicy | null): Promise<{ erased: boolean; files: number; notices: NoticeChanged[] }> {
  if (!(await stillDue(t, personId))) return { erased: false, files: 0, notices: [] };
  const person = await t.query<{ auth_user_id: string | null; avatar_key: string | null }>(
    "select auth_user_id, avatar_key from principals where id = $1 and kind = 'human' for update",
    [personId],
  );
  const row = person.rows[0];
  if (!row) return { erased: false, files: 0, notices: [] };
  const agents = (await t.query<{ id: string; avatar_key: string | null }>("select id, avatar_key from principals where owner_id = $1 order by id", [personId])).rows;
  const agentIds = agents.map((a) => a.id);
  const ids = [personId, ...agentIds];
  const files = new Set<string>();
  for (const k of [row.avatar_key, ...agents.map((a) => a.avatar_key)]) if (k) files.add(k);

  // Step "Agents" (what is left of their rows): persona, profile, model (so their providers can go), the look's files.
  for (const l of (await t.query<{ full_key: string | null; card_key: string | null }>("select full_key, card_key from agent_looks where agent_id = any($1::uuid[])", [agentIds])).rows) {
    if (l.full_key) files.add(l.full_key);
    if (l.card_key) files.add(l.card_key);
  }
  await t.query(
    `update agents set deleted_at = coalesce(deleted_at, now()), persona = '', intro = '', field = '', owner_appellation = null,
            model_source = null, site_model_id = null, provider_id = null, provider_model = null
      where principal_id = any($1::uuid[])`,
    [agentIds],
  );

  // Step "own chats": every conversation only they and their Agents were ever in — their chats with their own Agents, a group of their
  // Agents alone — which only they could see. The files go (with their blobs, and a group's picture); each message keeps its place (its
  // number, its run, an errand's report that points at it) but nothing of what it said, the notices included (a memory notice carries
  // the vault's own lines).
  const own = (await t.query<{ id: string }>(
    `select ac.conversation_id as id from agent_conversations ac where ac.owner_id = $1
     union
     select m.conversation_id from memberships m where m.principal_id = any($2::uuid[])
        and not exists (select 1 from memberships o where o.conversation_id = m.conversation_id and o.principal_id <> all($2::uuid[]))`,
    [personId, ids],
  )).rows.map((r) => r.id);
  await t.query("select 1 from attachments where conversation_id = any($1::uuid[]) order by id for update", [own]); // (in a forward's order, as messages/removed.ts)
  const gone = await t.query<{ blob_key: string | null; original_key: string | null }>(
    "delete from attachments where conversation_id = any($1::uuid[]) returning blob_key, original_key",
    [own],
  );
  for (const a of gone.rows) for (const k of [a.blob_key, a.original_key]) if (k) files.add(k);
  for (const c of (await t.query<{ avatar_key: string }>("select avatar_key from conversations where id = any($1::uuid[]) and avatar_key is not null", [own])).rows) files.add(c.avatar_key);
  await t.query(
    `update messages set body = '{"erased": true}'::jsonb, mentions = null, client_fingerprint = null where conversation_id = any($1::uuid[])`,
    [own],
  );
  await t.query("update conversations set closed_at = coalesce(closed_at, now()), avatar_key = null, title = null where id = any($1::uuid[])", [own]);

  // Step "runs", and every other row that stays as a shell: the words it held go (the rows stay: usage rows hang on the runs, and an
  // errand is its other owner's record too).
  for (const sql of wordsStatements()) await t.query(sql, [ids]);
  await forgetAsked(t, own, ids);

  // Step "link": a back-office operator whose personal account this is keeps their operator account; the link and its confirmation go
  // together (091's check: no confirmation without an account).
  await t.query("update operators set linked_principal_id = null, link_confirmed_at = null where linked_principal_id = any($1::uuid[])", [ids]);

  // Step "handles": nobody may ever take a name they held — their handle now and every one they gave up — and the names themselves go:
  // only their hashes stay (`erased_handles`; principals/store.ts `handleFree` refuses them). Before the plan's delete of reserved_handles.
  const held = await t.query<{ handle: string }>(
    "select handle::text as handle from principals where id = $1 union select handle::text from reserved_handles where principal_id = $1",
    [personId],
  );
  for (const { handle } of held.rows) await t.query("insert into erased_handles (hash) values ($1) on conflict (hash) do nothing", [handleHash(handle)]);

  // Step "receipts": the back office's receipts keep the ids they name, never the person's handle, an Agent's, a name or the e-mail.
  await scrubReceipts(t, personId, ids, row.auth_user_id);

  // The plan's deletes and clears, in order.
  for (const sql of planStatements()) await t.query(sql, [ids]);

  // Step "names": where another person's record keeps their name as text — the hearsay entries, and what links to them in other owners'
  // memory: the changes' operations and the notices' lines (memory/heard-notices.ts).
  await t.query("update agent_hearsay set speaker_name = $2 where speaker_id = any($1::uuid[])", [ids, ERASED_NAME]);
  const notices = await forgetSpeakers(t, ids, ERASED_NAME);
  await t.query("update errands set owner_name = $2 where owner_id = any($1::uuid[]) and owner_name is not null", [ids, ERASED_NAME]);
  await t.query("update errands set target_owner_name = $2 where target_owner_id = any($1::uuid[]) and target_owner_name is not null", [ids, ERASED_NAME]);
  await t.query("update errands set initiator_name = $2 where initiator_id = any($1::uuid[]) and initiator_name is not null", [ids, ERASED_NAME]);
  await t.query("update errands set target_name = $2 where target_id = any($1::uuid[]) and target_name is not null", [ids, ERASED_NAME]);
  // (Another owner's 留言 notice names who left it. It is said anew: where a name in it ends cannot be told from its letters. The group it
  // was in is named while the Agent is there, as in agents/external/waiting.ts `noticeOf`. The fold line, which is not pushed, names nobody.)
  const left = await t.query<{ id: string; agent: string; place: string | null }>(
    `select n.id, p.display_name as agent,
            (select cv.title from conversations cv join memberships m on m.conversation_id = cv.id and m.principal_id = n.agent_id and m.left_seq is null
              where cv.id = n.conversation_id and cv.type = 'group') as place
       from external_waiting_notices n join principals p on p.id = n.agent_id where n.sender_id = any($1::uuid[]) and n.pushed for update of n`,
    [ids],
  );
  for (const { id, agent, place } of left.rows) {
    const text = place !== null && didOpen(place) ? WAITING_COPY.noticeGroup(ERASED_NAME, place, agent) : WAITING_COPY.notice(ERASED_NAME, agent);
    await t.query("update external_waiting_notices set text = $2 where id = $1", [id, text]);
  }

  // Step "login": the e-mail, its mails and links, the sessions and the password go; the address can make a new account.
  if (row.auth_user_id) {
    const user = await t.query<{ email: string }>(`select email from "user" where id = $1`, [row.auth_user_id]);
    const email = user.rows[0]?.email ?? null;
    // An operator can share this address. Their action notices and daily alert keys belong to the site.
    if (email !== null) await t.query("delete from mail_outbox where lower(recipient) = lower($1) and kind not in ('site_alert', 'operator_action')", [email]);
    await t.query("delete from verification where value = $1 or identifier = $2", [row.auth_user_id, email ?? ""]);
    // (Erased in the same statement: a person without a login must be an erased one, `principals_person_login`.)
    await t.query("update principals set auth_user_id = null, erased_at = coalesce(erased_at, now()) where id = $1", [personId]);
    await t.query(`delete from "user" where id = $1`, [row.auth_user_id]);
    // The one mail that outlives them, as the person asked for the deletion and is owed the word that it is done. Its address goes once it
    // has left, or after three days (auth/mailer.ts `forgetErasedRecipient`).
    if (email !== null && tell !== null) {
      const mail = accountErasedMail();
      await sendMail(t, "account_erased", email, mail.subject, mail.body, tell, mail.html);
    }
  }

  // The tombstones. Their Agents' names go like their own: 已注销用户, and a random name part in place of the one they chose.
  for (const id of agentIds) {
    await t.query("update principals set display_name = $2, handle = $3, avatar_key = null, avatar_version = avatar_version + 1 where id = $1", [id, ERASED_NAME, tombstoneHandle()]);
  }
  await t.query(
    `update principals set display_name = $2, handle = $3, avatar_key = null, avatar_version = avatar_version + 1, handle_changed_at = null,
            erased_at = coalesce(erased_at, now())
      where id = $1`,
    [personId, ERASED_NAME, tombstoneHandle()],
  );
  await t.query("insert into erasures (principal_id) values ($1) on conflict (principal_id) do nothing", [personId]);
  // Step "names", what is made of the principals' names: the notices of the conversations others still read, now that these are tombstones.
  await renameInNotices(t, ids);

  // Step "files": every file of theirs held for the blob sweep, which deletes what nothing references any more (attachments/pending.ts).
  for (const key of files) await holdBlob(t, key);
  return { erased: true, files: files.size, notices };
}

/**
 * Whether `personId` is to be erased now, read under their row's lock (taken here, in the caller's transaction): a person not erased whose
 * request's 14 days are over, or whose id is on the erasure list. The review of 2026-12-16: a sweep picks its people, then acts; what it
 * acts on is decided again here, right before. (A sign-in after the 14 days no longer withdraws a request: auth/auth.ts.)
 */
async function stillDue(t: Tx, personId: string): Promise<boolean> {
  const { rows } = await t.query<{ due: boolean }>(
    `select p.erased_at is null and (p.deletion_requested_at <= now() - make_interval(days => $2)
                                     or exists (select 1 from erasures e where e.principal_id = p.id)) as due
       from principals p where p.id = $1 and p.kind = 'human' for update`,
    [personId, DELETION_GRACE_DAYS],
  );
  return rows[0]?.due === true;
}

/**
 * Erases one person now, when they are still due (`stillDue`, under their lock): their id written to the erasure list outside the database
 * first (`recordErasure`), their Agents retired, their groups left, then the rows — which check again. `erased`: whether it happened.
 */
export async function eraseAccount(deps: EraseDeps, personId: string): Promise<{ erased: boolean; files: number }> {
  if (!(await deps.db.tx((t) => stillDue(t, personId)))) return { erased: false, files: 0 };
  const held = await deps.db.query<{ handle: string }>(
    "select handle::text as handle from principals where id = $1 and erased_at is null union select handle::text from reserved_handles where principal_id = $1",
    [personId],
  );
  const { told } = await recordErasure(deps, personId, held.rows.map((r) => handleHash(r.handle)));
  const agents = await deps.db.query<{ id: string }>(
    "select p.id from principals p join agents a on a.principal_id = p.id where p.owner_id = $1 and a.deleted_at is null order by p.id",
    [personId],
  );
  for (const { id } of agents.rows) await retireAgent(deps, personId, id);
  await leaveGroups(deps, personId);
  // A voter can have left long before erasure. Change the card version with
  // the tombstone so a slower read cannot put the old name back.
  const { notices, polls, ...done } = await deps.db.tx(async t => {
    const result = await eraseRows(t, personId, told ? null : mailPolicy(deps.config, deps.log));
    return { ...result, polls: result.erased ? await pollsNaming(t, personId) : [] };
  });
  // After the commit, so an erasure that failed still writes when it succeeds. (Lost between the two, a restored backup writes once more.)
  if (done.erased && !told) {
    await addLines(deps, [toldLine(personId)]).catch((err: unknown) => deps.log.error({ err, code: "erase_told", principalId: personId }, "an erased account's last letter could not be noted on the erasure list"));
  }
  if (polls.length) deps.conversations.publish({ messages: [], conversations: [], polls }, deps.log);
  for (const n of notices) deps.noticeAgain?.(n.conversationId, n.ownerId, n.seq);
  return done;
}

// --- the receipts --------------------------------------------------------------------------------------------------------------------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * One string of a receipt about an erased person, scrubbed: an id stays as it is; a value that is exactly one of their names or handles
 * becomes 已注销用户; their e-mail goes; a handle of theirs goes only as a whole token — `@handle` neither preceded by a word or address
 * character nor followed by a handle character (so `someone@alex.com`, `@alexander` and a year stay intact).
 */
export function scrubReceiptValue(v: string, o: { handles: readonly string[]; names: readonly string[]; email: string | null }): string {
  if (UUID.test(v)) return v;
  if (o.names.includes(v) || o.handles.includes(v)) return ERASED_NAME;
  let s = o.email ? v.replace(new RegExp(escapeRe(o.email), "gi"), "") : v;
  // Longest first: an Agent's full handle (`owner.part`) before its owner's.
  for (const h of [...o.handles].sort((a, b) => b.length - a.length)) {
    s = s.replace(new RegExp(`(?<![A-Za-z0-9_.%+@-])@${escapeRe(h)}(?![A-Za-z0-9_])`, "g"), `@${ERASED_NAME}`);
  }
  return s;
}

/**
 * The back office's receipts (`admin_operations.receipt`: a grant's, a link's) name the person by handle in their words; at erasure each
 * string in a receipt that is about them — it names an id of theirs or their e-mail — loses the e-mail, every handle of theirs
 * and their Agents' (whole words only: never inside an id) and a value that is exactly one of their names; ids stay as they were. A string
 * that did not open may be about them, in any receipt, and goes.
 */
async function scrubReceipts(t: Tx, personId: string, ids: string[], authUserId: string | null): Promise<void> {
  const { rows: names } = await t.query<{ handle: string; full: string | null; display_name: string }>(
    `select p.handle::text as handle, case when p.kind = 'agent' then o.handle::text || '.' || p.handle::text end as full, p.display_name
       from principals p left join principals o on o.id = p.owner_id where p.id = any($1::uuid[])`,
    [ids],
  );
  const given = (await t.query<{ handle: string }>("select handle::text as handle from reserved_handles where principal_id = $1", [personId])).rows.map((r) => r.handle);
  const email = authUserId ? ((await t.query<{ email: string }>(`select email from "user" where id = $1`, [authUserId])).rows[0]?.email ?? null) : null;
  const self = names.find((n) => n.full === null);
  const handles = [...names.flatMap((n) => (n.full ? [n.full] : [])), ...(self ? [self.handle] : []), ...given].sort((a, b) => b.length - a.length);
  const exact = new Set(names.map((n) => n.display_name));
  const scrub = (v: unknown): unknown => {
    if (typeof v === "string") return scrubReceiptValue(v, { handles, names: [...exact], email });
    if (Array.isArray(v)) return v.map(scrub);
    if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrub(x)]));
    return v;
  };
  // (Only receipts about them: those that name an id of theirs or their e-mail. A handle alone, which can be a plain word or number, never
  // picks a receipt.) What a receipt says is locked, so each is read, a page at a time: they are as many as the operators' own acts.
  const needles = [...ids, ...(email ? [email] : [])].map((s) => s.toLowerCase());
  for (let after: string | null = null; ; ) {
    const { rows }: { rows: Array<{ id: string; receipt: unknown }> } = await t.query(
      "select id, receipt from admin_operations where receipt is not null and ($1::uuid is null or id > $1::uuid) order by id limit 500",
      [after],
    );
    for (const r of rows) {
      const said = JSON.stringify(r.receipt);
      const lower = said.toLowerCase();
      const about = needles.some((n) => lower.includes(n));
      if (!about && didOpen(said)) continue;
      await t.query("update admin_operations set receipt = $2::jsonb where id = $1", [r.id, JSON.stringify(givenUp(about ? scrub(r.receipt) : r.receipt))]);
    }
    if (rows.length < 500) return;
    after = rows.at(-1)!.id;
  }
}

// --- the erasure list outside the database ----------------------------------------------------------------------------------------------

/**
 * The file store's copy of the erasure list (`erasures`) and of the erased handles (`erased_handles`): one small object, one line each —
 * an id, `h:` and a handle's SHA-256, or `m:` and the id of a person whose last letter was written — only ever added to. A restored database backup cannot lose it (the review of 2026-12-16, BLOCK 7;
 * round 3: a backup from before a person signed up or renamed has no hash of their name either): at start the server puts every line of
 * it back (`reapplyErasureList`).
 */
export { ERASURE_LIST_KEY };

const HASH_LINE = /^h:[0-9a-f]{64}$/;
const TOLD_LINE = /^m:[0-9a-f-]{36}$/;
const toldLine = (personId: string): string => `m:${personId.toLowerCase()}`;

/** The lines of the file store's list (none when it does not exist yet), as written. */
async function readLines(blobs: BlobStore): Promise<string[]> {
  let stream;
  try {
    stream = await blobs.get(ERASURE_LIST_KEY);
  } catch (err) {
    if (isMissingBlob(err)) return [];
    throw err;
  }
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as string));
  return Buffer.concat(chunks).toString("utf8").split("\n").map((l) => l.trim().toLowerCase()).filter((l) => UUID.test(l) || HASH_LINE.test(l) || TOLD_LINE.test(l));
}

/** The ids on the file store's list. */
export async function readErasureList(blobs: BlobStore): Promise<string[]> {
  return (await readLines(blobs)).filter((l) => UUID.test(l));
}

/**
 * Adds `personId` — and the hashes of the handles they held (`handleHash`) — to the file store's list, before anything of theirs is erased
 * (a list that misses an erased account would be worse). `told`: whether they were written their last letter already, in an erasure a
 * restored backup has undone since.
 */
export async function recordErasure(deps: Pick<EraseDeps, "db" | "blobs">, personId: string, handleHashes: readonly string[] = []): Promise<{ told: boolean }> {
  const had = await addLines(deps, [personId.toLowerCase(), ...handleHashes.map((h) => `h:${h}`)]);
  return { told: had.has(toldLine(personId)) };
}

/** Adds what is missing of `add` to the file store's list; what was on it before. */
async function addLines(deps: Pick<EraseDeps, "db" | "blobs">, add: readonly string[]): Promise<Set<string>> {
  return deps.db.tx(async (t) => {
    // One writer at a time, across processes: the object is read, added to and written back whole.
    await t.query("select pg_advisory_xact_lock(hashtextextended('erasure_list', 0))");
    const lines = await readLines(deps.blobs);
    const have = new Set(lines);
    const more = add.filter((l) => !have.has(l));
    if (more.length > 0) await deps.blobs.put(ERASURE_LIST_KEY, Buffer.from([...lines, ...more].join("\n") + "\n", "utf8"));
    return have;
  });
}

/**
 * At start (app.ts): every id on the file store's list whose account is in this database and not erased — a backup restored since — is put
 * back on the erasure list and made a request whose 14 days are over: nobody can find them or sign in as them from now (auth/auth.ts
 * answers `account_deleted`), and the next sweep erases them again. Returns how many came back.
 */
export async function reapplyErasureList(deps: Pick<EraseDeps, "db" | "blobs">): Promise<number> {
  const lines = await readLines(deps.blobs);
  const ids = lines.filter((l) => UUID.test(l));
  const hashes = lines.filter((l) => HASH_LINE.test(l)).map((l) => l.slice(2));
  if (lines.length === 0) return 0;
  return deps.db.tx(async (t) => {
    // The names of erased accounts: nobody's ever again, whatever the restored database says.
    if (hashes.length > 0) await t.query("insert into erased_handles (hash) select unnest($1::text[]) on conflict (hash) do nothing", [hashes]);
    const { rows } = await t.query<{ id: string }>(
      "select id from principals where id = any($1::uuid[]) and kind = 'human' and erased_at is null for update",
      [ids],
    );
    const back = rows.map((r) => r.id);
    if (back.length === 0) return 0;
    await t.query("insert into erasures (principal_id) select unnest($1::uuid[]) on conflict (principal_id) do nothing", [back]);
    await t.query(
      "update principals set deletion_requested_at = least(coalesce(deletion_requested_at, now()), now() - make_interval(days => $2 + 1)) where id = any($1::uuid[])",
      [back, DELETION_GRACE_DAYS],
    );
    await t.query("delete from session where \"userId\" in (select auth_user_id from principals where id = any($1::uuid[]) and auth_user_id is not null)", [back]);
    return back.length;
  });
}

/**
 * The sweep (on the server's change sweep, app.ts): every person whose 14 days are over, and every id on the erasure list whose row is not
 * erased (a backup restored since) — each erased in transactions of its own; one person's failure is logged and left for the next run. Then
 * the erased who are still in a group (a leaving that failed) leave. Counts only in the log. Returns how many were erased.
 */
export async function eraseDue(deps: EraseDeps, now: Date = new Date()): Promise<number> {
  const { rows } = await deps.db.query<{ id: string }>(
    `select p.id from principals p
      where p.kind = 'human' and p.erased_at is null
        and (p.deletion_requested_at <= $1::timestamptz - make_interval(days => $2) or exists (select 1 from erasures e where e.principal_id = p.id))
      order by p.deletion_requested_at nulls first limit 50`,
    [now, DELETION_GRACE_DAYS],
  );
  let erased = 0;
  for (const { id } of rows) {
    try {
      if ((await eraseAccount(deps, id)).erased) erased++;
    } catch (err) {
      deps.log.error({ err, code: "erase_failed", principalId: id }, "an account could not be erased; the next sweep tries again");
    }
  }
  const stray = await deps.db.query<{ id: string }>(
    `select distinct p.id from principals p join memberships m on m.principal_id = p.id and m.left_seq is null and m.role = 'speaker'
       join conversations c on c.id = m.conversation_id and c.closed_at is null and c.type = 'group'
      where p.erased_at is not null limit 50`,
  );
  for (const { id } of stray.rows) await leaveGroups(deps, id);
  if (erased > 0) deps.log.info({ metric: "accounts_erased", count: erased }, "accounts past their 14 days were erased");
  return erased;
}
