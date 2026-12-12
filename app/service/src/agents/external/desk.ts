import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { onSessionEnded } from "../../auth/auth.ts";
import type { Queryable, Tx } from "../../db.ts";
import { AppError, notFound } from "../../errors.ts";
import { perPrincipalLimit } from "../../limits.ts";
import type { StoredMessage } from "../../messages/model.ts";
import { currentMembership } from "../../conversations/store.ts";
import { uuidParam } from "../../schemas.ts";
import { accountEligible, requirePrincipal } from "../../session.ts";
import { lockAgent } from "../store.ts";
import type { OwnerChatAccess } from "./chat.ts";
import type { HubControl } from "./contracts.ts";
import { DEADLINES } from "./sweep.ts";

/**
 * The only entrance (messages/routes.ts) has the original structure AND a person's session, and has already decided this isn't a
 * repeated clientTxn. Only the sender knows that a delivery is its FIRST: the web says `fresh` on that one alone. A retry, an older
 * tab or anything unmarked keeps today's ordinary path. A stored text body cannot tell us whether it was a forward, so unknown chips
 * stay ordinary too. Never call this from a trigger: even an own run can be carrying somebody else's words in a 留言.
 */
export function plainDeskInput(input: unknown): boolean {
  if (!input || typeof input !== "object" || !("text" in input) || typeof input.text !== "string" || !input.text) return false;
  if (!("fresh" in input) || input.fresh !== true) return false;
  if ("mentions" in input && (!Array.isArray(input.mentions) || input.mentions.length > 0)) return false;
  return Object.keys(input).every((k) => k === "clientTxn" || k === "text" || k === "fresh" || k === "mentions");
}

/** The transaction of the one resend of an ended line: named by the line and its conversation (as the web names it), so a second tap on
 * any screen is the same send and a resend of chat A can never be taken for one of chat B. (7 + 36 + 1 + 16 characters: within a key.) */
export const resendTxn = (conversationId: string, seq: number): string => `resend-${conversationId}-${seq}`;

type Target = { agentId: string; ownerId: string; conversationId: string };
type Binding = { connection_id: string; generation: string; desk_enabled: boolean; desk_epoch: string; desk_counter: string; desk_mode: "ask" | "full" | null };
const refused = () => new AppError(403, "not_allowed");
const active = "('handed','claimed','stopping')";

async function own(t: Tx, conversationId: string, ownerId: string, candidate = false): Promise<Target | null> {
  const { rows } = await t.query<{ agent_id: string }>(
    `select ac.agent_id from agent_conversations ac where ac.conversation_id = $1 and ac.owner_id = $2${candidate
      ? " and exists (select 1 from external_agents xa where xa.agent_id = ac.agent_id and xa.product = 'deepseek_harness')" : ""}`,
    [conversationId, ownerId]);
  return rows[0] ? { conversationId, ownerId, agentId: rows[0].agent_id } : null;
}

/**
 * The conversation, then its Agent (lockAgent), then the exact granted binding and connection. Nothing the connector said before
 * these locks proves the owner, generation or grant under them. A job belongs after the binding and before the account. The switch
 * and polls serialize on the binding even with two requests in flight. Read the clock after waiting, not at transaction start.
 */
async function binding(t: Tx, x: Target) {
  const a = await lockAgent(t, x.agentId, x.conversationId);
  const { rows } = await t.query<Binding>(
    `select xa.connection_id, xc.generation, xa.desk_enabled, xa.desk_epoch, xa.desk_counter, xa.desk_mode
       from external_agents xa join external_connections xc on xc.id = xa.connection_id
       join agent_conversations ac on ac.agent_id = xa.agent_id and ac.owner_id = xc.owner_id
       join agents a on a.principal_id = xa.agent_id and a.producer = 'external'
      where xa.agent_id = $1 and xc.owner_id = $2 and ac.conversation_id = $3 and xa.owner_chat and xc.revoked_at is null
        and xa.product = 'deepseek_harness' and xc.product = xa.product and xc.kind in ('connector','plugin')
      for update of xa for share of xc`,
    [x.agentId, x.ownerId, x.conversationId],
  );
  if (rows[0] && !(await currentMembership(t, x.conversationId, x.ownerId))) throw refused();
  return { b: rows[0], available: !a.deleted && !a.paused && !a.operatorDisabled && a.ownerId === x.ownerId };
}

/** The conversation's current topic: the seq of its last 「开始新话题」 notice (0 before the first). `before`: as it stood below that seq. */
export async function topicOf(q: Queryable, id: string, before: number | null = null): Promise<number> {
  const r = await q.query("select max(seq) as boundary from messages where conversation_id = $1 and kind = 'system' and body ->> 'event' = 'topic_reset' and ($2::bigint is null or seq < $2)", [id, before]);
  return Number(r.rows[0].boundary);
}

/**
 * Sign-out deletes the issuing session. Hold that row through commit, even if the owner has another live login. Disable locks
 * the person FOR NO KEY UPDATE before taking the Agents and only then ends sessions (people.ts, stopPersonWork). We already
 * have the Agent, so asking for SHARE on the person here would deadlock. Read the account gates under the Agent lock instead.
 */
async function signedIn(t: Tx, owner: string, login: string, legal: boolean): Promise<boolean> {
  const live = await t.query(
    `select 1 from "session" s join principals p on p.auth_user_id = s."userId" join "user" u on u.id = s."userId"
      where p.id = $1 and s.id = $2 and s."expiresAt" > clock_timestamp() for share of s`, [owner, login]);
  return live.rowCount === 1 && await accountEligible(t, owner, legal);
}

/**
 * The owner line is the send's own message throughout. Keep its idempotency, visibility and sequence number. The existing desk mark
 * also keeps this line out of errand openers and search_own_words from the first read. No trigger, run, point hold or usage record.
 */
export async function queueDesk(t: Tx, m: StoredMessage, text: string, login: string, legal: boolean): Promise<string | null> {
  // Ordinary Agents need no new locks. The initial lookup only finds a candidate. Decide under the locks below.
  const x = await own(t, m.conversationId, m.senderId, true);
  if (!x) return null;
  const { b, available } = await binding(t, x);
  // A pause leaves the switch alone. Decide before creating a job or marking the line, so the ordinary trigger still
  // decides what happens to a send to a paused Agent exactly as it did before the computer was enabled.
  if (!b?.desk_enabled || !available) return null;
  const current = await topicOf(t, m.conversationId);
  await t.query(
    `insert into external_desk_jobs (agent_id,owner_id,conversation_id,seq,request_id,login,connection_id,generation,epoch,topic,command)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [x.agentId, x.ownerId, x.conversationId, m.seq, m.clientTxn, login, b.connection_id, b.generation, b.desk_epoch, current, text]);
  await t.query(`update messages set body = body || '{"desk":true}'::jsonb where conversation_id = $1 and seq = $2`, [x.conversationId, m.seq]);
  if (!(await signedIn(t, x.ownerId, login, legal))) throw refused();
  m.body.desk = true;
  return x.agentId;
}

/** Terminal changes take job rows alone and never seek an earlier lock. In particular a lost reply cannot turn handed back into waiting. */
export async function expireDesk(q: Queryable, id: string | null = null, seqs: number[] | null = null): Promise<void> {
  await q.query(
    // The background sweep has no binding lock. Waiting on one busy job while holding a second can deadlock with
    // a take that locked the head first. Leave busy rows for their binding's own expiry check or the next sweep.
    `with due as (
       select agent_id, request_id from external_desk_jobs
        where ($1::uuid is null or agent_id = $1) and ($3::bigint[] is null or seq = any($3))
          and ((state = 'waiting' and created_at <= clock_timestamp() - $2 * interval '1 hour')
            or (state in ${active} and lease_until <= clock_timestamp()))
        for update ${id === null ? "skip locked" : ""}
     ) update external_desk_jobs j set command = null, state = case when j.state = 'waiting' then 'expired' else 'uncertain' end
       from due where j.agent_id = due.agent_id and j.request_id = due.request_id`, [id, DEADLINES.ownHours, seqs]);
}

/** The old computer cannot confirm anything after detach. An old handout is uncertain, never a command for its successor. The next
 * pairing's computer counts its switch changes from the start again. */
export async function detachDesk(t: Tx, id: string): Promise<void> {
  await t.query("update external_agents set desk_enabled = false, desk_mode = null, desk_epoch = desk_epoch + 1, desk_counter = 0 where agent_id = $1", [id]);
  await t.query(`update external_desk_jobs set state = case when state = 'waiting' then 'off' else 'uncertain' end, command = null
    where agent_id = $1 and (state = 'waiting' or state in ${active})`, [id]);
}

export const requestId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const exchangeFields = {
  agentId: uuidParam,
  mode: z.enum(["ask", "full"]).nullable(),
  enabled: z.boolean().optional(),
  counter: z.number().int().positive().optional(),
  take: z.literal(true).optional(),
  epoch: z.number().int().nonnegative().optional(),
  requestId: requestId.optional(),
  report: z.enum(["claimed", "failed", "stopped", "uncertain"]).optional(),
};
const exchangeSchema = z.object(exchangeFields);
type Exchange = z.infer<typeof exchangeSchema>;

/**
 * One signed exchange. Inspecting the switch, changing it, taking work and renewing/reporting a named attempt are distinct. A switch
 * change carries the computer's counter: only a greater one than the binding holds changes anything, so an enable delayed on the wire
 * cannot land after the off that followed it. A poll without a request id cannot keep a lost handout alive. A wake only shortens the
 * wait for this check. Only the transaction changing waiting to handed returns text, and Fastify doesn't get that result until COMMIT.
 * A lost response spends the handout. The site never chooses a native session: the computer keeps that choice.
 */
export async function exchangeDesk(t: Tx, access: OwnerChatAccess, op: Exchange, legal: boolean) {
  const x = { agentId: op.agentId, ownerId: access.ownerId, conversationId: access.agent!.conversationId };
  const { b, available } = await binding(t, x);
  if (!b || b.connection_id !== access.connectionId || Number(b.generation) !== access.generation) throw refused();
  if ((op.enabled === undefined) !== (op.counter === undefined) || !!op.take !== (op.epoch !== undefined) || (op.report && !op.requestId) ||
      Number(!!op.take) + Number(!!op.requestId) + Number(op.enabled !== undefined) > 1) throw new AppError(400, "invalid_request");
  const id = x.agentId;
  const state = async () => ({ enabled: b.desk_enabled, epoch: Number(b.desk_epoch), counter: Number(b.desk_counter), topic: await topicOf(t, x.conversationId),
    renewed: false, leaseUntil: null as number | null, serverNow: null as number | null, deliver: null as null | { requestId: string; text: string } });
  // A wake can spend a long time on the wire. Even expiring a job or changing the reported mode would be a write by the old
  // switch. Lock the head under the binding before comparing, then check the actual row again if expiry advances the queue.
  if (op.take) {
    await t.query("select seq from external_desk_jobs where agent_id = $1 and state = 'waiting' order by seq limit 1 for update", [id]);
    if (op.epoch !== Number(b.desk_epoch)) return state();
  }
  if (op.enabled !== undefined && op.counter! > Number(b.desk_counter)) {
    // Only a change being made now can be refused. Repeating an enable the site already took answers with what it holds.
    if (op.enabled && (!available || !await accountEligible(t, x.ownerId, legal))) throw refused();
    if (b.desk_enabled !== op.enabled) b.desk_epoch = String(Number(b.desk_epoch) + 1);
    b.desk_enabled = op.enabled;
    b.desk_counter = String(op.counter);
    await t.query("update external_agents set desk_enabled = $2, desk_epoch = $3, desk_counter = $4 where agent_id = $1", [id, b.desk_enabled, b.desk_epoch, b.desk_counter]);
  }
  if (op.mode !== b.desk_mode) await t.query("update external_agents set desk_mode = $2 where agent_id = $1", [id, op.mode]);
  await expireDesk(t, id);
  const result = await state();
  // A reset invalidates waiting lines. A turn already running may finish in its original session. Revocation, including loss of
  // the issuing sign-in, stops even a claimed turn.
  await t.query(
    `update external_desk_jobs j set command = null, state = case
       when state <> 'waiting' then 'stopping'
       when j.topic <> $2 then 'topic'
       when not exists (select 1 from "session" s where s.id = j.login and s."expiresAt" > clock_timestamp()) then 'signed_out'
       else 'off' end
     where agent_id = $1 and state in ('waiting','handed','claimed') and
       (not $3 or connection_id <> $4 or generation <> $5 or epoch <> $6 or owner_id <> $7 or conversation_id <> $8
        or (state = 'waiting' and j.topic <> $2)
        or not exists (select 1 from "session" s where s.id = j.login and s."expiresAt" > clock_timestamp()))`,
    [id, result.topic, b.desk_enabled && available, b.connection_id, b.generation, b.desk_epoch, x.ownerId, x.conversationId]);
  if (!op.take && !op.requestId) return result;
  const job = (await t.query<{ state: string; epoch: string; login: string; request_id: string; command: string }>(
    `select state,epoch,login,request_id,command from external_desk_jobs where agent_id = $1 and connection_id = $2 and generation = $3
       and owner_id = $4 and conversation_id = $5 and (state in ${active} or state = 'waiting') order by (state <> 'waiting') desc, seq limit 1 for update`,
    [id, b.connection_id, b.generation, x.ownerId, x.conversationId])).rows[0];
  if (!job || (op.take ? job.state !== "waiting" || Number(job.epoch) !== op.epoch : job.request_id !== op.requestId || job.state === "waiting")) return result;
  const key = [id, job.request_id];
  // The computer's last word on an attempt it holds: it never ran (failed), it was stopped, or after a restart there was no sign of
  // it either queued or in the session (uncertain). Each ends the job, so the next line can be taken.
  if (op.report === "failed" || op.report === "stopped" || op.report === "uncertain") {
    await t.query("update external_desk_jobs set state = $3 where agent_id = $1 and request_id = $2", [...key, op.report]);
    return result;
  }
  if (job.state === "stopping") return result;
  if (!(await signedIn(t, x.ownerId, job.login, legal))) {
    await t.query("update external_desk_jobs set command = null, state = case when state = 'waiting' then 'signed_out' else 'stopping' end where agent_id = $1 and request_id = $2", key);
    return result;
  }
  if (op.take) {
    const handed = await t.query(
      `update external_desk_jobs set command = null, state = 'handed', handed_at = clock_timestamp(), lease_until = clock_timestamp() + $3 * interval '1 second'
        where agent_id = $1 and request_id = $2 and state = 'waiting' and created_at > clock_timestamp() - $4 * interval '1 hour' returning lease_until, clock_timestamp() as now`,
      [...key, DEADLINES.leaseSeconds, DEADLINES.ownHours]);
    if (!handed.rowCount) return result;
    result.leaseUntil = handed.rows[0].lease_until.getTime();
    result.serverNow = handed.rows[0].now.getTime();
    result.deliver = { requestId: job.request_id, text: job.command };
    return result;
  }
  const renewed = await t.query(
    `update external_desk_jobs set state = case when $3 then 'claimed' else state end,
      lease_until = clock_timestamp() + $4 * interval '1 second'
      where agent_id = $1 and request_id = $2 and lease_until > clock_timestamp() returning lease_until, clock_timestamp() as now`,
    [...key, op.report === "claimed", DEADLINES.leaseSeconds]);
  // Only silence ends the lease. A native task has no ordinary run's reply deadline. Give the Host both readings from
  // this write so neither a long exchange nor the difference between the two machines' clocks buys extra time.
  if (renewed.rowCount) {
    result.renewed = true;
    result.leaseUntil = renewed.rows[0].lease_until.getTime();
    result.serverNow = renewed.rows[0].now.getTime();
  }
  return result;
}

/** The same owner on any screen can act. Only that conversation's job is addressed. Neither endpoint ever constructs a new send. */
export function registerDeskRoutes(app: FastifyInstance, hub: HubControl): void {
  const api = app.withTypeProvider<ZodTypeProvider>();
  const { db } = app.deps;
  // A stop and a withdrawal have their own budget. A deliberate resend already spends the ordinary send budget.
  // Keep reads out of the shared address ceiling too, so even refused reads cannot spend the last place for Stop.
  const reads = perPrincipalLimit(app, 120);
  const controls = perPrincipalLimit(app, 120);
  const querystring = z.object({ seqs: z.string().regex(/^[1-9]\d{0,15}(,[1-9]\d{0,15}){0,99}$/).optional() });
  const readBudget = { max: Math.max(1, Math.round(1200 * app.deps.config.rateLimitScale)), timeWindow: "1 minute" };
  const schema = { params: z.object({ id: uuidParam }), querystring: z.object({}) };
  api.get("/api/conversations/:id/desk", { schema: { ...schema, querystring }, config: { rateLimit: readBudget } }, async (req, reply) => {
    const me = await requirePrincipal(req);
    await reads(req, me.id);
    const seqs = req.query.seqs?.split(",").map(Number) ?? [];
    reply.header("cache-control", "no-store");
    return db.tx(async (t) => {
      const x = await own(t, req.params.id, me.id);
      if (!x) throw notFound();
      const { b } = await binding(t, x);
      await expireDesk(t, x.agentId, seqs);
      // An ended line's one resend is the owner's message named after it, on whichever screen it was tapped.
      const jobs = await t.query(`select j.seq::text, j.request_id as "requestId", j.state, exists (select 1 from messages m where m.conversation_id = j.conversation_id
          and m.sender_id = j.owner_id and m.client_txn = 'resend-' || j.conversation_id || '-' || j.seq) as resent from external_desk_jobs j
        where j.conversation_id = $1 and j.owner_id = $2 and j.seq = any($3::bigint[]) and j.state <> 'done' order by j.seq`, [x.conversationId, me.id, seqs]);
      return { enabled: b?.desk_enabled ?? false, mode: b?.desk_mode ?? null, jobs: jobs.rows.map((r) => ({ ...r, seq: Number(r.seq) })) };
    });
  });
  for (const action of ["withdraw", "stop"]) {
    api.post(`/api/conversations/:id/desk/${action}`, { schema: { ...schema, body: z.strictObject({ requestId }) } }, async (req) => {
      const me = await requirePrincipal(req);
      await controls(req, me.id);
      const agent = await db.tx(async (t) => {
        const x = await own(t, req.params.id, me.id);
        if (!x) throw notFound();
        await binding(t, x);
        await expireDesk(t, x.agentId);
        await t.query(`update external_desk_jobs set state = case when state = 'waiting' then 'withdrawn' else 'stopping' end, command = null
          where conversation_id = $1 and owner_id = $2 and request_id = $3 and state in ('waiting','handed','claimed')`, [x.conversationId, me.id, req.body.requestId]);
        return x.agentId;
      });
      hub.deskWake?.(agent);
      return { ok: true };
    });
  }
  const unsubscribe = onSessionEnded(app, (_owner, login) => {
    // Sign-out can span several Agents. Serialize with each of their handouts before taking any job, in one
    // binding order across logins. The login is already gone and this callback never seeks an Agent lock.
    void db.tx(async (t) => {
      await t.query(`select xa.agent_id from external_agents xa where exists
        (select 1 from external_desk_jobs j where j.agent_id = xa.agent_id and j.login = $1 and j.state in ('waiting','handed','claimed'))
        order by xa.agent_id for update of xa`, [login]);
      return t.query(`update external_desk_jobs set state = case when state = 'waiting' then 'signed_out' else 'stopping' end, command = null
        where login = $1 and state in ('waiting','handed','claimed') returning agent_id`, [login]);
    })
      .then(({ rows }) => { for (const id of new Set<string>(rows.map((r) => r.agent_id))) hub.deskWake?.(id); })
      .catch(() => app.log.warn("desk sign-out wake failed"));
  });
  app.addHook("onClose", async () => unsubscribe());
}
