import type { FastifyBaseLogger } from "fastify";
import type { Queryable } from "../../db.ts";
import type { Hub } from "../../sync/hub.ts";
import { timerReaders } from "./store.ts";

/**
 * After a commit that changed a timer of `conversationId`: everyone who sees that conversation's timers now (its current human members;
 * an Agent's own conversation, its owner) is told to fetch them again (`timers`), so the line under an answer and the Agent's page say
 * what is so. Never throws: a failure is logged by kind and the next fetch reads it anyway.
 */
export function announceTimers(db: Queryable, realtime: Pick<Hub, "pushTimers">, log: Pick<FastifyBaseLogger, "error">, conversationId: string): void {
  void timerReaders(db, conversationId)
    .then((ids) => realtime.pushTimers(ids, conversationId))
    .catch((err: unknown) => log.error({ metric: "timers_push_failed", code: (err as { code?: string } | null)?.code ?? null }, "who sees a timer could not be told it changed"));
}
