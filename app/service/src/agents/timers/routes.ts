import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { personZone } from "../../accounts/zone.ts";
import { currentMembership } from "../../conversations/store.ts";
import type { Db, Tx } from "../../db.ts";
import { AppError, notFound } from "../../errors.ts";
import { LEFT_GROUP_TITLE } from "../../memory/passage.ts";
import { userText, uuidParam } from "../../schemas.ts";
import { requirePrincipal } from "../../session.ts";
import { SAID_MAX } from "../exchange.ts";
import { NO_GROUP_TITLE } from "../runtime/prompt.ts";
import { listOwnedAgents, readOwnedAgent } from "../store.ts";
import { announceTimers } from "./announce.ts";
import { changeTimer, countFrom, lockTimer, ownerClock, resumeTimer, rewriteTimer, stopTimer, TIMER_COLUMNS, writeTimer, type NotWritten, type OwnerClock, type TimerRow } from "./store.ts";
import { ruleFrom } from "./tool.ts";
import { ruleOf, wallOf, type Rule } from "./when.ts";
import { couldRead } from "./words.ts";

/**
 * Timers on the web (design 2026-12-16, step 2 as built; README "An Agent's timers"): the line under an answer (`GET
 * /api/conversations/:id/timers`), the Agent's page (`GET /api/agents/:id/timers`), the page of all of a person's (「定时任务」, `GET
 * /api/timers`), one written there (`POST /api/timers`), and the three things a person does with one —
 * 停掉 (its owner anywhere; any current member of its group there), 继续 (its owner, after it paused because nobody read it) and 改
 * (its owner: under an answer the clock time, or a once's day and time; on the page what it does and all of its rule). No question
 * before any: each is done at once and can be done again.
 */

/**
 * What a person is shown of a timer. Never the owner's sentence in the chat: only the Agent's note of it, or the words its owner wrote on
 * the page (`what`) — and that only to whoever could see it asked for (its owner; a member whose stay began before the first of the
 * owner's lines it was made from), else null: the line without its label. Its rule is facts
 * on the owner's clock — the web says it in its own words and language. A member who is not its owner is shown a timer only while it runs,
 * and never why a moment did not run (`missed`), when it last ran or how a one-off ended: those are its owner's.
 */
export const timerView = z.object({
  id: z.string(),
  agentId: z.string(),
  conversationId: z.string(),
  /** Where it is, for the Agent's page: its owner's own chat, or a group by its title as the owner may read it now. */
  where: z.object({ own: z.boolean(), title: z.string().nullable() }),
  /**
   * The rule on its owner's clock: `repeat`, its clock `time` (`HH:MM`), a week's `weekdays` (1 Monday … 7 Sunday), a month's `day`, a
   * once's `date` (`YYYY-MM-DD`). What 改 starts from.
   */
  rule: z.object({
    repeat: z.enum(["once", "daily", "weekly", "monthly"]),
    time: z.string(),
    weekdays: z.array(z.number()).optional(),
    day: z.number().optional(),
    date: z.string().optional(),
  }),
  what: z.string().nullable(),
  state: z.enum(["on", "paused", "stopped", "done"]),
  why: z.enum(["unread", "owner", "member", "deleted", "left", "gone"]).nullable(),
  next: z.string().nullable(),
  last: z.string().nullable(),
  /** Why its last moment came to nothing; null while a reply that failed is being tried again: nobody knows yet that it will not come. */
  missed: z.enum(["paused", "no_model", "points", "failed"]).nullable(),
  /** Its owner's: whether a reply it made (a once: that of its moment) was posted (`posted`), one is still on its way (`pending`), or neither (null). */
  outcome: z.enum(["posted", "pending"]).nullable(),
  /** The reader owns its Agent: 改 and 继续 are theirs. */
  mine: z.boolean(),
});
export type TimerView = z.infer<typeof timerView>;

const timersPage = z.object({ timers: z.array(timerView) });
const idParams = z.object({ id: uuidParam });
const time = z.string().max(5);
const date = z.string().max(10);
/** A rule as the page's form has it: the shape a timer is shown in (`timerView`), whole. */
const wholeRule = z.discriminatedUnion("repeat", [
  z.strictObject({ repeat: z.literal("once"), date, time }),
  z.strictObject({ repeat: z.literal("daily"), time }),
  z.strictObject({ repeat: z.literal("weekly"), weekdays: z.array(z.number()).max(7), time }),
  z.strictObject({ repeat: z.literal("monthly"), day: z.number(), time }),
]);
/** What is to be done, in its owner's own words: as long as any one line of theirs is kept (exchange.ts). */
const words = userText(1, SAID_MAX);
const written = z.strictObject({ id: uuidParam, agentId: uuidParam, what: words, rule: wholeRule });
/** 改: under an answer the one field; on the page what was changed there, the words, the rule or both. What is not sent stays as it is. */
const change = z.union([
  z.strictObject({ time, date: date.optional() }),
  z.strictObject({ what: words, rule: wholeRule.optional() }),
  z.strictObject({ rule: wholeRule }),
]);

/**
 * The shared row read of the views: the timer, whether it is its Agent's own conversation, its title as the owner may read it, whether
 * its Agent is still in that room, and what became of the replies it made — of a once, the reply of its one moment: one that repeated
 * before it was changed to a once has older ones. In a group of Agents one whose moment has come and is not over is on its way too: it
 * waits there for its turn, with no reply made yet (fire.ts `toKeeper`).
 */
const VIEW_SQL = `select ${TIMER_COLUMNS}, t.conversation_id = ac.conversation_id as own,
                         case when t.conversation_id = ac.conversation_id then null
                              when exists (select 1 from memberships v where v.conversation_id = c.id and v.principal_id = t.owner_id and v.left_seq is null)
                              then coalesce(nullif(c.title, ''), '${NO_GROUP_TITLE}') else '${LEFT_GROUP_TITLE}' end as title,
                         (t.conversation_id = ac.conversation_id
                          or exists (select 1 from memberships s where s.conversation_id = t.conversation_id and s.principal_id = t.agent_id and s.left_seq is null)) as staying,
                         exists (select 1 from agent_runs x join messages pm on pm.conversation_id = x.conversation_id and pm.sender_id = x.agent_id and pm.client_txn = x.id::text
                                  where x.agent_id = t.agent_id and x.triggered_by = 'timed' and x.timed ->> 'id' = t.id::text
                                    and (t.rule ->> 'at' is null or (x.timed ->> 'at')::timestamptz = (t.rule ->> 'at')::timestamptz)) as posted,
                         ((c.type = 'agent_social' and t.state = 'on' and t.next_at <= now()) or exists (
                          select 1 from agent_runs x where x.agent_id = t.agent_id and x.triggered_by = 'timed' and x.timed ->> 'id' = t.id::text
                                    and x.status in ('queued', 'running'))) as pending
                    from agent_timers t join agent_conversations ac on ac.agent_id = t.agent_id join conversations c on c.id = t.conversation_id`;

type ViewRow = TimerRow & { own: boolean; title: string | null; staying: boolean; posted: boolean; pending: boolean };

/**
 * `r` as `reader` is shown it, on its owner's clock `zone`. `seesFrom`: where the reader's view of its room begins (their stay's joining
 * seq) — its note is shown only when every line it was made from came after that; null: from the start (its owner).
 */
function toView(r: ViewRow, zone: string, reader: string, seesFrom: number | null): TimerView {
  const rule = ruleOf(r.rule);
  const pad = (n: number) => String(n).padStart(2, "0");
  const at = rule?.repeat === "once" ? wallOf(Date.parse(rule.at), zone) : null;
  const shownRule: TimerView["rule"] =
    rule === null
      ? { repeat: "once", time: "00:00" }
      : rule.repeat === "once"
        ? { repeat: "once", time: `${pad(at!.h)}:${pad(at!.mi)}`, date: `${at!.y}-${pad(at!.m)}-${pad(at!.d)}` }
        : rule;
  const mine = r.owner_id === reader;
  const sees = mine || seesFrom === null || couldRead(r.said_seqs, seesFrom);
  return {
    id: r.id,
    agentId: r.agent_id,
    conversationId: r.conversation_id,
    where: { own: r.own, title: r.title },
    rule: shownRule,
    what: sees ? r.what : null,
    state: r.state,
    why: r.why,
    next: r.next_at?.toISOString() ?? null,
    last: mine ? (r.last_at?.toISOString() ?? null) : null,
    missed: mine && !(r.missed === "failed" && r.pending) ? r.missed : null,
    outcome: !mine ? null : r.posted ? "posted" : r.pending ? "pending" : null,
    mine,
  };
}

/** The rule `asked` for on the clock of `zone` (tool.ts `ruleFrom`, the one place that makes one), over `was` for what it leaves out. */
function ruleAsked(asked: Record<string, unknown>, was: Rule | null, zone: string, now: Date): Rule {
  const rule = ruleFrom(asked, was, zone, now);
  if (typeof rule === "string") throw new AppError(400, "invalid_request");
  return rule;
}

/** How many that ended a list goes on to show after those that run. */
const ENDED_SHOWN = 30;

/**
 * The timers of `ownerId`'s Agents `agentIds`, one list: `GET /api/timers` and `GET /api/agents/:id/timers`, and the file of their own data
 * (src/mydata/). Every one that is on or paused, the next one due first, then the latest of what ended (a short memory of it) — in the
 * rooms their Agents are still in.
 */
export async function timersOfAgents(db: Db, ownerId: string, agentIds: readonly string[]): Promise<TimerView[]> {
  const zone = await personZone(db, ownerId);
  const { rows } = await db.query<ViewRow>(
    `${VIEW_SQL} where t.owner_id = $2 and t.agent_id = any($1::uuid[]) and (t.state in ('on', 'paused') or t.id in (
         select e.id from agent_timers e where e.owner_id = $2 and e.agent_id = any($1::uuid[]) and e.state in ('stopped', 'done')
          order by e.changed_at desc, e.n desc limit ${ENDED_SHOWN}))
      order by (t.state in ('on', 'paused')) desc, case when t.state in ('on', 'paused') then t.next_at end, t.changed_at desc, t.n desc`,
    [agentIds, ownerId],
  );
  return rows.filter((r) => r.staying).map((r) => toView(r, zone, ownerId, null));
}

const NOT_WRITTEN: Record<NotWritten, string> = { past: "timer_past", full: "timer_full", deleted: "agent_deleted", not_offered: "not_offered" };

export function registerTimerRoutes(app: FastifyInstance, { now = () => new Date() }: { now?: () => Date } = {}): void {
  const { db } = app.deps;
  const api = app.withTypeProvider<ZodTypeProvider>();
  const changed = (conversationId: string) => announceTimers(db, app.realtime, app.log, conversationId);

  api.get("/api/agents/:id/timers", { schema: { params: idParams, response: { 200: timersPage } } }, async (req) => {
    const me = await requirePrincipal(req);
    const agent = await readOwnedAgent(db, me.id, req.params.id);
    if (!agent || agent.deleted) throw notFound();
    return { timers: await timersOfAgents(db, me.id, [agent.id]) };
  });

  api.get("/api/timers", { schema: { response: { 200: timersPage } } }, async (req) => {
    const me = await requirePrincipal(req);
    const mine = (await listOwnedAgents(db, me.id)).filter((a) => !a.deleted);
    return { timers: await timersOfAgents(db, me.id, mine.map((a) => a.id)) };
  });

  // 新建 on the page. Made at once; the same request again (`id`, the form's own) is the same timer.
  api.post("/api/timers", { schema: { body: written, response: { 201: timerView } } }, async (req, reply) => {
    const me = await requirePrincipal(req);
    const { id, agentId, what } = req.body;
    const clock = await ownerClock(db, me.id);
    const at = now();
    const rule = ruleAsked(req.body.rule, null, clock.zone, at);
    const made = await db.tx((t) => writeTimer(t, { id, agentId, ownerId: me.id, rule, what, clock, now: at }));
    if (made === null) throw notFound();
    if (typeof made === "string") throw new AppError(409, NOT_WRITTEN[made]);
    changed(made.conversation_id);
    return reply.code(201).send(await viewOf(id, clock.zone, me.id, null));
  });

  api.get("/api/conversations/:id/timers", { schema: { params: idParams, response: { 200: timersPage } } }, async (req) => {
    const me = await requirePrincipal(req);
    const stay = await currentMembership(db, req.params.id, me.id);
    if (!stay) throw notFound();
    // Its owner sees every timer of theirs there; any other member only those running now.
    const { rows } = await db.query<ViewRow>(
      `${VIEW_SQL} where t.conversation_id = $1 and (t.owner_id = $2 or t.state in ('on', 'paused')) order by t.created_at desc limit 200`,
      [req.params.id, me.id],
    );
    // Each in its owner's clock: the rule as it was set.
    const zones = new Map<string, string>();
    for (const r of rows) if (!zones.has(r.owner_id)) zones.set(r.owner_id, await personZone(db, r.owner_id));
    return { timers: rows.map((r) => toView(r, zones.get(r.owner_id)!, me.id, stay.joinedSeq)) };
  });

  /** Timer `id` as `reader` is shown it now (`toView`). */
  const viewOf = async (id: string, zone: string, reader: string, seesFrom: number | null): Promise<TimerView> => {
    const { rows } = await db.query<ViewRow>(`${VIEW_SQL} where t.id = $1`, [id]);
    return toView(rows[0]!, zone, reader, seesFrom);
  };

  /** One timer acted on under its row's lock, by `me`, and its view after. */
  const act = async (meId: string, id: string, fn: (t: Tx, row: TimerRow, clock: OwnerClock) => Promise<TimerRow | null>): Promise<TimerView> => {
    const done = await db.tx(async (t) => {
      const row = await lockTimer(t, id);
      if (row === null) throw notFound();
      const clock = await ownerClock(t, row.owner_id);
      const after = await fn(t, row, clock);
      // (Taken out of the group meanwhile: nothing there is theirs to read.)
      const seesFrom = row.owner_id === meId ? null : ((await currentMembership(t, row.conversation_id, meId))?.joinedSeq ?? Infinity);
      return { row: after ?? row, zone: clock.zone, changed: after !== null, seesFrom };
    });
    if (done.changed) changed(done.row.conversation_id);
    return viewOf(id, done.zone, meId, done.seesFrom);
  };

  /** Whether somebody who is not its owner may stop `row`: a current member of its group. */
  const stopsHere = async (t: Tx, row: TimerRow, meId: string): Promise<boolean> => {
    const own = await t.query("select 1 from agent_conversations where conversation_id = $1", [row.conversation_id]);
    return own.rowCount === 0 && (await currentMembership(t, row.conversation_id, meId)) !== null;
  };

  // 停掉: its owner anywhere; any current member of its group, there. Stopped already: as it is.
  api.post("/api/timers/:id/stop", { schema: { params: idParams, response: { 200: timerView } } }, async (req) => {
    const me = await requirePrincipal(req);
    return act(me.id, req.params.id, async (t, row) => {
      const owner = row.owner_id === me.id;
      if (!owner && !(await stopsHere(t, row, me.id))) throw notFound();
      if (row.state === "stopped" || row.state === "done") return null;
      return stopTimer(t, row.id, owner ? "owner" : "member");
    });
  });

  // 继续: its owner, after it paused because nobody read it. On again from now. And 撤销 beside 「已停掉」: whoever may stop it takes back a
  // stop of a moment ago — the owner anybody's, a member a member's —, never an old one, nor one whose words were taken back since.
  api.post("/api/timers/:id/resume", { schema: { params: idParams, response: { 200: timerView } } }, async (req) => {
    const me = await requirePrincipal(req);
    return act(me.id, req.params.id, async (t, row, clock) => {
      const owner = row.owner_id === me.id;
      const undo = row.just_stopped && row.said !== "" && (row.why === "member" || (owner && row.why === "owner"));
      if (!owner && !(undo && (await stopsHere(t, row, me.id)))) throw notFound();
      if (row.state === "on") return null;
      if (row.state !== "paused" && !undo) throw new AppError(409, "timer_ended");
      const count = countFrom(row, clock, now());
      if (count === null) throw new AppError(409, "timer_past");
      // (The same one asked for again since the stop runs already: not that one twice.)
      if (undo && "same" in (await changeTimer(t, row, ruleOf(row.rule)!, count))) throw new AppError(409, "timer_same");
      return resumeTimer(t, row.id, count);
    });
  });

  // 改: its owner — the clock time (a once's day too), or on the page what it does and all of its rule. On again at the next moment of the
  // new rule; the same as another running timer of the same words is refused (`timer_same`: it would be that one twice).
  api.patch("/api/timers/:id", { schema: { params: idParams, body: change, response: { 200: timerView } } }, async (req) => {
    const me = await requirePrincipal(req);
    return act(me.id, req.params.id, async (t, row, clock) => {
      if (row.owner_id !== me.id) throw notFound();
      if (row.state === "stopped" || row.state === "done") throw new AppError(409, "timer_ended");
      const { body } = req;
      const was = ruleOf(row.rule);
      const at = now();
      // (The one field names a day only for a once.)
      if ("time" in body && body.date !== undefined && was?.repeat !== "once") throw new AppError(400, "invalid_request");
      const rule = "time" in body ? was && ruleAsked(body, was, clock.zone, at) : body.rule ? ruleAsked(body.rule, null, clock.zone, at) : was;
      if (rule === null) throw new AppError(400, "invalid_request");
      const changed = await rewriteTimer(t, row, { rule, what: "what" in body ? body.what : row.what }, clock, at);
      if (changed === "past") throw new AppError(409, "timer_past");
      if ("same" in changed) throw new AppError(409, "timer_same");
      return changed;
    });
  });
}
