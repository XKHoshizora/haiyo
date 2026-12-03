import type { FastifyBaseLogger } from "fastify";
import type { Config } from "../../config.ts";
import type { Db, Queryable, Tx } from "../../db.ts";
import type { RunEnd, RunTicket } from "../runtime/port.ts";
import type { DbAgentPort, ExternalPlanned } from "../port-impl.ts";
import { RUN_COLUMNS, toWireRun, type RunRow } from "../runs.ts";
import type { WithExternal } from "./authority.ts";
import { profileOf, type ExternalProfile } from "./profile.ts";
import { canReply, type Product } from "./kind.ts";
import { AGENT_ERROR, DEADLINES, stampDeadlines, sweepExternal, SWEEP_EVERY_MS, type CancelRun } from "./sweep.ts";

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
  /** S5's renderer (`agents/external/view.ts`): the envelope of an admitted plan (§4.3). Not landed: the default renders nothing. */
  render?: (plan: Extract<ExternalPlanned, { planned: true }>) => unknown;
  /** M1's run token (`agents/external/tokens.ts`), issued in the offer's transaction. Not landed: the default issues none. */
  runToken?: (t: Tx, run: RunTicket) => Promise<unknown>;
}

/** What an offer made, in its transaction, for the frame sent after commit. */
interface Made {
  frame: Record<string, unknown>;
}

class NotOffered extends Error {
  constructor() {
    super("external run: not offered (the socket is no longer its connection's, or the offer holds)");
  }
}

export class ExternalHub {
  private readonly sessions = new Map<string, Session>();
  private readonly preparing = new Set<string>();
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: HubDeps) {}

  private get preparer(): string {
    return this.deps.preparer ?? HUB_PREPARER;
  }

  /** Whether an Agent's connection has a socket now (§2.2 online; S8's `toView` reads it). */
  online(connectionId: string): boolean {
    return this.sessions.has(connectionId);
  }

  /** An authenticated socket: the connection's socket now; an earlier one of the same key is closed (4409). */
  attach(s: Session): void {
    const before = this.sessions.get(s.connectionId);
    this.sessions.set(s.connectionId, s);
    if (before && before !== s) before.close(4409, "replaced");
  }

  /** A socket closed: no longer the connection's (a newer one stays). */
  detach(s: Session): void {
    if (this.sessions.get(s.connectionId) === s) this.sessions.delete(s.connectionId);
  }

  /**
   * `ready` (§4.2): the socket is told its fence and its Agents; their queued runs may be offered again (§2.4: at most 3 offers while
   * online, then only the next `ready`), and are.
   */
  async ready(s: Session): Promise<void> {
    const { rows } = await this.deps.db.query<{ agent_id: string; product: string }>(
      "select xa.agent_id, xa.product from external_agents xa join agents a on a.principal_id = xa.agent_id where xa.connection_id = $1 and a.producer = 'external' order by xa.agent_id",
      [s.connectionId],
    );
    s.send({ type: "ready", socketSeq: s.socketSeq, agents: rows.map((r) => ({ agentId: r.agent_id, product: r.product })) });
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
    for (const r of rows) {
      if (free <= 0) break;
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
   * offered on — only while no offer holds (60 s) and `s` is still its connection's live socket. Sent after commit. True when offered.
   */
  async offer(s: Session, run: RunTicket, profile: ExternalProfile): Promise<boolean> {
    if (this.preparing.has(run.id)) return false;
    this.preparing.add(run.id);
    try {
      const { port, render, runToken } = this.deps;
      const prepared = await port
        .prepareExternalRun<Made>(run, profile, this.preparer, async (t, { plan, standing, asks }) => {
          await stampDeadlines(t, run.id);
          if (!canReply({ model: null, external: standing }) || asks.length === 0) throw new NotOffered();
          const asked = asks.map((a) => a.seq).sort((a, b) => a - b);
          // Admission left every row that may not run and dropped refused callers' asks: the surviving asks match what the plan was made for.
          if (plan.admit.basis.calls !== "" && asked.join(",") !== plan.admit.basis.calls) throw new Error("external run: offered rows are not its plan's");
          const fenced = await t.query<{ offer_id: string; attempt: number; accept_by: Date }>(
            `update agent_runs r
                set offered_at = clock_timestamp(),
                    call_seqs = case when r.call_seqs is null then $6::bigint[] else r.call_seqs end,
                    offer_id = gen_random_uuid(),
                    attempt = r.attempt + 1,
                    offers = r.offers + 1,
                    generation = xc.generation,
                    socket_seq = xc.socket_seq
               from external_agents xa join external_connections xc on xc.id = xa.connection_id
              where r.id = $1
                and (r.offered_at is null or r.offered_at <= clock_timestamp() - make_interval(secs => $5))
                and xa.agent_id = r.agent_id and xc.id = $2 and xc.generation = $3 and xc.socket_seq = $4 and xc.revoked_at is null
              returning r.offer_id, r.attempt, r.offered_at + make_interval(secs => $5) as accept_by`,
            [run.id, s.connectionId, s.generation, s.socketSeq, DEADLINES.offerSeconds, asked],
          );
          const f = fenced.rows[0];
          if (!f) throw new NotOffered();
          const mcp = runToken ? await runToken(t, run) : null;
          return {
            frame: {
              type: "run.offer",
              offerId: f.offer_id,
              runId: run.id,
              attempt: f.attempt,
              generation: s.generation,
              deadline: f.accept_by.toISOString(),
              envelope: render ? render(plan) : null,
              mcp,
            },
          };
        })
        .catch((err: unknown) => {
          if (err instanceof NotOffered) return null;
          throw err;
        });
      if (prepared === null || !prepared.prepared || prepared.offered === null) return false;
      const { frame } = prepared.offered;
      s.send(frame);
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
   * `run.accept` (§4.2): locks the connection (`external_connections` `for share`: a socket replacement or revoke in flight is waited for,
   * and one starting now waits until acceptance commits) BEFORE the run's row (`for update`, the service's lock order); then — the clock
   * read after the locks — commits `running`, `accepted_at`, the accepting socket's `socket_seq`, its lease (45 s) and reply time (300 s,
   * `agent_no_answer`) while the offer holds (60 s). Answered `run.accepted {offerId, leaseUntil}` after commit, or `run.stale`.
   */
  async accept(s: Session, ref: RunRef): Promise<void> {
    const accepted = await this.deps.db.tx(async (t) => {
      const conn = await t.query(
        "select 1 from external_connections xc where xc.id = $1 and xc.generation = $2 and xc.socket_seq = $3 and xc.revoked_at is null for share",
        [s.connectionId, s.generation, s.socketSeq],
      );
      if ((conn.rowCount ?? 0) === 0) return null;
      const fenced = await t.query<{ id: string }>(
        `select r.id from agent_runs r join external_agents xa on xa.agent_id = r.agent_id
          where r.offer_id = $1 and r.status = 'queued' and r.producer = 'external' and r.generation = $3
            and xa.connection_id = $2
            and ($4::uuid is null or r.id = $4) and ($5::int is null or r.attempt = $5)
          for update of r`,
        [ref.offerId, s.connectionId, s.generation, ref.runId ?? null, ref.attempt ?? null],
      );
      if (!fenced.rows[0]) return null;
      const { rows } = await t.query<RunRow & { owner_id: string; conversation_id: string; lease_until: Date }>(
        `update agent_runs r set status = 'running', started_at = clock_timestamp(), accepted_at = clock_timestamp(),
                socket_seq = $5,
                lease_until = clock_timestamp() + make_interval(secs => $2), deadline_at = clock_timestamp() + make_interval(secs => $3),
                outcome_at_deadline = 'agent_no_answer'
          where r.id = $1 and r.offered_at > clock_timestamp() - make_interval(secs => $4)
          returning ${RUN_COLUMNS}, r.owner_id, r.conversation_id, r.lease_until`,
        [fenced.rows[0].id, DEADLINES.leaseSeconds, DEADLINES.replySeconds, DEADLINES.offerSeconds, s.socketSeq],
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
   * `agent_lost`). Acknowledged: `heartbeat.ack {runs: [{offerId, leaseUntil}], stale: [offerId]}`.
   */
  async heartbeat(s: Session, refs: readonly RunRef[]): Promise<void> {
    const runs: Array<{ offerId: string; leaseUntil: string }> = [];
    const stale: string[] = [];
    for (const ref of refs) {
      const lease = await this.deps.db.tx(async (t) => {
        const conn = await t.query(
          "select 1 from external_connections xc where xc.id = $1 and xc.generation = $2 and xc.socket_seq = $3 and xc.revoked_at is null for share",
          [s.connectionId, s.generation, s.socketSeq],
        );
        if ((conn.rowCount ?? 0) === 0) return null;
        const fenced = await t.query<{ id: string }>(
          `select r.id from agent_runs r join external_agents xa on xa.agent_id = r.agent_id
            where r.offer_id = $1 and r.status = 'running' and r.producer = 'external' and r.generation = $3
              and xa.connection_id = $2
              and ($4::uuid is null or r.id = $4) and ($5::int is null or r.attempt = $5)
            for update of r`,
          [ref.offerId, s.connectionId, s.generation, ref.runId ?? null, ref.attempt ?? null],
        );
        if (!fenced.rows[0]) return null;
        const { rows } = await t.query<{ lease_until: Date }>(
          `update agent_runs set lease_until = clock_timestamp() + make_interval(secs => $2), socket_seq = $3
            where id = $1 and lease_until > clock_timestamp() returning lease_until`,
          [fenced.rows[0].id, DEADLINES.leaseSeconds, s.socketSeq],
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
   * lease held, on this socket — the connection's live generation, its current `socket_seq`, AND the run's own `socket_seq` matching it
   * (a replacement socket cannot post or fail until its heartbeat has moved the run to it). The run's ticket, or null: stale.
   */
  private fence(s: Session, ref: RunRef): (q: Queryable) => Promise<RunTicket | null> {
    return async (q) => {
      const { rows } = await q.query<{ id: string; agent_id: string; owner_id: string; conversation_id: string }>(
        `select r.id, r.agent_id, r.owner_id, r.conversation_id
           from agent_runs r join external_agents xa on xa.agent_id = r.agent_id join external_connections xc on xc.id = xa.connection_id
          where r.offer_id = $1 and r.status = 'running' and r.producer = 'external' and r.generation = xc.generation
            and r.socket_seq = xc.socket_seq
            and xc.id = $2 and xc.generation = $3 and xc.socket_seq = $4 and xc.revoked_at is null
            and r.lease_until > clock_timestamp() and ($5::uuid is null or r.id = $5) and ($6::int is null or r.attempt = $6)`,
        [ref.offerId, s.connectionId, s.generation, s.socketSeq, ref.runId ?? null, ref.attempt ?? null],
      );
      const r = rows[0];
      return r ? { id: r.id, agentId: r.agent_id, ownerId: r.owner_id, conversationId: r.conversation_id } : null;
    };
  }

  /**
   * `run.result {text}`: posted AND ended atomically through `postExternal` (under the connection's `for share` and run's `for update`
   * locks, the fence verified inside that transaction before the write and the end committed before acknowledging — `done` for a reply
   * posted, `cancelled` for one refused, `failed agent_error` for nothing to post, its 留言 settled). Answered `run.done` only once both
   * committed, else `run.stale`.
   */
  async result(s: Session, ref: RunRef, text: string): Promise<void> {
    const fence = this.fence(s, ref);
    const run = await fence(this.deps.db);
    if (run === null) return void s.send({ type: "run.stale", offerId: ref.offerId });
    const holds = async (t: Tx) => (await fence(t)) !== null;
    const outcome = await this.deps.port.postExternal(
      run,
      { text, reasoning: "", stopped: false, truncated: false },
      holds,
      (posted) => (posted === "posted" ? { status: "done" } : posted === "refused" ? { status: "cancelled" } : AGENT_ERROR),
    );
    if (outcome === "stale") return void s.send({ type: "run.stale", offerId: ref.offerId });
    s.send({ type: "run.done", offerId: ref.offerId, outcome });
  }

  /** `run.failed`: the product reported it could not answer — fenced under the run's lock, then ended `failed agent_error` (重试 for the owner). */
  async failed(s: Session, ref: RunRef): Promise<void> {
    const fence = this.fence(s, ref);
    const run = await fence(this.deps.db);
    if (run === null) return void s.send({ type: "run.stale", offerId: ref.offerId });
    const ended = await this.deps.port.endExternalRun(run, AGENT_ERROR, "running", async (t) => (await fence(t)) !== null);
    s.send(ended ? { type: "run.done", offerId: ref.offerId, outcome: "failed" } : { type: "run.stale", offerId: ref.offerId });
  }

  /** Tells the product holding run `runId` to stop it (§2.4 reply time over: `timeout`; its lease lost: `lost`), if its socket is here. */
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

  /** One sweep (sweep.ts) — then what may be offered on each socket here. */
  async sweep(): Promise<number> {
    const ended = await sweepExternal(this.deps.db, this.deps.port, this.deps.config.external, { log: this.deps.log, cancel: this.cancel });
    for (const id of [...this.sessions.keys()]) await this.offerQueued(id);
    return ended;
  }

  /**
   * Boot (§2.4): the sweep FIRST, before any offer — overdue rows get their stored outcome, so a restart changes none — and the owners'
   * notices a crash left due (S1's `deliverDueNotices`); then every 30 s.
   */
  async start(): Promise<void> {
    await this.deps.port.deliverDueNotices();
    await this.sweep();
    this.timer = setInterval(() => {
      this.sweep().catch(() => this.deps.log.error({ code: "external_sweep" }, "external hub: a sweep failed; the next one tries again"));
    }, SWEEP_EVERY_MS);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
    for (const s of this.sessions.values()) s.close(1001, "closing");
    this.sessions.clear();
  }
}
