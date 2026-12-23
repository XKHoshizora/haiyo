import { judged, read } from "../../errands/resolve.ts";
import { saidState, untold, UNTELL_QUESTIONS } from "../../memory/permit-questions.ts";
import { endPermit, listPermits } from "../../memory/permits.ts";
import type { PipelineDeps } from "../../memory/pipeline.ts";
import { askAllOutcome, judgeConfigured } from "../../memory/sort.ts";
import { count } from "../../memory/stats.ts";
import { ownerExchange } from "../exchange.ts";
import { friendsOf } from "./tool.ts";

/**
 * A permission the owner takes back must end whether or not the Agent calls the tool for it (docs/design/2026-12-23-who-may-be-told.md):
 * one that answers 「好，不说了」 and calls nothing has told them something untrue, and the friend would go on being told. So once a reply in
 * the owner's own chat is over, where their latest lines name a friend, the decision model is asked about each permission that friend has
 * whether the owner says there that it holds no longer; those it says yes to end.
 *
 * It is so after every such reply, whatever the tool was called for: what a `stop` ended is gone, what an `allow` gave is newer than
 * anything they said, and of several permissions a reply may have ended one and spoken of all. An owner with no permission for the friend
 * they named costs one look at the rows. No answer ends nothing, and it is not asked again: the owner's next lines are looked at with
 * these before them.
 */
export interface UntellJob {
  kind: "untell";
  agentId: string;
  conversationId: "untell";
  ownerId: string;
  runId: string;
}
export const untellJob = (ownerId: string, runId: string): UntellJob => ({ kind: "untell", agentId: `untell:${runId}`, conversationId: "untell", ownerId, runId });

type UntellDeps = Pick<PipelineDeps, "db" | "judge" | "config" | "log" | "pages">;

export async function runUntell(deps: UntellDeps, { ownerId, runId }: UntellJob, ctx: { closing: AbortSignal }): Promise<void> {
  const { db, judge, config, log } = deps;
  if (!judgeConfigured(deps)) return;
  const permits = await listPermits(db, ownerId);
  const call = permits.length === 0 ? null : await ownerExchange(db, runId);
  if (call === null) return;
  const typed = call.own.filter((l) => !l.tapped);
  const names = judged(read(typed.map((l) => l.text), await friendsOf(db, ownerId)));
  let ended = 0;
  for (const p of permits) {
    const name = names.find((k) => k.ids.includes(p.personId));
    // Of two things they said the later one counts: only what they said since they gave it can take it back.
    const since = typed.filter((l) => l.at > p.createdAt);
    if (name === undefined || since.length === 0) continue;
    const state = saidState(since.map((l) => l.text), name.who, p.matter);
    const { answers } = await askAllOutcome({ db, judge, config, log, ownerId }, JSON.stringify(state), UNTELL_QUESTIONS, "untell", { closing: ctx.closing, json: true });
    if (answers === null) break;
    if (untold(answers) && (await db.tx((t) => endPermit(t, ownerId, p.id, since.at(-1)!.at)))) ended++;
  }
  if (ended === 0) return;
  count(db, "permit_untold", ended);
  deps.pages?.pushMemory(ownerId);
}
