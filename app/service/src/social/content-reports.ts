import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { mailNewReport } from "../admin/report-notice.ts";
import { mailPolicy } from "../auth/mailer.ts";
import { VISIBLE_JOIN } from "../conversations/store.ts";
import type { Tx } from "../db.ts";
import { notFound } from "../errors.ts";
import { perPrincipalLimit } from "../limits.ts";
import { userText, uuidParam } from "../schemas.ts";
import { requirePrincipal } from "../session.ts";
import { addReportEvidence, evidenceHeading, ownAgentSql, reported, REPORT_NOTE_MAX, REPORT_REASONS, type ReportReason, type Reported } from "./reports.ts";

/**
 * Reporting a person, a group or one message inside the app (docs/design/2026-12-16-public-trial-readiness.md, C4; the owner's rulings of
 * 2026-12-16), beside an Agent's report (`POST /api/reports`) and a look's (`POST /api/agents/:id/look/report`): the same quiet form —
 * a reason, an optional note — and the same table (`agent_reports`, migration 150). Whoever is reported is never told who reported, nor
 * that anyone did. A message's reporter may attach it: only then does the operator see its words (report.material, recorded as a note's
 * reading is); otherwise the operator sees the note alone. Not gated by the Agent social switch: a person, a group and a message are
 * there without it. One open report per reporter and target: reporting it again while it waits answers with that report.
 */

export type ContentTarget =
  | { kind: "person"; personId: string }
  | { kind: "group"; conversationId: string }
  | { kind: "message"; conversationId: string; seq: number; attach: boolean };

/**
 * The report, in the caller's transaction: made now (`fresh`), or the open one of the same reporter and target met again; null when the
 * reporter may not report that target — the same answer for a target that does not exist:
 *  - a person: another person they share a conversation with (now or before), are friends with, or have a friend request with;
 *  - a group: one they are in now (as a member, or watching through an Agent);
 *  - a message: a person's or an Agent's message of a conversation they can read now (the visibility rule), not their own, not removed.
 *    Their own Agent's too, in their own chat with it as well (an AI's bad answer): `ownAgent` then, for the owners' mail.
 */
export async function reportContent(t: Tx, reporterId: string, target: ContentTarget, reason: ReportReason, note: string | null): Promise<(Reported & { ownAgent?: boolean }) | null> {
  const fresh = "returning id, (xmax = 0) as fresh";
  if (target.kind === "person") {
    const { rows } = await t.query<Reported>(
      `insert into agent_reports (reporter_id, target_kind, person_id, reason, note)
       select $1::uuid, 'person', p.id, $3::text, $4::text from principals p
        where p.id = $2::uuid and p.kind = 'human' and p.id <> $1::uuid
          and (exists (select 1 from memberships a join memberships b on b.conversation_id = a.conversation_id where a.principal_id = $1::uuid and b.principal_id = p.id)
               or exists (select 1 from friendships f where f.a_id = least($1::uuid, p.id) and f.b_id = greatest($1::uuid, p.id))
               or exists (select 1 from friend_requests r where (r.from_id = $1::uuid and r.to_id = p.id) or (r.from_id = p.id and r.to_id = $1::uuid)))
       on conflict (reporter_id, person_id) where handled_at is null and target_kind = 'person' ${addReportEvidence(5)}
       ${fresh}`,
      [reporterId, target.personId, reason, note, evidenceHeading(reason)],
    );
    return rows[0] ?? null;
  }
  if (target.kind === "group") {
    const { rows } = await t.query<Reported>(
      `insert into agent_reports (reporter_id, target_kind, conversation_id, reason, note)
       select $1::uuid, 'group', c.id, $3::text, $4::text from conversations c
        where c.id = $2::uuid
          and (c.type = 'group' or (c.type = 'agent_social' and exists (select 1 from agent_groups g where g.conversation_id = c.id)))
          and exists (select 1 from memberships m where m.conversation_id = c.id and m.principal_id = $1::uuid and m.left_seq is null)
       on conflict (reporter_id, conversation_id) where handled_at is null and target_kind = 'group' ${addReportEvidence(5)}
       ${fresh}`,
      [reporterId, target.conversationId, reason, note, evidenceHeading(reason)],
    );
    return rows[0] ?? null;
  }
  const { rows } = await t.query<Reported & { ownAgent: boolean }>(
    `insert into agent_reports (reporter_id, target_kind, conversation_id, message_id, agent_id, person_id, message_attached, reason, note)
     select $1::uuid, 'message', m.conversation_id, m.id,
            case when sp.kind = 'agent' then sp.id end, case when sp.kind = 'human' then sp.id end, $4::boolean, $5::text, $6::text
       from messages m ${VISIBLE_JOIN} join principals sp on sp.id = m.sender_id
      where m.conversation_id = $2::uuid and m.seq = $3::bigint and m.kind in ('text', 'file', 'forward') and m.sender_id <> $1::uuid and m.removed_at is null
     on conflict (reporter_id, message_id) where handled_at is null and target_kind = 'message' ${addReportEvidence(7)}
     ${fresh}, ${ownAgentSql("agent_reports")} as "ownAgent"`,
    [reporterId, target.conversationId, target.seq, target.attach, reason, note, evidenceHeading(reason)],
  );
  return rows[0] ?? null;
}

const common = { reason: z.enum(REPORT_REASONS), note: userText(0, REPORT_NOTE_MAX).optional() };
const contentBody = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("person"), personId: uuidParam, ...common }),
  z.object({ kind: z.literal("group"), conversationId: uuidParam, ...common }),
  z.object({ kind: z.literal("message"), conversationId: uuidParam, seq: z.number().int().positive(), attach: z.boolean(), ...common }),
]);

export function registerContentReportRoutes(app: FastifyInstance): void {
  const api = app.withTypeProvider<ZodTypeProvider>();
  const { db, config } = app.deps;
  // As an Agent's report: five a minute.
  const limit = perPrincipalLimit(app, 5);
  api.post(
    "/api/reports/content",
    { schema: { params: z.object({}), querystring: z.object({}), body: contentBody, response: { 201: reported } } },
    async (req, reply) => {
      const me = await requirePrincipal(req);
      await limit(req, me.id);
      const b = req.body;
      const target: ContentTarget =
        b.kind === "person"
          ? { kind: "person", personId: b.personId }
          : b.kind === "group"
            ? { kind: "group", conversationId: b.conversationId }
            : { kind: "message", conversationId: b.conversationId, seq: Number(b.seq), attach: b.attach };
      const note = b.note?.trim() ? b.note.trim() : null;
      // A new report and the owners' notice of it commit together (src/admin/report-notice.ts); one met again tells nobody anything.
      const made = await db.tx(async (t) => {
        const r = await reportContent(t, me.id, target, b.reason, note);
        if (r?.fresh) await mailNewReport(t, r.ownAgent ? "ownMessage" : b.kind, config, mailPolicy(config, req.log));
        return r;
      });
      if (made === null) throw notFound();
      req.log.info({ metric: "content_reported", kind: b.kind, reason: b.reason }, "a person, a group or a message was reported");
      return reply.code(201).send({ id: made.id, fresh: made.fresh });
    },
  );
}
