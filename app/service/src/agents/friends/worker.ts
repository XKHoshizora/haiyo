import type { FastifyBaseLogger } from "fastify";
import type { Config } from "../../config.ts";
import type { ConversationEvents } from "../../conversations/events.ts";
import type { Db } from "../../db.ts";
import type { Judge } from "../../judge/client.ts";
import type { Announced } from "../runs.ts";
import { decideContinue } from "./continue.ts";
import { decideGroup, dueGroups, judgementsDue, queueGroup } from "./groups.ts";
import { tellFriendSpent } from "./spent.ts";
import { groupStartPass } from "./group-start.ts";
import { startPass } from "./start.ts";
import { dueTurns, queueTurn } from "./turns.ts";

/**
 * Agent friends' worker (docs/design/2026-12-07-agent-friends-and-agent-groups.md, step A): what happens in friend chats by itself.
 * One per process, as the reply worker (README "Single instance only"); everything it decides is decided again under the rows' locks, so
 * a second instance's worker can only do the same thing once.
 *  - The turns that wait on a friendship's row are queued as runs (`tick`; turns.ts `queueTurn`: one of an owner's at a time, never
 *    while a visitor's reply of that owner waits).
 *  - After a message in a friend chat — an Agent's post (`posted`), an owner's message (`said`) — who speaks next is asked (CONTINUE,
 *    continue.ts; open as shipped, `FRIENDS.continues` false closes it: nobody).
 *  - One quiet pair a pass is looked at for a new exchange (START, start.ts; open as shipped at `FRIENDS.startAt` 0.6, null closes it:
 *    nobody). And one quiet group (group-start.ts; as shipped it only counts what it would have done).
 * `wake()` after a commit that made a turn wait, or freed an owner; in the background it also looks every `FRIENDS.pollMs`, which is
 * what picks up a turn whose delay has passed and whatever a restart interrupted. With no timer (tests) nothing happens by itself:
 * `tick()` does one pass by hand.
 */
export interface FriendsWorker {
  /** A turn may be due: look soon (never throws, never waits; nothing without the timer). */
  wake(): void;
  /** One pass, at `now` (default: the database's clock, which the turns' times were written by): how many runs it queued. */
  tick(now?: Date): Promise<number>;
  /** An Agent's message was posted in a friend chat (after its commit). */
  posted(at: FriendChatMessage): void | Promise<void>;
  /** An optional check of a just-posted group turn. Idle includes the decision it can wake. */
  checking?(work: Promise<void>): void;
  /** An owner's message was stored in a friend chat (after its commit). */
  said(at: FriendChatMessage): void;
  /** Starts the timer (the app's `onReady`); nothing when the worker was built without one. */
  start(): void;
  /** Resolves once nothing is under way. */
  idle(): Promise<void>;
  /** Stops the timer and waits for what is under way. */
  stop(): Promise<void>;
}

/** A pair is named by its friendship. A group needs only its conversation. Both refer to exactly one committed text. */
export type FriendChatMessage = { conversationId: string; seq: number } & ({ friendshipId: string } | { group: true });

export interface FriendsWorkerDeps {
  db: Db;
  config: Config;
  /** The site's judgement model (CONTINUE, START); none: both answer nobody. */
  judge: Judge | null;
  log: Pick<FastifyBaseLogger, "error" | "info">;
  /** Where the lines it writes (an owner told their friend chats are used up) are published once committed. */
  conversations: ConversationEvents;
  /** After a run was queued and its transaction committed: told to its owner, and the reply worker woken (`DbAgentPort.announce`). */
  announce(run: Announced): void;
  /** False: no timer and no wake-ups (tests drive it by hand). */
  background: boolean;
}

/** At most this many waiting turns are looked at in one pass (the rest at the next: a pass is one short transaction a turn). */
const TURNS_PER_PASS = 50;

export function createFriendsWorker(deps: FriendsWorkerDeps): FriendsWorker {
  const { db, config, log } = deps;
  let timer: ReturnType<typeof setInterval> | null = null;
  let soon: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  /** The pass under way (one at a time: a wake during it runs another right after). */
  let passing: Promise<number> | null = null;
  let again = false;
  const under = new Set<Promise<unknown>>();
  const track = <T>(p: Promise<T>): Promise<T> => {
    under.add(p);
    void p.finally(() => under.delete(p)).catch(() => {});
    return p;
  };

  /**
   * One transaction a turn, with queueTurn's or queueGroup's lock order. Read the groups AFTER queueing the pairs:
   * the place a pair just took must already be busy when the fifty groups are chosen. A failure leaves that turn for
   * the next pass and never prevents another owner from using a place in this one.
   */
  async function queueDue(now: Date | null): Promise<number> {
    let queued = 0;
    const queue = async (id: string, group: boolean) => {
      try {
        const done = await db.tx((t) => group ? queueGroup(t, config, id, now) : queueTurn(t, config, id, now));
        if (done === null) return;
        if ("queued" in done) {
          queued++;
          deps.announce(done.queued);
          log.info({ metric: "friend_turn_queued" }, "a friend chat's turn was queued");
        } else if ("dropped" in done) log.info({ metric: "friend_turn_dropped", why: done.dropped }, "a friend chat's turn was dropped");
        else if ("spent" in done) await tellFriendSpent(deps, done.spent);
      } catch (err) {
        log.error({ metric: "friend_turn_failed", code: (err as { code?: string } | null)?.code ?? null }, "a friend chat's turn could not be queued now; the next pass tries again");
      }
    };
    for (const id of await dueTurns(db, now, TURNS_PER_PASS)) await queue(id, false);
    if (config.social.enabled && config.friends.groups) {
      for (const id of await dueGroups(db, now, TURNS_PER_PASS)) await queue(id, true);
    }
    return queued;
  }

  /**
   * One pass: first ONE quiet pair is looked at for a new exchange (start.ts `startPass`: closed — no statement — while `FRIENDS.startAt`
   * is null) and ONE quiet group (group-start.ts `groupStartPass`), then the turns that wait are queued (an opener START just wrote among them). A failed look is logged and is nobody opening.
   */
  const pass = async (now: Date | null): Promise<number> => {
    try {
      await startPass({ db, judge: deps.judge, config, log });
    } catch (err) {
      log.error({ metric: "friend_start_failed", code: (err as { code?: string } | null)?.code ?? null }, "a quiet friend chat could not be looked at now; the next pass tries again");
    }
    try {
      await groupStartPass({ db, judge: deps.judge, config, log });
    } catch (err) {
      log.error({ metric: "group_start_failed", code: (err as { code?: string } | null)?.code ?? null }, "a quiet group could not be looked at now; the next pass tries again");
    }
    // No network call holds up the turn queue. A due judgement competes with the after-commit callback under the same
    // conversation lock. Only the winner reserves a call, and a lease left over after a restart comes due here too.
    if (config.social.enabled && config.friends.groups) {
      for (const at of await judgementsDue(db, TURNS_PER_PASS)) continued({ ...at, group: true });
    }
    return queueDue(now);
  };

  function tick(now: Date | null = null): Promise<number> {
    if (passing !== null) {
      // One pass at a time: this caller's pass starts when the one under way has ended (it sees what that one left).
      const next = passing.catch(() => 0).then(() => tick(now));
      return track(next);
    }
    const run = pass(now).finally(() => {
      passing = null;
      if (again && !closed) {
        again = false;
        void tick().catch(() => {});
      }
    });
    passing = run;
    return track(run);
  }

  function wake(): void {
    if (!deps.background || closed) return;
    if (passing !== null) {
      again = true;
      return;
    }
    if (soon !== null) return;
    soon = setTimeout(() => {
      soon = null;
      void tick().catch((err: unknown) => log.error({ metric: "friends_pass_failed", code: (err as { code?: string } | null)?.code ?? null }, "the friends' worker's pass failed; the next one tries again"));
    }, 0);
    soon.unref();
  }

  /** A turn was written due at `at`: the worker looks then (and the poll would anyway). */
  function wakeAt(at: Date): void {
    if (!deps.background || closed) return;
    const later = setTimeout(() => wake(), Math.max(0, at.getTime() - Date.now()) + 50);
    later.unref();
  }

  /**
   * After a message in a friend chat: who speaks next (continue.ts `decideContinue`: closed — nothing asked — while `FRIENDS.continues`
   * is false). Never throws and never waits: it runs on its own (`idle()` waits for it). A missed group judgement
   * adds nobody; an earlier unanswered request survives unless an owner wrote. A lost callback is the poll's to take.
   */
  function continued(at: FriendChatMessage): void | Promise<void> {
    if ("group" in at) {
      return track(decideGroup(deps, at).then((due) => { if (due) wakeAt(due); }).catch(() =>
        log.error({ metric: "agent_group_decision_failed" }, "a group judgement is left for the next pass")));
    }
    void track(
      decideContinue({ db, judge: deps.judge, config, log }, at)
        .then((c) => ("speaker" in c ? wakeAt(c.dueAt) : wake()))
        .catch((err: unknown) => log.error({ metric: "friend_continue_failed", code: (err as { code?: string } | null)?.code ?? null }, "who speaks next in a friend chat could not be decided: nobody does")),
    );
  }

  return {
    wake,
    tick,
    posted: continued,
    checking: (work) => { void track(work); },
    said: continued,
    start() {
      if (!deps.background || closed || timer !== null) return;
      timer = setInterval(() => wake(), config.friends.pollMs);
      timer.unref();
      wake();
    },
    async idle() {
      while (under.size > 0) await Promise.allSettled([...under]);
    },
    async stop() {
      closed = true;
      if (timer !== null) clearInterval(timer);
      if (soon !== null) clearTimeout(soon);
      timer = null;
      soon = null;
      while (under.size > 0) await Promise.allSettled([...under]);
    },
  };
}
