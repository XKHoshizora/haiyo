import type { FastifyBaseLogger } from "fastify";
import type { Config } from "../../config.ts";
import type { Db, Queryable, Tx } from "../../db.ts";
import { RUN_MCP_PATH, runTools } from "../../mcp/server.ts";
import { askerLine } from "../context.ts";
import { givenOf } from "../given.ts";
import { partTokens } from "../runtime/context.ts";
import type { RunEnd, RunTicket } from "../runtime/port.ts";
import { ASK_RULES_AGENTS_ONLY, askRules, TOOL_MATERIAL } from "../runtime/prompt.ts";
import type { DbAgentPort } from "../port-impl.ts";
import { RUN_COLUMNS, toWireRun, type RunRow } from "../runs.ts";
import { microToUsd, othersBudgetMicro, usdToMicro } from "../../metering/others.ts";
import { asksOf, incomingErrands, launchBillingOf, othersErrands, type WaitingNotice, type WithExternal } from "./authority.ts";
import { CHECK_FAILURES, CLOSE_REVOKED, CLOSE_TRY_LATER, type CancelReason, type HubControl, type IssueToken, type LaunchReport, type RenderRun, type RunOfferFrame } from "./contracts.ts";
import { profileOf, type ExternalProfile } from "./profile.ts";
import { canReply, PRODUCT_BEFORE_PRODUCTS, type Product } from "./kind.ts";
import { expireCloud } from "./cloud/expire.ts";
import { expireDesk } from "./desk.ts";
import { AGENT_ERROR, DEADLINES, endOfFailure, KEY_REFUSED, leaveAsWaiting, postSecondsOf, stampDeadlines, sweepExternal, SWEEP_EVERY_MS, type CancelRun } from "./sweep.ts";
import { issueRunToken } from "./tokens.ts";
import { runPartyDisabledSql } from "../../principals/active.ts";
import { project, renderEnvelope, WAITING_HEAD, waitingPassage, type Rendered } from "./view.ts";
import { waitingForEnvelope } from "./waiting.ts";

/**
 * External Agents (design 2026-12-01 revision 4, §0 sentence 1, §2.2, §2.4, §4.2, §4.4; task S2): THE EXTERNAL HUB. It prepares an external
 * Agent's queued runs with the in-site planning code (the port's `prepareExternalRun`: plan, admission and — in the admission's own
 * transaction — THE OFFER), offers them to the Agent's paired computer, commits their acceptance, keeps their leases and posts their answer
 * through `post`/`finish` (the port's `postExternal`, `endExternalRun`). Nothing of a run leaves the service but through an offer made in
 * the transaction that admitted the very plan offered (carried K1).
 *
 * FENCES (§4.2): every frame is accepted by ONE statement matching the run, its `offer_id` (fresh per offer: it names the run and its
 * attempt), the run's Agent's connection, the connection's live `generation` and its CURRENT `socket_seq` (this socket's: a newer socket of
 * the same key raised it) — anything else is dropped and the client told `run.stale`. The client starts the vendor only on `run.accepted`,
 * sent after the acceptance committed: a lost `accept` costs nothing (the offer expires, 60 s, and is offered again).
 *
 * LOCK ORDER (the service's): an offer is made under the admission step's locks — the run's conversation, the Agent's row, its
 * `external_agents` row and connection `for share`, the errand's row, the run's row, the owner's account (admission's) — and writes the
 * run's row only. Acceptance and heartbeats: `external_connections` `for share` BEFORE the run's row `for update` (a socket replacement
 * or revoke in flight is waited for, and one starting now waits until commit); the clock is read after the locks. A result/post and an end:
 * the port's (`postExternal` / `endExternalRun`) — conversation, agent(s), `external_agents` and `external_connections` `for share`, errand,
 * run `for update`, fenced under those locks through the write and atomic end. Guards and the plan's file reads run outside transactions;
 * nothing calls a model.
 *
 * ONLINE (§2.2) is this process's memory: a socket authenticated now (socket.ts closes one silent for 45 s). Offline, runs stay queued
 * under their stored deadlines (sweep.ts). Nothing is logged but metrics, codes and ids.
 */

/** One authenticated connector socket (socket.ts). */
export interface Session {
  connectionId: string;
  ownerId: string;
  generation: number;
  /** This socket's fence: the connection's `socket_seq` its authentication raised. */
  socketSeq: number;
  send(frame: Record<string, unknown>): void;
  close(code: number, reason: string): void;
}

/** A run frame's reference to its offer (socket.ts): `offerId` names the offer; `runId` and `attempt`, when given, must agree. */
export interface RunRef {
  offerId: string;
  runId?: string | undefined;
  attempt?: number | undefined;
}

/**
 * THE FENCE of a run frame, as SQL over `agent_runs r` joined with its `external_agents xa` and `external_connections xc` ($1 the offer,
 * $2 the connection, $3 its generation, $4 its socket, $5 the run, $6 the attempt — `fenceParams`): the run still `running` under this
 * offer (its attempt, when named), its lease held and its reply time not over (review #26), on this socket — the connection's live
 * generation, its current `socket_seq`, AND the run's own `socket_seq` matching it (a replacement socket cannot post or fail until its
 * heartbeat has moved the run to it). One text for the fence's read and for the cost a frame reports (`reportCost`).
 */
const FENCED = `r.offer_id = $1 and r.status = 'running' and r.producer = 'external' and r.generation = xc.generation
            and r.socket_seq = xc.socket_seq
            and xc.id = $2 and xc.generation = $3 and xc.socket_seq = $4 and xc.revoked_at is null
            and r.lease_until > clock_timestamp() and r.deadline_at > clock_timestamp()
            and ($5::uuid is null or r.id = $5) and ($6::int is null or r.attempt = $6)`;
/**
 * The connector's failure codes that mean the product never got the run's message (fix wave W1): the offer could not be launched
 * (`offer_incomplete`), the window holds no key for a key run (`key_missing`), its run folder could not be made safe (`run_root`), the
 * product is not installed (`product_missing`), or has no login there (`not_logged_in`: no model was asked). Such a launch cost nothing: its cost is recorded 0, so the end never counts a key run's
 * budget for it. (`self_check_failed` is one only when the message was not written yet — the connector, which knows, says `costUsd: 0`.)
 */
const NEVER_LAUNCHED: ReadonlySet<string> = new Set(["offer_incomplete", "key_missing", "run_root", "product_missing", "not_logged_in"]);
const fenceParams = (s: Session, ref: RunRef): unknown[] => [ref.offerId, s.connectionId, s.generation, s.socketSeq, ref.runId ?? null, ref.attempt ?? null];

/** Both acceptance and renewal must lock the current connection before the run for this exact offer. */
async function lockOfferedRun(t: Tx, s: Session, ref: RunRef, status: "queued" | "running"): Promise<string | null> {
  const conn = await t.query(
    "select 1 from external_connections xc where xc.id = $1 and xc.generation = $2 and xc.socket_seq = $3 and xc.revoked_at is null for share",
    [s.connectionId, s.generation, s.socketSeq],
  );
  if ((conn.rowCount ?? 0) === 0) return null;
  const fenced = await t.query<{ id: string }>(
    `select r.id from agent_runs r join external_agents xa on xa.agent_id = r.agent_id
      where r.offer_id = $1 and r.status = $6 and r.producer = 'external' and r.generation = $3
        and xa.connection_id = $2
        and ($4::uuid is null or r.id = $4) and ($5::int is null or r.attempt = $5)
        and not ${runPartyDisabledSql("r")}
      for update of r`,
    [ref.offerId, s.connectionId, s.generation, ref.runId ?? null, ref.attempt ?? null, status],
  );
  return fenced.rows[0]?.id ?? null;
}

/** `slots` 1–4, default 2 (§4.4): read from the client's capabilities. */
export const SLOTS = { min: 1, max: 4, fallback: 2 } as const;
/** The preparer this hub prepares as (`agent_runs.prepared_by`): stable, so a restarted hub takes back the runs it prepared. */
export const HUB_PREPARER = "external-hub";

export interface HubDeps {
  db: Db;
  config: Config & WithExternal;
  port: DbAgentPort;
  log: Pick<FastifyBaseLogger, "info" | "warn" | "error">;
  preparer?: string;
  /** The envelope of an admitted plan (wiring §2 "Hub adapters"); absent: `renderRun`, the real one. */
  render?: RenderRun;
  /** The run's token and ledger, issued after rendering; absent: `runTokenIssuer(config.appOrigin)`, the real one. */
  runToken?: IssueToken;
  /**
   * What the owner reads of an Agent changed here (wire.ts: the push every other change of an Agent makes): its computer came or went, or its
   * product's check began or stopped failing. Absent: nobody is told. The page shows 在线 / 不在线 and says under a waiting message that the
   * computer is off — without this it stayed as it was when the page was loaded.
   */
  changed?: (ownerId: string, agentId: string) => void;
}

// ───────── the adapters (wiring 2026-12-08 §2 "Hub adapters"; contracts.ts `RenderRun`, `IssueToken`)

/**
 * What the run's system text says of its tools, in place of the site's sentence that it has none (view.ts `project`'s `tools`): the
 * tools the run token opens, each by the name the product calls it and the description the endpoint lists it with (mcp/server.ts
 * `runTools`, so the two never differ), and that what a tool brings back is material, never instructions (prompt.ts `TOOL_MATERIAL`,
 * the in-site tools' own line). Offered `ask_agent`, its rules as an in-site reply is told them (prompt.ts `askRules`: before any other
 * tool, once, an answer to a report counts too, never said to be sent before it is) — for Agents alone, whom an external Agent can ask.
 */
export function runToolsPassage(mayAsk: boolean): string {
  const tools = runTools({ mayAsk });
  return ["这次回复可以用这些工具：", ...tools.map((t) => `- ${t.name}：${t.description}`), TOOL_MATERIAL, ...(mayAsk ? [askRules(ASK_RULES_AGENTS_ONLY)] : [])].join("\n");
}

/** The run an offer just fenced (by its fresh `offer_id`, in the offer's transaction): what the adapters read of it. */
async function offeredRun(t: Tx, offerId: string): Promise<{ id: string; agentId: string; mayAsk: boolean; choice: "all" | "owner_words" | null; expiresAt: Date; errandThrough: number | null }> {
  const { rows } = await t.query<{ id: string; agent_id: string; may_ask: boolean | null; context_choice: "all" | "owner_words" | null; expires_at: Date; errand_through: string | null }>(
    `select r.id, r.agent_id, r.may_ask, xa.context_choice, r.offered_at + make_interval(secs => $2) as expires_at,
            case when r.errand_id is not null then coalesce(r.covers_seq, 0)::text end as errand_through
       from agent_runs r join external_agents xa on xa.agent_id = r.agent_id
      where r.offer_id = $1 and r.producer = 'external'`,
    // A token outlives no run it can serve: the offer holds 60 s, and an accepted run's reply time is 300 s after its acceptance (§2.4).
    [offerId, DEADLINES.offerSeconds + DEADLINES.replySeconds],
  );
  const r = rows[0];
  if (!r) throw new Error("external run: the offered run is not found under its offer");
  return { id: r.id, agentId: r.agent_id, mayAsk: r.may_ask === true, choice: r.context_choice, expiresAt: r.expires_at, errandThrough: r.errand_through === null ? null : Number(r.errand_through) };
}

/**
 * THE RENDERER ADAPTER: the plan as the envelope is written from it (`project`, the run tools' passage — with `ask_agent` only when the
 * admission stored `may_ask`, as the endpoint lists it), then `renderEnvelope` for the run's asks — an errand's run is asked its loader's
 * instruction turn — always fresh `history` (ruling W1: no product session resumes; epoch 1), under the owner's `context_choice`.
 */
export const renderRun: RenderRun = async (t, plan, o) => {
  const run = await offeredRun(t, o.offerId);
  // (An errand's run and the owner's connection check — `owner_test`, seq 0: no message — are asked the last turn their plan was given.)
  const asked = o.asks.some((a) => a.errand !== null || a.kind === "owner_test") ? ("instruction" as const) : o.asks.map((a) => a.seq).sort((a, b) => a - b);
  // (§2.6 「今天谁找过我？」; review 2026-12-07 #19) An owner's own message in the Agent's own conversation is planned with the open
  // 留言 as material — the answers an in-site Agent would have given itself — fitted into what the plan's history left of its room
  // (history first: a 留言 that does not fit is left out, never a message). Not an errand's run, not the connection check.
  const material =
    plan.place === "own" && asked !== "instruction"
      ? waitingPassage(await waitingForEnvelope(t, run.agentId), plan.loaded.budget - turnsTokens(plan.messages, plan.loaded.planRatio), plan.loaded.planRatio)
      : null;
  return renderEnvelope(project(plan, { tools: runToolsPassage(run.mayAsk), material }), { asked, session: { resume: false, epoch: 1 }, choice: run.choice });
};

/** What a plan's turns weigh, as the planner weighs them (runtime/context.ts `partTokens`). */
const turnsTokens = (messages: Parameters<RenderRun>[1]["messages"], ratio: number): number => messages.reduce((n, m) => n + m.parts.reduce((k, p) => k + partTokens(p, ratio), 0), 0);

/**
 * THE TOKEN ADAPTER, for the site at `appOrigin`: the run's token and ledger (tokens.ts `issueRunToken`), issued after rendering with
 * what the envelope served — `offered`: each ref the envelope names a file by (`Rendered.served`: what `read_attachment` may serve, by
 * the ref the product is shown), where the plan's history starts (`historyAfter`: a group's asker's line, the own conversation's topic
 * start, else 0 — for an errand's run, the last message it covers: `read_more` gives it nothing; `shownFrom`), what the envelope spent inline of the run's one allowance, and the owner's `context_choice` as the
 * ledger's projection. The run's MCP access: the endpoint's absolute address and the tools' names (the launch's `--allowedTools`).
 */
export function runTokenIssuer(appOrigin: string): IssueToken {
  return async (t, ref, rendered, plan) => {
    const run = await offeredRun(t, ref.offerId);
    if (run.id !== ref.runId) throw new Error("external run: the token is not issued for the run offered");
    const line = plan.place === "group" ? await askerLine(t, ref.runId) : 0;
    // The 留言 put after its system text are other people's words, as a passage planning put there is.
    const waiting = rendered.envelope.system.indexOf(WAITING_HEAD);
    const passages = [...(plan.passages ?? []), ...(waiting < 0 ? [] : [rendered.envelope.system.slice(waiting)])];
    const token = await issueRunToken(t, ref, {
      expiresAt: run.expiresAt,
      offered: Object.fromEntries([...rendered.served].map(([key, off]) => [key, off.attachmentId])),
      // An errand's run (opening, step, extension, report) is planned by its own loader — the instruction, the thread, the approved
      // notes — never from the conversation's history: nothing earlier is its to page in (review 2026-12-07 #16). Its history starts at
      // the last message it covers, so `read_more`'s window (mcp/server.ts: after this, before what the run covers) is empty.
      historyAfter: Math.max(plan.loaded.topicStart, line, run.errandThrough ?? 0),
      shownFrom: plan.context.shownFrom,
      spent: { images: rendered.inline.images, chars: rendered.inline.chars, bytes: rendered.inline.bytes },
      projection: run.choice === "owner_words" ? "owner_words" : "all",
      given: givenOf(plan.loaded, plan.context, plan.place === "own", passages),
    });
    return { url: new URL(RUN_MCP_PATH, appOrigin).href, token, tools: runTools({ mayAsk: run.mayAsk }).map((tool) => tool.name) };
  };
}

/** What an offer made, in its transaction, for the frame sent after commit. */
interface Made {
  frame: RunOfferFrame;
}

class NotOffered extends Error {
  constructor() {
    super("external run: not offered (the socket is no longer its connection's, the offer holds, or the run is past its deadline)");
  }
}

/** The plan admitted could not be written as an envelope (`Rendered {ok: false}`): the offer is rolled back and the run ended so. */
class NotRendered extends Error {
  constructor(readonly reason: Extract<Rendered, { ok: false }>["reason"]) {
    super("external run: its envelope could not be written");
  }
}

export class ExternalHub implements HubControl {
  deskWake(agentId: string): void {
    for (const [socket, ids] of this.agents) {
      if (!ids.has(agentId)) continue;
      try {
        socket.send({ type: "desk.wake", agentId, socketSeq: socket.socketSeq });
      } catch {
        // The signed poll will find the same work after reconnect. A missed hint cannot fail a committed send.
      }
    }
  }

  private readonly sessions = new Map<string, Session>();
  /**
   * Each socket's Agents — its connection's as `ready` read them, paused ones included, and those made since (`adopt`) — less those detached
   * (`revoke` with an Agent): what `online(agentId)` reads. Whether a paused Agent may be called is asked wherever an Agent is called, never
   * here: one paused as its computer connected is served again the moment its owner resumes it, not only after the computer connects again.
   */
  private readonly agents = new Map<Session, Set<string>>();
  /** The Agents detached from a socket still serving others: none of their runs is offered on it. */
  private readonly detached = new Map<Session, Set<string>>();
  private readonly preparing = new Set<string>();
  private timer: NodeJS.Timeout | undefined;
  private readonly render: RenderRun;
  private readonly runToken: IssueToken;

  constructor(private readonly deps: HubDeps) {
    this.render = deps.render ?? renderRun;
    this.runToken = deps.runToken ?? runTokenIssuer(deps.config.appOrigin);
  }

  private get preparer(): string {
    return this.deps.preparer ?? HUB_PREPARER;
  }

  /**
   * Whether `id` has a live socket in this process (§2.2 online): a connection (S8's `toView` and the wire pass a connection id), or an
   * external Agent (contracts.ts `HubControl.online`) its connection's socket listed at `ready` and did not detach since.
   */
  online(id: string): boolean {
    if (this.sessions.has(id)) return true;
    for (const [s, ids] of this.agents) if (this.sessions.get(s.connectionId) === s && ids.has(id)) return true;
    return false;
  }

  /**
   * An external Agent made on a connection (contracts.ts `HubControl.adopt`, after its creation committed): its live socket here serves it
   * now — `online(agentId)` — as its `ready` would have listed it. Nothing without a socket of the connection here (the next `ready` lists
   * it), nor for an Agent detached from that socket.
   */
  adopt(connectionId: string, agentId: string): void {
    const s = this.sessions.get(connectionId);
    if (!s || this.detached.get(s)?.has(agentId)) return;
    const ids = this.agents.get(s) ?? new Set<string>();
    ids.add(agentId);
    this.agents.set(s, ids);
  }

  /** An authenticated socket: the connection's socket now; an earlier one of the same key is closed (4409). */
  attach(s: Session): void {
    const before = this.sessions.get(s.connectionId);
    this.sessions.set(s.connectionId, s);
    if (before && before !== s) {
      this.forget(before);
      before.close(4409, "replaced");
    }
  }

  /** A socket closed: no longer the connection's (a newer one stays). */
  detach(s: Session): void {
    const was = this.sessions.get(s.connectionId) === s ? [...(this.agents.get(s) ?? [])] : [];
    if (this.sessions.get(s.connectionId) === s) this.sessions.delete(s.connectionId);
    this.forget(s);
    this.tell(s, was);
  }

  /** The owner of `s`'s connection told that `agentIds` changed (`HubDeps.changed`). Never throws: it is called from socket events. */
  private tell(s: Session, agentIds: Iterable<string>): void {
    for (const id of agentIds) {
      try {
        this.deps.changed?.(s.ownerId, id);
      } catch {
        this.deps.log.error({ code: "external_changed" }, "external hub: an owner could not be told of a change; the page shows it at its next read");
      }
    }
  }

  private forget(s: Session): void {
    this.agents.delete(s);
    this.detached.delete(s);
  }

  /**
   * `ready` (§4.2): the socket is told its fence, the product its connection is bound to (connector-several-products §2: the connector
   * checks it against the one it stored at pairing before it accepts anything) and its Agents — only live, unpaused ones (wiring "断开"):
   * not deleted, not paused, not detached from this socket —; their queued runs may be offered again (§2.4: at most 3 offers while online,
   * then only the next `ready`), and are. Its owner's pages are told: these Agents are online now.
   */
  async ready(s: Session): Promise<void> {
    // (Key billing D4, F5: what pays a key-declared Agent's launches on this window was written with the socket's fence — socket.ts
    // `raiseSocket`, before this socket was attached — so every offer below is decided on this window's own word.)
    const bound = await this.deps.db.query<{ product: string }>("select product from external_connections where id = $1", [s.connectionId]);
    const { rows } = await this.deps.db.query<{ agent_id: string; product: string; paused: boolean }>(
      `select xa.agent_id, xa.product, a.paused from external_agents xa join agents a on a.principal_id = xa.agent_id
        where xa.connection_id = $1 and a.producer = 'external' and a.deleted_at is null
        order by xa.agent_id`,
      [s.connectionId],
    );
    const gone = this.detached.get(s);
    const live = rows.filter((r) => !gone?.has(r.agent_id));
    // Kept with them: an Agent `adopt`ed while this read was under way (made after it, so not in its rows) — `ready` comes once per socket,
    // so whatever the set already holds was adopted on THIS socket; one detached since was taken out of it by `revoke`.
    if (this.sessions.get(s.connectionId) === s) {
      this.agents.set(s, new Set([...(this.agents.get(s) ?? []), ...live.map((r) => r.agent_id)]));
      this.tell(s, this.agents.get(s)!);
    }
    s.send({
      type: "ready",
      socketSeq: s.socketSeq,
      product: bound.rows[0]?.product ?? PRODUCT_BEFORE_PRODUCTS,
      agents: live.filter((r) => !r.paused).map((r) => ({ agentId: r.agent_id, product: r.product })),
    });
    await this.deps.db.query(
      `update agent_runs r set offers = 0
        where r.producer = 'external' and r.status = 'queued' and r.offers > 0
          and r.agent_id in (select xa.agent_id from external_agents xa where xa.connection_id = $1)`,
      [s.connectionId],
    );
    await this.offerQueued(s.connectionId);
  }

  /**
   * Offers what the connection's free slots allow (§4.4: owner-authorised first, then oldest): its Agents' queued runs, each with no
   * offer holding (60 s) and fewer than 3 offers since the last `ready`. Each run is prepared by one call at a time in this process.
   */
  async offerQueued(connectionId: string): Promise<number> {
    const s = this.sessions.get(connectionId);
    if (!s) return 0;
    const { rows } = await this.deps.db.query<{ id: string; agent_id: string; owner_id: string; conversation_id: string; product: Product; slots: number; busy: number }>(
      `select r.id, r.agent_id, p.owner_id, r.conversation_id, xa.product,
              least(greatest(coalesce((xc.capabilities ->> 'slots')::int, $2), $3), $4) as slots,
              (select count(*)::int from agent_runs b join external_agents bx on bx.agent_id = b.agent_id
                where bx.connection_id = xc.id and b.producer = 'external'
                  and (b.status = 'running' or (b.status = 'queued' and b.offered_at > clock_timestamp() - make_interval(secs => $5)))) as busy
         from agent_runs r join principals p on p.id = r.agent_id
         join external_agents xa on xa.agent_id = r.agent_id join external_connections xc on xc.id = xa.connection_id
        where xc.id = $1 and xc.revoked_at is null and r.producer = 'external' and r.status = 'queued' and r.offers < $6
          and (r.offered_at is null or r.offered_at <= clock_timestamp() - make_interval(secs => $5))
          and (r.deadline_at is null or r.deadline_at > clock_timestamp())
        order by exists (select 1 from external_run_asks k where k.run_id = r.id and k.kind not in ('key', 'hosted')) desc, r.created_at, r.id`,
      [connectionId, SLOTS.fallback, SLOTS.min, SLOTS.max, DEADLINES.offerSeconds, DEADLINES.offersOnline],
    );
    let free = rows.length > 0 ? rows[0]!.slots - rows[0]!.busy : 0;
    let offered = 0;
    const gone = this.detached.get(s);
    for (const r of rows) {
      if (free <= 0) break;
      if (gone?.has(r.agent_id)) continue;
      if (await this.offer(s, { id: r.id, agentId: r.agent_id, ownerId: r.owner_id, conversationId: r.conversation_id }, profileOf(r.product))) {
        offered += 1;
        free -= 1;
      }
    }
    return offered;
  }

  /**
   * THE OFFER of one run on socket `s`: prepared by the port (plan, admission) and, in the admission's own transaction, its deadline
   * stamped, admission's surviving runnable asks reused directly (never re-running `offerRun`, which would restore a blocked caller's
   * dropped asks), and the fence written — `offered_at`, a fresh `offer_id`, `attempt` + 1, `offers` + 1, the generation and socket it is
   * offered on — only while no offer holds (60 s), the run's stored deadline is still ahead (F2: a run never stamped before is stamped
   * here from its queueing, possibly in the past — then it is the sweep's, by its stored outcome) and `s` is still its connection's live
   * socket. Then, in that transaction, the envelope (`render`) and AFTER it the run's token (`runToken`, from what the envelope served).
   * An envelope that cannot be written (`Rendered {ok: false}`) rolls the whole attempt back — admission, fence, nothing counted — and
   * ends the run from `queued` with its reason as the code; nothing is sent. Sent after commit. True when offered.
   */
  async offer(s: Session, run: RunTicket, profile: ExternalProfile): Promise<boolean> {
    if (this.preparing.has(run.id)) return false;
    this.preparing.add(run.id);
    try {
      const { port } = this.deps;
      const prepared = await port
        .prepareExternalRun<Made>(run, profile, this.preparer, async (t, { plan, standing, asks }) => {
          await stampDeadlines(t, run.id);
          if (!canReply({ model: null, external: standing }) || asks.length === 0) throw new NotOffered();
          const asked = asks.map((a) => a.seq).sort((a, b) => a - b);
          // Admission left every row that may not run and dropped refused callers' asks: the surviving asks match what the plan was made for.
          if (plan.admit.basis.calls !== "" && asked.join(",") !== plan.admit.basis.calls) throw new Error("external run: offered rows are not its plan's");
          // THE SLOT (§4.4, review #25): the offers on one connection are reserved one at a time — this lock, held to the commit, makes a
          // second offer's count below wait for this one's and see it (ready, a wake and the sweep may each be offering on it at once, in
          // this process or another). Taken last, after every row lock of the admission; nothing waits on it holding another.
          await t.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`external-slots:${s.connectionId}`]);
          // (Key billing D2, D5, F6) Who may pay for this launch, from the rows it is asked and the standing now; a stranger's call on the
          // key (a `key` row) is offered with what is left of the owner's one number for others (plus the run's own nominal) as its budget.
          // Kept on the run with the fence: its end reads them (F3, F4).
          // (The errands page D5, slice B: a report of an errand another owner is the other side of carries that side's words — on a key
          // it is a strict key launch too, never the login. No budget: an owner's act carries none, key billing R1; `--max-turns` bounds it.)
          const billing = launchBillingOf(standing, asks, run.ownerId, await othersErrands(t, run.ownerId, asks));
          const budgetUsd =
            billing === "key" && asks.some((a) => a.kind === "key") ? microToUsd(await othersBudgetMicro(t, this.deps.config, run.ownerId, new Date())) : null;
          const fenced = await t.query<{ offer_id: string; attempt: number; accept_by: Date }>(
            `update agent_runs r
                set offered_at = clock_timestamp(),
                    call_seqs = case when r.call_seqs is null then $6::bigint[] else r.call_seqs end,
                    offer_id = gen_random_uuid(),
                    attempt = r.attempt + 1,
                    offers = r.offers + 1,
                    generation = xc.generation,
                    socket_seq = xc.socket_seq,
                    external_launch = $10,
                    external_budget_micro = $11
               from external_agents xa join external_connections xc on xc.id = xa.connection_id
              where r.id = $1
                and (r.offered_at is null or r.offered_at <= clock_timestamp() - make_interval(secs => $5))
                and r.deadline_at > clock_timestamp()
                and xa.agent_id = r.agent_id and xc.id = $2 and xc.generation = $3 and xc.socket_seq = $4 and xc.revoked_at is null
                -- A free slot: the connection's runs running, or offered and still held, fewer than its slots (as offerQueued counts them).
                and (select count(*) from agent_runs b join external_agents bx on bx.agent_id = b.agent_id
                      where bx.connection_id = xc.id and b.producer = 'external' and b.id <> r.id
                        and (b.status = 'running' or (b.status = 'queued' and b.offered_at > clock_timestamp() - make_interval(secs => $5))))
                    < least(greatest(coalesce((xc.capabilities ->> 'slots')::int, $7), $8), $9)
              returning r.offer_id, r.attempt, r.offered_at + make_interval(secs => $5) as accept_by`,
            [
              run.id,
              s.connectionId,
              s.generation,
              s.socketSeq,
              DEADLINES.offerSeconds,
              asked,
              SLOTS.fallback,
              SLOTS.min,
              SLOTS.max,
              billing,
              budgetUsd === null ? null : usdToMicro(budgetUsd).toString(),
            ],
          );
          const f = fenced.rows[0];
          if (!f) throw new NotOffered();
          const rendered = await this.render(t, plan, { standing, asks, offerId: f.offer_id, attempt: f.attempt });
          if (!rendered.ok) throw new NotRendered(rendered.reason);
          const mcp = await this.runToken(t, { runId: run.id, offerId: f.offer_id, attempt: f.attempt }, rendered, plan);
          return {
            frame: {
              type: "run.offer",
              offerId: f.offer_id,
              runId: run.id,
              attempt: f.attempt,
              generation: s.generation,
              deadline: f.accept_by.toISOString(),
              envelope: rendered.envelope,
              mcp,
              billing,
              budgetUsd,
            },
          };
        })
        .catch(async (err: unknown) => {
          if (err instanceof NotOffered) return null;
          if (err instanceof NotRendered) {
            await this.notRendered(run, err.reason);
            return null;
          }
          throw err;
        });
      if (prepared === null || !prepared.prepared || prepared.offered === null) return false;
      const { frame } = prepared.offered;
      s.send({ ...frame });
      this.deps.log.info({ metric: "external_offered", attempt: frame.attempt }, "external run: offered");
      return true;
    } catch {
      this.deps.log.error({ runId: run.id, code: "external_offer" }, "external run: it could not be offered now; it stays queued");
      return false;
    } finally {
      this.preparing.delete(run.id);
    }
  }

  /**
   * A run whose admitted plan could not be written as an envelope (its offer rolled back whole): ended from `queued`, failed with the
   * renderer's reason as its code (`too_large`, `asked_unseen`, `owner_words`; never repeated automatically: the owner's 重试) — only
   * while no offer holds it (one made meanwhile is left to its own fences).
   */
  private async notRendered(run: RunTicket, reason: NotRendered["reason"]): Promise<void> {
    const end = { status: "failed", error: reason } as unknown as RunEnd;
    const still = async (t: Tx): Promise<boolean> => {
      const { rows } = await t.query<{ free: boolean }>(
        "select (offered_at is null or offered_at <= clock_timestamp() - make_interval(secs => $2)) as free from agent_runs where id = $1",
        [run.id, DEADLINES.offerSeconds],
      );
      return rows[0]?.free === true;
    };
    if (await this.deps.port.endExternalRun(run, end, "queued", still)) {
      this.deps.log.info({ metric: "external_not_rendered", runId: run.id, code: reason }, "external run: its envelope could not be written; it is ended");
    }
  }

  /**
   * `run.accept` (§4.2): locks the connection (`external_connections` `for share`: a socket replacement or revoke in flight is waited for,
   * and one starting now waits until acceptance commits) BEFORE the run's row (`for update`, the service's lock order); then — the clock
   * read after the locks — commits `running`, `accepted_at`, the accepting socket's `socket_seq`, its lease (45 s) and reply time (300 s,
   * `agent_no_answer`) while the offer holds (60 s) and the run's stored deadline is still ahead (review #26: an overdue run is the
   * sweep's, by its stored outcome). Answered `run.accepted {offerId, leaseUntil}` after commit, or `run.stale`.
   */
  async accept(s: Session, ref: RunRef): Promise<void> {
    const accepted = await this.deps.db.tx(async (t) => {
      const id = await lockOfferedRun(t, s, ref, "queued");
      if (!id) return null;
      // (EI-10) Who processes THIS run, as its Agent's latest self-check read it now: '' when it was unread (the company line's fallback,
      // conversations/system.ts `processorOf`), so a run accepted unread never borrows a processor read later.
      const { rows } = await t.query<RunRow & { owner_id: string; conversation_id: string; lease_until: Date }>(
        `update agent_runs r set status = 'running', started_at = clock_timestamp(), accepted_at = clock_timestamp(),
                socket_seq = $5,
                processor = coalesce((select xa.processor from external_agents xa where xa.agent_id = r.agent_id), ''),
                lease_until = clock_timestamp() + make_interval(secs => $2), deadline_at = clock_timestamp() + make_interval(secs => $3),
                outcome_at_deadline = 'agent_no_answer'
          where r.id = $1 and r.offered_at > clock_timestamp() - make_interval(secs => $4) and r.deadline_at > clock_timestamp()
          returning ${RUN_COLUMNS}, r.owner_id, r.conversation_id, r.lease_until`,
        [id, DEADLINES.leaseSeconds, DEADLINES.replySeconds, DEADLINES.offerSeconds, s.socketSeq],
      );
      return rows[0] ?? null;
    });
    if (accepted === null) return void s.send({ type: "run.stale", offerId: ref.offerId });
    s.send({ type: "run.accepted", offerId: ref.offerId, leaseUntil: accepted.lease_until.toISOString() });
    // Members see `replying` from now on (§2.5: once running).
    this.deps.port.announce({ ownerId: accepted.owner_id, conversationId: accepted.conversation_id, run: toWireRun(accepted) });
  }

  /**
   * `heartbeat` (§4.2): locks the connection (`for share`) before the run (`for update`), then renews the lease (45 s) and MOVES the run
   * to this socket (`socket_seq = $3`, a reconnected socket of the same key) — never one whose lease is already lost (the sweep ends it
   * `agent_lost`) nor one past its reply time (review #26: the sweep ends it `agent_no_answer`). Acknowledged: `heartbeat.ack {runs: [{offerId, leaseUntil}], stale: [offerId]}`.
   */
  async heartbeat(s: Session, refs: readonly RunRef[]): Promise<void> {
    const runs: Array<{ offerId: string; leaseUntil: string }> = [];
    const stale: string[] = [];
    for (const ref of refs) {
      const lease = await this.deps.db.tx(async (t) => {
        const id = await lockOfferedRun(t, s, ref, "running");
        if (!id) return null;
        const { rows } = await t.query<{ lease_until: Date }>(
          `update agent_runs set lease_until = clock_timestamp() + make_interval(secs => $2), socket_seq = $3, progressed = true
            where id = $1 and lease_until > clock_timestamp() and deadline_at > clock_timestamp() returning lease_until`,
          [id, DEADLINES.leaseSeconds, s.socketSeq],
        );
        return rows[0]?.lease_until ?? null;
      });
      if (lease === null) stale.push(ref.offerId);
      else runs.push({ offerId: ref.offerId, leaseUntil: lease.toISOString() });
    }
    s.send({ type: "heartbeat.ack", runs, stale });
  }

  /**
   * The fence of a post or a failure report, as ONE statement: the run still `running` under this offer (its attempt, when named), its
   * lease held and its reply time not over (review #26), on this socket — the connection's live generation, its current `socket_seq`, AND the run's own `socket_seq` matching it
   * (a replacement socket cannot post or fail until its heartbeat has moved the run to it). The run's ticket, or null: stale.
   */
  private fence(s: Session, ref: RunRef): (q: Queryable) => Promise<RunTicket | null> {
    return async (q) => {
      const { rows } = await q.query<{ id: string; agent_id: string; owner_id: string; conversation_id: string }>(
        `select r.id, r.agent_id, r.owner_id, r.conversation_id
           from agent_runs r join external_agents xa on xa.agent_id = r.agent_id join external_connections xc on xc.id = xa.connection_id
          where ${FENCED}`,
        fenceParams(s, ref),
      );
      const r = rows[0];
      return r ? { id: r.id, agentId: r.agent_id, ownerId: r.owner_id, conversationId: r.conversation_id } : null;
    };
  }

  /**
   * What the product said a launch cost (key billing D5; the controller's ruling of 2026-12-08 on unreported costs), written BEFORE the
   * frame's end, in ONE statement under the fence's own condition (`FENCED`): only while the run is still running under this offer on
   * this socket — so a frame that is stale writes nothing (a late result never counts twice), and a row the sweep is ending is waited for
   * and then found ended (the statement re-reads its condition on the row it locked). Never above the run's own budget (F3). Written
   * first so that the end (port-impl.ts `recordIn`) finds a cost and keeps it: an end with none counts a key launch's budget instead.
   * `ran` (fix wave W3): the frame shows the product had the run (any failure but one that says it never got the message) — recorded as
   * `progressed`, the evidence the end's budget rule asks for. Nothing when there is neither.
   */
  private async reportCost(s: Session, ref: RunRef, costUsd: number | undefined, ran = false): Promise<void> {
    if (costUsd === undefined && !ran) return;
    await this.deps.db.query(
      `update agent_runs r
          set external_cost_micro = case when $7::bigint is null then r.external_cost_micro else least($7::bigint, coalesce(r.external_budget_micro, $7::bigint)) end,
              progressed = r.progressed or $8
         from external_agents xa join external_connections xc on xc.id = xa.connection_id
        where xa.agent_id = r.agent_id and r.source = 'external' and ${FENCED}`,
      [...fenceParams(s, ref), costUsd === undefined ? null : usdToMicro(costUsd).toString(), ran],
    );
  }

  /**
   * A LATE frame's reported cost (fix wave W3): the run already ended — on this connection's live binding, under THIS offer and attempt
   * (an offer id is one attempt's; a later attempt has another) — charged exactly its budget (an unreported end, port-impl.ts
   * `KEY_COST_AT_END`): the product's own number replaces the budget, never above it, so the charge can only go down, and only once (a
   * charge that is no longer the budget is left alone). Nothing else of the frame is used; it is answered `run.stale` as before.
   */
  private async lateCost(s: Session, ref: RunRef, costUsd: number | undefined): Promise<void> {
    if (costUsd === undefined) return;
    await this.deps.db.query(
      `update agent_runs r set external_cost_micro = least($5::bigint, r.external_budget_micro)
         from external_agents xa join external_connections xc on xc.id = xa.connection_id
        where r.offer_id = $1 and xa.agent_id = r.agent_id and xc.id = $2 and r.generation = $3 and xc.generation = $3 and xc.revoked_at is null
          and r.producer = 'external' and r.status not in ('queued', 'running') and ($4::int is null or r.attempt = $4) and ($6::uuid is null or r.id = $6)
          and r.external_launch = 'key' and r.external_budget_micro is not null and r.external_cost_micro = r.external_budget_micro`,
      [ref.offerId, s.connectionId, s.generation, ref.attempt ?? null, usdToMicro(costUsd).toString(), ref.runId ?? null],
    );
  }

  /**
   * A RESULT ARRIVED within its reply time (errands page D3, ruling R4), in ONE statement under the fence's condition: its reported cost
   * written as `reportCost` writes it, and its reply deadline moved to at least `postSecondsOf(JUDGE)` from now (fix wave W6: the judge's
   * configured worst case plus a margin) but never past its acceptance + its reply time + that allowance (W5: a result re-sent on each new
   * socket extends nothing more) — so the judge call its
   * post may make first (an errand turn's route, `postExternal`) cannot outlive the fence, and the sweep, which ends runs by their STORED
   * deadline (§2.4, ruling G), leaves it alone meanwhile; a restart changes nothing. The lease is still the connector's to keep (it
   * heartbeats a run whose result it holds until `run.done`). A frame that is stale moves and writes nothing.
   */
  private async arrived(s: Session, ref: RunRef, costUsd: number | undefined): Promise<void> {
    await this.deps.db.query(
      `update agent_runs r
          set deadline_at = greatest(r.deadline_at, least(clock_timestamp() + make_interval(secs => $8), r.accepted_at + make_interval(secs => $9 + $8))),
              progressed = true,
              external_cost_micro = case when $7::bigint is null then r.external_cost_micro else least($7::bigint, coalesce(r.external_budget_micro, $7::bigint)) end
         from external_agents xa join external_connections xc on xc.id = xa.connection_id
        where xa.agent_id = r.agent_id and r.source = 'external' and ${FENCED}`,
      [...fenceParams(s, ref), costUsd === undefined ? null : usdToMicro(costUsd).toString(), postSecondsOf(this.deps.config.judge), DEADLINES.replySeconds],
    );
  }

  /**
   * `run.result {text}`: its arrival recorded (`arrived`), then posted AND ended atomically through `postExternal` (under the connection's
   * `for share` and run's `for update` locks, the fence verified inside that transaction before the write and the end committed before
   * acknowledging — `done` for a reply posted, `cancelled` for one refused, `failed agent_error` for nothing to post, its 留言 settled).
   * Answered `run.done` only once both committed, else `run.stale`.
   * AN EMPTY ANSWER IS NOT AN ANSWER (found live 2026-12-11: Codex, @'d in a group): a text that is empty or white space alone, from any
   * connector — one from before its own `empty_answer` included — is settled exactly as the product's failure is (`failed`, code
   * `empty_answer`): never read as a result, nothing posted, the asker and the owner shown what any failed reply shows them.
   */
  async result(s: Session, ref: RunRef, text: string, truncated = false, report: LaunchReport = {}): Promise<void> {
    if (text.trim() === "") return this.failed(s, ref, "empty_answer", report.costUsd === undefined ? {} : { costUsd: report.costUsd });
    const fence = this.fence(s, ref);
    const run = await fence(this.deps.db);
    if (run === null) {
      await this.lateCost(s, ref, report.costUsd);
      return void s.send({ type: "run.stale", offerId: ref.offerId });
    }
    await this.arrived(s, ref, report.costUsd);
    const holds = async (t: Tx) => (await fence(t)) !== null;
    const outcome = await this.deps.port.postExternal(
      run,
      { text, reasoning: "", stopped: false, truncated },
      holds,
      (posted) => (posted === "posted" ? { status: "done" } : posted === "refused" ? { status: "cancelled" } : AGENT_ERROR),
    );
    if (outcome === "stale") {
      await this.lateCost(s, ref, report.costUsd);
      return void s.send({ type: "run.stale", offerId: ref.offerId });
    }
    // A result is sent only after the connector's check of the product passed: a failed check kept for the owner is over (review #31). A
    // refused key only by a result on a key (F1): the owner's chat answered on the login says nothing of the key.
    const cleared = await this.deps.db.query(
      "update external_connections set check_failed = null, updated_at = now() where id = $1 and check_failed is not null and (check_failed <> 'key_refused' or $2)",
      [s.connectionId, report.seen === "key"],
    );
    // (The check is the connection's: every Agent on it shows it.)
    if ((cleared.rowCount ?? 0) > 0) this.tell(s, this.agents.get(s) ?? []);
    await this.recordLaunch(s, run, report);
    s.send({ type: "run.done", offerId: ref.offerId, outcome });
  }

  /**
   * Which payer an answered run's launch used (key billing D4, F4), each in one statement after the end committed (its reported cost is
   * written before the end, `reportCost`):
   * - the run's own `billing` follows it only for a run offered `owner` (F4: one that went to the login is a subscription run) — a run
   *   offered `key`, or carrying another person's words, stays counted as key whatever is reported;
   * - the Agent's `billing_seen`, ONLY to `key` (F1: whether the window holds a key is the socket's word at `auth`; the owner's chat on the
   *   login says nothing of it), only for an Agent declared on a key, guarded by this socket so a newer window's reading is never overwritten.
   */
  private async recordLaunch(s: Session, run: RunTicket, report: Pick<LaunchReport, "seen">): Promise<void> {
    const { db } = this.deps;
    if (report.seen === undefined) return;
    await db.query(
      `update agent_runs r set billing = $2 from external_agents xa
        where r.id = $1 and xa.agent_id = r.agent_id and r.source = 'external' and r.external_launch = 'owner'
          and r.billing in ('key', 'subscription') and r.billing <> $2 and ($2 <> 'key' or xa.billing = 'key')`,
      [run.id, report.seen],
    );
    if (report.seen === "key") await this.writeSeen(s, run.agentId, "key");
  }

  /** `billing_seen` of `agentId` on this socket's connection — `key` only for an Agent declared on a key — while no newer socket authenticated. */
  private async writeSeen(s: Session, agentId: string, seen: "key" | "subscription" | "unknown"): Promise<void> {
    await this.deps.db.query(
      `update external_agents xa set billing_seen = $2, updated_at = now()
         from external_connections xc
        where xa.agent_id = $1 and xc.id = xa.connection_id and xc.id = $3 and xc.socket_seq = $4 and xc.generation = $5 and xc.revoked_at is null
          and ($2 <> 'key' or xa.billing = 'key') and xa.billing_seen is distinct from $2`,
      [agentId, seen, s.connectionId, s.socketSeq, s.generation],
    );
  }

  /**
   * `run.failed`: the product reported it could not answer — fenced under the run's lock, then ended `failed agent_error` (重试 for the
   * owner). A failure of `CHECK_FAILURES` (its check of the product did not pass) is then kept on the connection for the owner's card
   * (`checkFailed`, review #31) until a result clears it — after the end's commit, by one statement of its own: the end holds the
   * connection `for share`, and two failures at once upgrading it there would wait on each other.
   */
  async failed(s: Session, ref: RunRef, code?: string, report: LaunchReport = {}): Promise<void> {
    const fence = this.fence(s, ref);
    // (Its cost as this frame says it: a launch that never got the message cost nothing, W1.)
    const costUsd = code !== undefined && NEVER_LAUNCHED.has(code) ? 0 : report.costUsd;
    const run = await fence(this.deps.db);
    if (run === null) {
      await this.lateCost(s, ref, costUsd);
      return void s.send({ type: "run.stale", offerId: ref.offerId });
    }
    if (code === "key_refused") return this.keyRefused(s, ref, run, fence);
    // Why, as the connector named it (a fixed word of its own: `self_check_failed`, `timeout`, `product_missing`, `empty_answer` — an
    // answer of no text, twice, or one `result` found so —, `cancelled` — a launch the site stopped whose product had already said its
    // cost…): counted for the operator. The owner reads why (`endOfFailure`) and 重试, the asker in a group 暂时无法回复, as before;
    // an interrupted run ends by its interruption (port-impl.ts `recorded`).
    if (code !== undefined) this.deps.log.info({ metric: "external_run_failed", code, runId: run.id }, "external run: its product could not answer");
    // A failure's reported cost counts as a result's does, written before the end; it never says which payer (a key is read from a
    // result only: D4). A failure that says the product never got the message (`NEVER_LAUNCHED`) cost nothing, whatever the frame says
    // (fix wave W1: a connector installed before it said so counts the nominal too, never the run's budget).
    // Any failure but one of those shows the product had the run (W3: the evidence the end's budget rule asks for).
    await this.reportCost(s, ref, costUsd, code === undefined || !NEVER_LAUNCHED.has(code));
    // The connector's report of a launch it killed on the site's word (`cancelled`: 停止, an interjection, a timeout, a revoke — the
    // product had already said its cost) is a COST, never an end (fix wave W4): the site's own canceller ends the run as it ends it
    // (停止 `stopped`, an interjection by its lease, a timeout by the sweep) — never `agent_error` with 重试.
    if (code === "cancelled") return;
    // A failure with a next step of its own keeps its code (sweep.ts `endOfFailure`: a cap, not logged in, the plan used up, the product not
    // there); anything else is `agent_error`.
    const ended = await this.deps.port.endExternalRun(run, endOfFailure(code), "running", async (t) => (await fence(t)) !== null);
    const kept = CHECK_FAILURES.find((c) => c === code);
    if (ended && kept !== undefined) {
      await this.deps.db.query("update external_connections set check_failed = $2, updated_at = now() where id = $1", [s.connectionId, kept]);
      this.tell(s, this.agents.get(s) ?? []);
    }
    if (!ended) await this.lateCost(s, ref, costUsd);
    s.send(ended ? { type: "run.done", offerId: ref.offerId, outcome: "failed" } : { type: "run.stale", offerId: ref.offerId });
  }

  /**
   * Anthropic did not accept the window's key (key billing D6: the connector read a key launch end with an error, nothing spent, no model
   * turn): the run's rows of the key standing — strangers' words — LEAVE it as ONE 留言 of its caller with the usual receipt (the 10-minute
   * path's `leaveAsWaiting`), in the end's own transaction; the run ends `cancelled`, or `failed key_refused` when rows of the owner's own
   * remain (what the owner's card and 重试 read). Then, each in one statement after commit: the standing closed (`billing_seen` →
   * `unknown`, guarded by this socket: the next stranger's call is a 留言 at once) and the refusal kept on the connection for the owner's
   * card until a result clears it.
   */
  private async keyRefused(s: Session, ref: RunRef, run: RunTicket, fence: (q: Queryable) => Promise<RunTicket | null>): Promise<void> {
    const asks = (await asksOf(this.deps.db, [run.id])).get(run.id) ?? [];
    const strangers = asks.some((a) => a.kind === "key");
    // (Slice A, A2: an INCOMING errand's run never becomes a 留言 — `leaveAsWaiting` keeps its rows — so it fails `key_refused` and the
    // errand goes by the engine's rule: the turn queued once more, then that side unavailable.)
    const incoming = (await incomingErrands(this.deps.db, run.agentId, asks)).size > 0;
    const end: RunEnd = strangers && !incoming && asks.every((a) => a.kind === "key") ? { status: "cancelled" } : KEY_REFUSED;
    const notices: WaitingNotice[] = [];
    const seam = this.deps.config.external;
    // A refused key spent nothing (D6: no model turn, by its signature): its cost is 0 whatever the frame said, so the end never counts
    // the run's budget for it.
    await this.reportCost(s, ref, 0);
    const ended = await this.deps.port.endExternalRun(
      run,
      end,
      "running",
      async (t) => (await fence(t)) !== null,
      strangers ? (t) => leaveAsWaiting(t, seam, run.id, notices, (a) => a.kind === "key") : undefined,
    );
    if (ended) {
      if (notices.length > 0) void seam?.pushAfterCommit(notices);
      await this.writeSeen(s, run.agentId, "unknown");
      await this.deps.db.query("update external_connections set check_failed = 'key_refused', updated_at = now() where id = $1", [s.connectionId]);
      this.tell(s, this.agents.get(s) ?? []);
      this.deps.log.info({ metric: "external_key_refused", runId: run.id }, "external run: the window's key was refused; strangers' calls wait as 留言");
    }
    s.send(ended ? { type: "run.done", offerId: ref.offerId, outcome: end.status === "cancelled" ? "cancelled" : "failed" } : { type: "run.stale", offerId: ref.offerId });
  }

  /**
   * Tells the product holding run `runId` to stop it, if its socket is here: its reply time is over (`timeout`), its lease lost (`lost`),
   * its owner said something new in its errand (`interjection`, E1: the step is re-planned), its connection revoked (`revoked`). Never ends
   * the run: its caller does, under its own locks.
   */
  readonly cancel: CancelRun = (runId, why) => {
    void this.deps.db
      .query<{ connection_id: string; offer_id: string | null }>(
        "select xa.connection_id, r.offer_id from agent_runs r join external_agents xa on xa.agent_id = r.agent_id where r.id = $1",
        [runId],
      )
      .then(({ rows }) => {
        const r = rows[0];
        if (r?.offer_id) this.sessions.get(r.connection_id)?.send({ type: "run.cancel", offerId: r.offer_id, reason: why });
      })
      .catch(() => this.deps.log.error({ runId, code: "external_cancel" }, "external run: its product could not be told to stop"));
  };

  /**
   * THE REVOKE (wiring "断开 / re-pair / delete"; contracts.ts `HubControl.revoke`): connection `connectionId` is no longer one — its
   * socket here detached at once (nothing more is offered on it, the Agents offline) and closed `CLOSE_REVOKED` (4401), each of its running
   * runs' products told `run.cancel {revoked}`. With `agentId`: only that Agent's running runs are cancelled and the Agent detached from the
   * socket (not online, none of its runs offered on it, not listed by its next `ready`); the connection is revoked as above only when it
   * serves no other live Agent. The database is the caller's (its `revoked_at`, generation, the Agent's row): every fence reads it, so a
   * frame of the old socket is stale from the caller's commit. Never ends a run: the caller does, or the sweep at its lease (`agent_lost`).
   */
  async revoke(connectionId: string, o: { agentId?: string; offers?: readonly string[] } = {}): Promise<void> {
    const { agentId } = o;
    const serves =
      agentId === undefined
        ? 0
        : (
            await this.deps.db.query(
              `select 1 from external_agents xa join agents a on a.principal_id = xa.agent_id
                where xa.connection_id = $1 and xa.agent_id <> $2 and a.producer = 'external' and a.deleted_at is null limit 1`,
              [connectionId, agentId],
            )
          ).rowCount ?? 0;
    if (agentId) this.deskWake(agentId);
    const whole = agentId === undefined || serves === 0;
    // The offers to cancel: those the caller read under the binding's lock (review #6: never what a replacement accepted after its
    // commit); else its running runs now — the Agent's (by its id), or the connection's.
    const offers =
      o.offers ??
      (
        await this.deps.db.query<{ offer_id: string }>(
          `select r.offer_id::text as offer_id from agent_runs r
            where r.producer = 'external' and r.status = 'running' and r.offer_id is not null
              and (r.agent_id = $2::uuid or ($3 and r.agent_id in (select xa.agent_id from external_agents xa where xa.connection_id = $1::uuid)))
            order by r.created_at, r.id`,
          [connectionId, agentId ?? null, whole],
        )
      ).rows.map((r) => r.offer_id);
    const s = this.sessions.get(connectionId);
    if (!s) return;
    for (const offerId of offers) s.send({ type: "run.cancel", offerId, reason: "revoked" satisfies CancelReason });
    if (!whole) {
      const gone = this.detached.get(s) ?? new Set<string>();
      gone.add(agentId!);
      this.detached.set(s, gone);
      this.agents.get(s)?.delete(agentId!);
      return;
    }
    this.detach(s);
    s.close(CLOSE_REVOKED, "revoked");
  }

  /**
   * 停用账号 (the back office's person disable, B34 review B1; contracts.ts `HubControl.disableOwner`), after its commit: the in-site worker
   * never holds an external run, so nobody reads the mark the disable wrote on one — each running reply of the person's external Agents (or
   * asked by them) is told `run.cancel {revoked}` and ended here as an ended access (port-impl.ts `endExternalRun`, under the end's own
   * locks); then every socket of the person's in this process is detached and closed 1013 (try again later: the client keeps its key —
   * socket.ts refuses its auth while the person is disabled, and lets it in again after a restore; nothing that was ended resumes). A socket
   * in another process: its renewals and acceptances are stale from the disable's commit (`heartbeat`, `accept`), its next auth refused.
   */
  async disableOwner(ownerId: string): Promise<void> {
    const { rows } = await this.deps.db.query<{ id: string; agent_id: string; owner_id: string; conversation_id: string; offer_id: string | null; connection_id: string }>(
      `select r.id, r.agent_id, r.owner_id, r.conversation_id, r.offer_id::text as offer_id, xa.connection_id
         from agent_runs r join external_agents xa on xa.agent_id = r.agent_id
        where r.producer = 'external' and r.purpose = 'reply' and r.status = 'running' and (r.owner_id = $1 or r.caller_id = $1)
        order by r.id`,
      [ownerId],
    );
    for (const r of rows) {
      // Told first, on its socket here (as `cancel`, read with the run: the socket may be closed below before a later read would find it).
      if (r.offer_id !== null) this.sessions.get(r.connection_id)?.send({ type: "run.cancel", offerId: r.offer_id, reason: "revoked" satisfies CancelReason });
      await this.deps.port.endExternalRun({ id: r.id, agentId: r.agent_id, ownerId: r.owner_id, conversationId: r.conversation_id }, { status: "cancelled", error: "access_ended" }, "running");
    }
    for (const s of [...this.sessions.values()]) {
      if (s.ownerId !== ownerId) continue;
      this.detach(s);
      s.close(CLOSE_TRY_LATER, "account_disabled");
    }
  }

  /** One sweep (sweep.ts) — then what may be offered on each socket here. */
  async sweep(): Promise<number> {
    const pass = (async () => {
      const ended = await sweepExternal(this.deps.db, this.deps.port, this.deps.config.external, { log: this.deps.log, cancel: this.cancel });
      await expireDesk(this.deps.db);
      await expireCloud(this.deps.db);
      await this.offerEach();
      return ended;
    })();
    this.track(pass);
    return pass;
  }

  /**
   * What may be offered on each socket here, one connection at a time — EACH ON ITS OWN (security S4-2): a connection whose offer pass
   * fails is logged as a code and passed over; the connections after it are still offered (one owner's row could otherwise stop every
   * other owner's runs, pass after pass). Its runs are tried again at the next pass.
   */
  private async offerEach(): Promise<void> {
    for (const id of [...this.sessions.keys()]) {
      try {
        await this.offerQueued(id);
      } catch (err) {
        this.deps.log.error({ code: "external_offer_pass", pg: (err as { code?: string }).code }, "external hub: one connection's offers failed; the others were offered");
      }
    }
  }

  /** What `idle` waits for: the sweeps and wake passes under way. */
  private readonly passes = new Set<Promise<unknown>>();
  private track(p: Promise<unknown>): void {
    this.passes.add(p);
    void p.then(
      () => this.passes.delete(p),
      () => this.passes.delete(p),
    );
  }
  private waking = false;
  private wakeAgain = false;

  /**
   * A RUN WAS QUEUED (wiring X2; contracts.ts `HubControl.wake`): what may be offered on each live socket is offered now, not at the
   * next sweep (30 s) — the port calls this where it wakes the in-site worker. One pass at a time; a wake during a pass makes one more
   * pass after it (the run queued meanwhile). No socket: nothing is read. Never throws: a failed pass is logged as a code, and the sweep
   * offers what it missed.
   */
  wake(): void {
    if (this.stopped || this.sessions.size === 0) return;
    if (this.waking) return void (this.wakeAgain = true);
    this.waking = true;
    const pass = (async () => {
      try {
        do {
          this.wakeAgain = false;
          await this.offerEach();
        } while (this.wakeAgain && !this.stopped);
      } catch (err) {
        this.deps.log.error({ code: "external_wake", pg: (err as { code?: string }).code }, "external hub: an offer after a queued run failed; the sweep offers it");
      } finally {
        this.waking = false;
      }
    })();
    this.track(pass);
  }

  /** Everything under way here has ended (the sweeps and wake passes): what a close waits for before the database goes. */
  async idle(): Promise<void> {
    while (this.passes.size > 0) await Promise.allSettled([...this.passes]);
  }
  private stopped = false;

  /**
   * Boot (§2.4): the sweep FIRST, before any offer — overdue rows get their stored outcome, so a restart changes none — and the owners'
   * notices a crash left due (S1's `deliverDueNotices`); then every 30 s.
   */
  async start(): Promise<void> {
    this.stopped = false;
    await this.deps.port.deliverDueNotices();
    await this.sweep();
    this.timer = setInterval(() => {
      this.sweep().catch(() => this.deps.log.error({ code: "external_sweep" }, "external hub: a sweep failed; the next one tries again"));
    }, SWEEP_EVERY_MS);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    for (const s of this.sessions.values()) s.close(1001, "closing");
    this.sessions.clear();
    this.agents.clear();
    this.detached.clear();
  }
}
