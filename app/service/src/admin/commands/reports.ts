import { z } from "zod";
import { endWaitingWhere } from "../../agents/external/waiting.ts";
import { announceEnded } from "../../agents/group-leave.ts";
import { sendMail } from "../../auth/mailer.ts";
import type { Queryable } from "../../db.ts";
import type { Choice } from "../../messages/choices.ts";
import { forwardedInFull, forwardedNames, stampIn } from "../../messages/forwarded.ts";
import { attachmentsOf, FORWARD_FILES_MAX, MESSAGE_COLUMNS, toStored, type MessageRow } from "../../messages/model.ts";
import { proposalFor } from "../../messages/read.ts";
import { forgetRemovedContext, removeAttachments, takeOutFiles } from "../../messages/removed.ts";
import { onChoice, onDraft, type More } from "../../mydata/lines.ts";
import { closeReport, enableAgent } from "../../social/reports.ts";
import { contentRemovedMail } from "../mail.ts";
import { CommandRefused, type Command } from "../registry.ts";

/**
 * The Agent report queue (docs/design/2026-12-07-admin-foundation.md §2d, §2f, §3 B, Revision 4; task B4), through the dispatcher
 * (src/admin/commands.ts), each in ONE transaction with its receipt and audit row:
 *  - `agent.disable {reportId}`: closes that report `disabled` and disables its Agent in the same transaction (social/reports.ts
 *    `closeReport`, the one path `agent:disable` and `reports:close` take). After commit what it stopped is announced.
 *  - `report.dismiss {reportId}` closes the report as `dismissed` and changes nothing else; `report.handle {reportId}` (记为已处理) likewise
 *    as `handled`: a justified report whose subject is not acted on from here (a person, whose page has 停用账号; a group; an Agent gone).
 *  - `report.material {reportId}` (查看举报材料): records that this operator opens a report's material — an Agent report's note, a look
 *    report's note and the reported look picture — and returns no word of it. Only after that row commits can the operator use
 *    `GET /api/admin/reports/:id/material` and `…/picture` naming that operation (`materialGrant`): the note as text in JSON (the admin app
 *    escapes it), the picture as the site's own re-encoded WebP of the reported revision while it is still the Agent's picture. Nothing of
 *    the material is ever in a receipt, an audit row, the security log or a log line.
 * Lists (§2f) keep today's projection elsewhere (`listReports`: `hasNote`, never the note).
 */

const REPORT = z.strictObject({ reportId: z.uuid() });
// (A forwarded record holds more files than any other message.)
const HIDE = z.strictObject({ reportId: z.uuid(), files: z.array(z.uuid().toLowerCase()).min(1).max(FORWARD_FILES_MAX).optional() });
type ReportInput = z.infer<typeof REPORT>;

/** A decision about a report: a test, or anything else, with a case reference (§2g's top-up reasons do not apply). */
const REASONS = ["test", "other"] as const;

/** `closeReport`'s refusals for a whole id (a full id is never short or ambiguous). */
function refusedOf(refused: "short" | "not_found" | "ambiguous" | "already" | "not_an_agent"): CommandRefused {
  return refused === "already"
    ? new CommandRefused(409, "already_handled")
    : refused === "not_found"
      ? new CommandRefused(404, "not_found")
      : refused === "not_an_agent"
        ? new CommandRefused(400, "not_an_agent_report")
        : new CommandRefused(400, "invalid_input");
}

/** The audit's target ids of a closed report: the report, and its Agent when it names one. */
const reportTargets = (reportId: string, agentId: string | null): string[] => [`report:${reportId}`, ...(agentId ? [`principal:${agentId}`] : [])];

export const agentDisable: Command<ReportInput> = {
  name: "agent.disable",
  permission: "agents.moderate",
  danger: "stops-someone",
  input: REPORT,
  reasons: REASONS,
  target: (input) => `report:${input.reportId}`,
  audit: { agentGone: "bool", wasDisabled: "bool", queued: "int", running: "int" },
  async run(t, ctx, input) {
    const r = await closeReport(t, input.reportId, "disabled");
    if ("refused" in r) throw refusedOf(r.refused);
    const disabled = r.disabled ?? null;
    const runs = ctx.services?.runs ?? null;
    if (disabled !== null && runs !== null) ctx.afterCommit(() => announceEnded(runs, disabled.ended));
    const queued = disabled?.ended.cancelled.length ?? 0;
    const running = disabled?.ended.running.length ?? 0;
    return {
      // `agentGone`: the Agent was deleted already — the report is closed, there is nothing to disable.
      result: { reportId: r.closed, agentId: r.agentId, outcome: "disabled", agentGone: disabled === null, wasDisabled: disabled?.wasDisabled ?? false, ended: { queued, running } },
      targetIds: reportTargets(r.closed, r.agentId),
      fields: { agentGone: disabled === null, wasDisabled: disabled?.wasDisabled ?? false, queued, running },
    };
  },
};

/**
 * 恢复 Agent: lift the Agent's own ban, never reopen a report or enable the owner. The page names only the stable id, not a
 * handle (which can change). Hold the live Agent, take the handle here for the CLI's enableAgent, and insist it enabled exactly
 * that id or roll the whole transaction back.
 */
export const agentEnable: Command<{ agentId: string }> = {
  name: "agent.enable",
  permission: "agents.moderate",
  danger: "normal",
  input: z.strictObject({ agentId: z.uuid() }),
  reasons: REASONS,
  target: (input) => `principal:${input.agentId}`,
  audit: { wasDisabled: "bool" },
  async run(t, _ctx, input) {
    const { rows } = await t.query<{ id: string; handle: string; disabled: boolean }>(
      `select p.id, o.handle::text || '.' || p.handle::text as handle, a.disabled_at is not null as disabled
         from agents a join principals p on p.id = a.principal_id join principals o on o.id = p.owner_id
        where a.principal_id = $1 and a.deleted_at is null for no key update of a`,
      [input.agentId],
    );
    const agent = rows[0];
    if (!agent || (await enableAgent(t, agent.handle))?.agentId !== agent.id) throw new CommandRefused(404, "not_found");
    return { result: { agentId: agent.id, wasDisabled: agent.disabled }, targetIds: [`principal:${agent.id}`], fields: { wasDisabled: agent.disabled } };
  },
};

/** A command that closes the report with this outcome and does nothing else. */
const closes = (name: string, outcome: "dismissed" | "handled"): Command<ReportInput> => ({
  name,
  permission: "agents.moderate",
  danger: "normal",
  input: REPORT,
  reasons: REASONS,
  target: (input) => `report:${input.reportId}`,
  audit: {},
  async run(t, _ctx, input) {
    const r = await closeReport(t, input.reportId, outcome);
    if ("refused" in r) throw refusedOf(r.refused);
    return { result: { reportId: r.closed, agentId: r.agentId, outcome }, targetIds: reportTargets(r.closed, r.agentId), fields: {} };
  },
});
export const reportDismiss = closes("report.dismiss", "dismissed");
export const reportHandle = closes("report.handle", "handled");

/** What a report is of (migrations 089, 150). */
export type MaterialKind = "agent" | "look" | "person" | "group" | "message";

/**
 * What a report's material is: of an Agent, a look, a person, a group or a message, the principal it names (its Agent, the person, a
 * message's writer; none for a group), whether it has a note and a picture, and whether the reporter attached the message (still there).
 */
interface MaterialHead {
  kind: MaterialKind;
  subjectId: string | null;
  hasNote: boolean;
  /** A look report: the reported revision's `full` file while it is still the Agent's picture; null otherwise. */
  pictureKey: string | null;
  /** A message report the reporter attached the message to, while the message is still there (not removed). */
  hasMessage: boolean;
}

/** SQL: whether report `r`'s attached message is there to be shown (a removed one has no words left). */
const ATTACHED = "r.message_attached and exists (select 1 from messages am where am.id = r.message_id and am.removed_at is null)";

/** The report `reportId` — of `agent_reports` (every kind but a look), else a look report — as `report.material` records it; null for neither. */
async function materialHead(q: Queryable, reportId: string): Promise<MaterialHead | null> {
  const { rows } = await q.query<{ kind: MaterialKind; subject_id: string | null; has_note: boolean; picture_key: string | null; has_message: boolean }>(
    `select r.target_kind as kind, coalesce(r.agent_id, r.person_id) as subject_id, r.note is not null and r.note <> '' as has_note,
            null::text as picture_key, ${ATTACHED} as has_message
       from agent_reports r where r.id = $1
     union all
     select 'look', r.agent_id, r.note <> '', case when lk.revision = r.revision and lk.state <> 'none' then lk.full_key end, false
       from look_reports r left join agent_looks lk on lk.agent_id = r.agent_id where r.id = $1`,
    [reportId],
  );
  const r = rows[0];
  return r ? { kind: r.kind, subjectId: r.subject_id, hasNote: r.has_note, pictureKey: r.picture_key, hasMessage: r.has_message } : null;
}

export const reportMaterial: Command<ReportInput> = {
  name: "report.material",
  permission: "reports.material",
  danger: "normal",
  input: REPORT,
  reasons: REASONS,
  target: (input) => `report:${input.reportId}`,
  audit: { kind: "id", hasNote: "bool", hasPicture: "bool", hasMessage: "bool" },
  async run(t, _ctx, input) {
    const head = await materialHead(t, input.reportId);
    if (head === null) throw new CommandRefused(404, "not_found");
    const hasPicture = head.pictureKey !== null;
    return {
      result: { reportId: input.reportId, kind: head.kind, agentId: head.subjectId, hasNote: head.hasNote, hasPicture, hasMessage: head.hasMessage },
      targetIds: reportTargets(input.reportId, head.subjectId),
      fields: { kind: head.kind, hasNote: head.hasNote, hasPicture, hasMessage: head.hasMessage },
    };
  },
};

/**
 * 移除这条消息 (`message.hide {reportId}`; the owner's rulings of 2026-12-16): the message a message report names is removed for everybody,
 * in one transaction — its words and files gone (its body becomes `{"removed": true}`, every reader is shown 「已被管理员移除」, no model,
 * memory or search reads it again; its files are discarded after commit), every open report of that message closed `hidden`, and its
 * writer told plainly by mail (an Agent's message: the Agent's owner). After commit the message is pushed again, so open chats change at
 * once.
 *
 * With `files` (ids of the message's files, as the material names them) those go in the same way and the message stays with its words and
 * its other files, 「已被管理员移除」 in the place of each. When nothing would be left of it, the message itself is removed.
 */
export const messageHide: Command<z.infer<typeof HIDE>> = {
  name: "message.hide",
  permission: "agents.moderate",
  danger: "stops-someone",
  input: HIDE,
  reasons: REASONS,
  target: (input) => `report:${input.reportId}`,
  audit: { messageRemoved: "bool", files: "int", told: "bool" },
  async run(t, ctx, input) {
    // Order this with a reply's post just like a recall. Take the conversation before any of its reports.
    await t.query(
      `select c.id from conversations c join agent_reports r on r.conversation_id = c.id
        where r.id = $1 and r.target_kind = 'message' for no key update of c`,
      [input.reportId],
    );
    const { rows } = await t.query<{ id: string; message_id: string | null; target_kind: string; handled: boolean }>(
      "select id, message_id::text, target_kind, handled_at is not null as handled from agent_reports where id = $1 for update",
      [input.reportId],
    );
    const report = rows[0];
    if (!report) throw new CommandRefused(404, "not_found");
    if (report.target_kind !== "message" || report.message_id === null) throw new CommandRefused(400, "not_a_message_report");
    if (report.handled) throw new CommandRefused(409, "already_handled");
    const part = input.files === undefined ? "whole" : await takeOutFiles(t, report.message_id, input.files);
    if (part === "unknown") throw new CommandRefused(400, "invalid_input");
    const whole = part === "whole";
    const files = await removeAttachments(t, report.message_id, whole ? null : input.files);
    const removed = whole
      ? await t.query<MessageRow>(
          `update messages m set body = '{"removed": true}'::jsonb, kind = case when m.kind in ('file', 'forward') then 'text' else m.kind end, mentions = null,
                  removed_at = coalesce(m.removed_at, now())
            where m.id = $1 returning ${MESSAGE_COLUMNS}`,
          [report.message_id],
        )
      : null;
    const message = !whole ? part : removed?.rows[0] ? toStored(removed.rows[0]) : null;
    // ... and from every copy of its words: a picture's record, other Agents' hearsay of it, summaries (messages/removed.ts); the memory
    // notices that changed are sent again to their owners' open pages.
    const { notices, timers } = message && whole ? await forgetRemovedContext(t, message) : { notices: [], timers: false };
    if (message && whole) await endWaitingWhere(t, "r.conversation_id = $1 and r.seq = $2", [message.conversationId, message.seq]);
    const timersChanged = ctx.services?.timersChanged;
    if (timersChanged && timers && message) ctx.afterCommit(() => timersChanged(message.conversationId));
    const noticeAgain = ctx.services?.noticeAgain;
    if (noticeAgain && notices.length > 0) ctx.afterCommit(() => { for (const n of notices) noticeAgain(n.conversationId, n.ownerId, n.seq); });
    await t.query(
      "update agent_reports set handled_at = now(), outcome = 'hidden' where message_id = $1 and target_kind = 'message' and handled_at is null",
      [report.message_id],
    );
    // Its writer, told plainly: a person at their address; an Agent's owner at theirs, naming the Agent. Nobody for an erased account.
    let told = false;
    if (message) {
      const writer = await t.query<{ email: string | null; agent: string | null }>(
        `select u.email, case when w.kind = 'agent' then w.display_name end as agent
           from principals w join principals o on o.id = coalesce(w.owner_id, w.id) left join "user" u on u.id = o.auth_user_id
          where w.id = $1`,
        [message.senderId],
      );
      const to = writer.rows[0];
      if (to?.email) {
        const mail = contentRemovedMail(to.agent, whole ? null : files.count);
        told = await sendMail(t, "content_removed", to.email, mail.subject, mail.body, ctx.mailPolicy);
      }
      // Every reader connected now drops the copy they hold and its quotes (a message once delivered is never sent again).
      const removedPush = ctx.services?.removed;
      if (removedPush) ctx.afterCommit(() => removedPush(message.conversationId, message.seq, files.keys, whole ? undefined : input.files));
    }
    return {
      result: { reportId: report.id, messageRemoved: message !== null && whole, files: files.count, told },
      targetIds: [`report:${report.id}`, ...(message?.senderId ? [`principal:${message.senderId}`] : [])],
      fields: { messageRemoved: message !== null && whole, files: files.count, told },
    };
  },
};

/** Access to the material lasts five minutes from the recorded opening. */
export const MATERIAL_GRANT_SECONDS = 5 * 60;

/**
 * Whether operator `operatorId` holds a grant to report `reportId`'s material: an operation of theirs, `report.material` of that report,
 * whose audit row and receipt committed within `MATERIAL_GRANT_SECONDS`. One statement.
 */
export async function materialGrant(q: Queryable, operatorId: string, operationId: string, reportId: string): Promise<boolean> {
  const { rows } = await q.query<{ ok: boolean }>(
    `select exists (select 1 from admin_operations o
                     where o.id = $1 and o.operator_id = $2 and o.command = 'report.material' and o.target = $3 and o.audit_id is not null
                       and o.created_at > now() - make_interval(secs => $4)) as ok`,
    [operationId, operatorId, `report:${reportId}`, MATERIAL_GRANT_SECONDS],
  );
  return rows[0]!.ok;
}

/** The one message a reporter attached, as `GET /api/admin/reports/:id/material` gives it. */
export interface MaterialMessage {
  text: string;
  /** Each with the id `message.hide` takes and the place it was sent at, from 1: the reader's own count, whatever was taken out since. */
  files: Array<{ id: string; name: string; inline: boolean; index: number }>;
  /** What stands on its card: a question with what could be chosen, a draft of a persona. */
  more?: More;
}

/**
 * Message `messageId` while it is still there: its words, its files' names and what its card says, by the readers the download of one's own
 * data has (mydata/lines.ts). Nothing around it: of a question neither whom it was for nor who chose what; a draft only when the reporter is
 * the Agent's owner (nobody else was shown it), without the name and the notes of theirs that were kept in its place. A forward says that
 * it is one, for its words are not its sender's: a record all its lines, with the names and times its readers are shown.
 */
async function attachedMessage(q: Queryable, messageId: string, reporterId: string, timeZone: string): Promise<MaterialMessage | null> {
  const { rows } = await q.query<MessageRow>(`select ${MESSAGE_COLUMNS} from messages m where m.id = $1 and m.removed_at is null`, [messageId]);
  if (!rows[0]) return null;
  const m = toStored(rows[0]);
  const { attachments: places, card } = m.body as { attachments?: unknown[]; card?: Choice };
  const text = m.kind === "forward" ? forwardedInFull(m.body, await forwardedNames(q, [m.body]), stampIn(timeZone)) : typeof m.body.text === "string" ? m.body.text : "";
  const files = attachmentsOf(m.body).map((f) => ({ id: f.id, name: f.name, inline: f.inline, index: places ? places.indexOf(f) + 1 : 1 }));
  const draft = await proposalFor(q, m, reporterId);
  const more = [
    ...(card ? onChoice({ question: card.question, options: card.options }, text) : []),
    ...(draft ? onDraft({ ...draft, keptAppellation: undefined, notKept: undefined }) : []),
  ];
  return { text, files, ...(more.length > 0 ? { more } : {}) };
}

/**
 * The report's note ('' for none); for a look report, the reported picture's file key while it is still current; for a message report the
 * reporter attached the message to, that message (`attachedMessage`, times on the clock of `timeZone`) while it is still there. Null for no report.
 */
export async function reportMaterialOf(q: Queryable, reportId: string, timeZone: string): Promise<{ kind: MaterialKind; note: string; pictureKey: string | null; message: MaterialMessage | null } | null> {
  const { rows } = await q.query<{ kind: MaterialKind; note: string | null; picture_key: string | null; message_id: string | null; reporter_id: string }>(
    `select r.target_kind as kind, r.note, null::text as picture_key, case when ${ATTACHED} then r.message_id end as message_id, r.reporter_id
       from agent_reports r where r.id = $1
     union all
     select 'look', r.note, case when lk.revision = r.revision and lk.state <> 'none' then lk.full_key end, null, r.reporter_id
       from look_reports r left join agent_looks lk on lk.agent_id = r.agent_id where r.id = $1`,
    [reportId],
  );
  const r = rows[0];
  if (!r) return null;
  return { kind: r.kind, note: r.note ?? "", pictureKey: r.picture_key, message: r.message_id === null ? null : await attachedMessage(q, r.message_id, r.reporter_id, timeZone) };
}
