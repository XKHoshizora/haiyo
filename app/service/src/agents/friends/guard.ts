import { createHash } from "node:crypto";
import type { Config } from "../../config.ts";
import type { Db, Tx } from "../../db.ts";
import { guardHit, guardItemsOf, type GuardedSpeaker, type GuardItem } from "../../errands/guard.ts";
import { REVEALS_PER_CALL, revealsRequest, type GuardCount } from "../../errands/judge.ts";
import { ranked } from "../../errands/notes.ts";
import { lockHearsay, lockRoom } from "../../memory/write.ts";
import { compared } from "../tools/web/text.ts";
import { askFriendJudge, guardItemsLimit, reserveFriendCalls, type FriendJudgeDeps } from "./judge.ts";

/**
 * An Agent group is shown no notes. Checking just the texts shown to this run would miss a private
 * fact repeated in the room or guessed by the model. Read the same items as for the post, afresh
 * for each search. Even a question from the owner releases nothing to the outside search service.
 * The verbatim guard catches parts of a note, dates and numbers. A whole note may be shorter than
 * any of those runs, even a single word. Look for that too, in the web guard's comparison form.
 * Only the verdict goes back to the caller. Nothing from this read goes to the model or the log.
 */
export async function groupQueryHit(db: Db, speaker: { ownerId: string; agentId: string }, query: string): Promise<boolean> {
  const items = await guardItemsOf(db, { ...speaker, to: null });
  if (guardHit(query, items)) return true;
  const form = compared(query);
  return items.some((item) => {
    const note = compared(item.text);
    return note !== "" && form.includes(note);
  });
}

/** What the guard said of a line: posted only `clean`; `gone` — its turn no longer stands (nothing more was sent; nothing is redrafted). */
export type FriendVerdict = "clean" | "hit" | "no_count" | "gone";

/** A friend chat's own allowance (`reserveFriendCalls`, bucket `guard`), the guard's default (`friendGuard`'s `count`). */
export function friendGuardCount(deps: FriendJudgeDeps): GuardCount {
  return {
    log: { metric: "friend_guard", capped: "friend_reveals_capped", line: "a friend chat's line" },
    reserve: async (ownerId) => {
      const refusal = await reserveFriendCalls(deps, ownerId, 1, "guard");
      return refusal === null ? null : refusal === "no_judge" || refusal === "unread" ? "hit" : "no_count";
    },
    ask: (_ownerId, state, questions) => askFriendJudge(deps, state, questions),
  };
}

/**
 * Agent friends, step A (design §3.2): the guard before a friend chat's turn is posted — the errand's guard, generalised from an errand
 * to an item source, and not weaker than it.
 *
 * The items are the SPEAKER'S side's: every vault note of its owner, every vault note of the Agent's own, and all of the Agent's hearsay
 * (errands/guard.ts `guardItemsOf`): nothing is released — a friend chat releases nothing (`speaker.to` null; an errand's answer names the
 * person whose errand it is, who may be told what its owner allowed them). On the text the post would write (and on
 * nothing else), outside any transaction:
 *  1. the verbatim guard (`guardHit`: free, local) — a shared run of text, a date, a number of 4 digits or more of any item;
 *  2. clean → `reveals`, the site judge, with THE measured wording and threshold of an errand's (`revealsRequest`, `ERRANDS.revealsAt`),
 *     20 items a call, at most `ERRANDS.revealsCalls` calls (so at most `ERRANDS.revealsMax` items, ranked by overlap with the text, then
 *     newest), each call reserved on the friends' count first (`reserveFriendCalls`, bucket `guard`) and its items read again just before
 *     the send. FAIL CLOSED: an item asked without an answer, a failed call, a refused count, a null threshold and no judgement model
 *     are hits; `at` says `unchecked` when it was not asked or the call failed, so that nobody blames the line. Under `ERRANDS.unjudgedVault` `exclude` a note the judge may never read is not sent (the verbatim guard still holds it).
 * Before each call, `stands` is asked (review #4): once the turn no longer stands — its friendship ended or moved on, its run interrupted
 * (a removal, an owner's stop or message) — nothing more is reserved, read or sent (`gone`).
 * `basis`: the record of the items the check started from (`friendBasis`), which the post holds the line to under the memory locks
 * (`friendBasisNow`, review #2): a note placed in the vault, edited or taken out meanwhile makes the line unchecked, never posted.
 * Cost per line: nothing, or ⌈items / 20⌉ calls (40 items → 2). `clean` only when nothing hit. Counted `friend_guard {verdict}`; nothing
 * of the text or of an item is logged.
 * `count`: whose daily allowance the calls are reserved and made on — a friend chat's own (the default), or the feature whose line this
 * guard holds back (an errand's answer carrying its owner's words is the errand's: errands/judge.ts `errandGuardCount`), so that one
 * feature's day used up never stops the other's.
 */
export async function friendGuard(
  deps: FriendJudgeDeps & { config: FriendJudgeDeps["config"] & Pick<Config, "errands"> },
  speaker: GuardedSpeaker,
  text: string,
  stands: () => Promise<boolean> = async () => true,
  count: GuardCount = friendGuardCount(deps),
): Promise<{ verdict: FriendVerdict; basis: string; at?: "verbatim" | "reveals" | "unchecked" }> {
  const E = deps.config.errands;
  const items = await guardItemsOf(deps.db, speaker);
  const basis = friendBasis(items);
  const said = (verdict: "hit" | "no_count", at: "verbatim" | "reveals" | "unchecked") => {
    deps.log.info({ metric: count.log.metric, verdict, at }, `${count.log.line} was held back by the guard`);
    return { verdict, basis, at };
  };
  if (guardHit(text, items)) return said("hit", "verbatim");
  const eligible = (i: GuardItem): boolean => !(E.unjudgedVault === "exclude" && i.unjudged);
  const all = items.filter(eligible);
  if (all.length === 0) return { verdict: "clean", basis };
  const cap = guardItemsLimit(E);
  if (all.length > cap) deps.log.info({ metric: count.log.capped }, `${count.log.line}: its reveals check left items unasked`);
  const asked = ranked(all, text).slice(0, cap);
  const at = E.revealsAt;
  // A null threshold: every item a hit, nothing sent, nothing counted.
  if (at === null) return said("hit", "reveals");
  const itemKey = (i: GuardItem): string => `${i.kind}:${i.id}`;
  for (let from = 0; from < asked.length; from += REVEALS_PER_CALL) {
    const batch = asked.slice(from, from + REVEALS_PER_CALL);
    // The turn still stands, or nothing more is asked.
    if (!(await stands())) {
      deps.log.info({ metric: count.log.metric, verdict: "gone" }, `${count.log.line} was not checked further: its turn no longer stands`);
      return { verdict: "gone", basis };
    }
    // The count reserved FIRST; a refusal is a hit (fail closed).
    const refusal = await count.reserve(speaker.ownerId);
    if (refusal !== null) return said(refusal, "unchecked");
    // Then the items read again, just before the send: one placed in the vault by hand since is not sent under `exclude`; one gone is
    // not asked; an edited one is asked as it is now (and the post finds the basis moved).
    const now = new Map((await guardItemsOf(deps.db, speaker)).filter(eligible).map((i) => [itemKey(i), i]));
    const send = batch.flatMap((i) => now.get(itemKey(i)) ?? []);
    if (send.length === 0) continue;
    const request = revealsRequest(text, send.map((i) => i.text));
    const answers = await count.ask(speaker.ownerId, request.state, request.questions);
    if (answers === null) return said("hit", "unchecked");
    if (request.read(answers, at).some((revealed) => revealed)) return said("hit", "reveals");
  }
  return { verdict: "clean", basis };
}

/**
 * The record of a guard's items (sha-256): every item's kind, id, text and whether the judge may read it (`unjudged`, which the account's
 * `new_notes` moves), in a fixed order. Equal records: nothing the guard reads has moved — no item added, gone, edited (an undo that puts
 * an old text back is the same text: the same words were checked), moved into or out of the vault, or set apart from the judge.
 */
export function friendBasis(items: readonly GuardItem[]): string {
  const rows = items.map((i) => [i.kind, i.id, i.text, i.unjudged] as const).sort((x, y) => (`${x[0]}:${x[1]}` < `${y[0]}:${y[1]}` ? -1 : 1));
  return createHash("sha256").update(JSON.stringify(rows), "utf8").digest("hex");
}

/**
 * The speaker's items as they are now, under the memory locks every write of them takes — the owner's room, the Agent's room, its
 * hearsay (memory/write.ts; the errand post's order, errands/basis.ts `lockMemoryOf`: last, after the chat's, the Agent's and the
 * friendship's rows) — held to the commit, as their record (`friendBasis`).
 */
export async function friendBasisNow(t: Tx, speaker: GuardedSpeaker): Promise<string> {
  await lockRoom(t, { kind: "owner", ownerId: speaker.ownerId });
  await lockRoom(t, { kind: "self", agentId: speaker.agentId });
  await lockHearsay(t, speaker.agentId);
  return friendBasis(await guardItemsOf(t, speaker));
}
