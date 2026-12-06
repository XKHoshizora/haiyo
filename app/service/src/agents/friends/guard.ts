import type { Config } from "../../config.ts";
import { guardHit, guardItemsOf, type GuardItem } from "../../errands/guard.ts";
import { REVEALS_PER_CALL, revealsRequest } from "../../errands/judge.ts";
import { ranked } from "../../errands/notes.ts";
import { askFriendJudge, reserveFriendCalls, type FriendJudgeDeps } from "./judge.ts";

/**
 * Agent friends, step A (design §3.2): the guard before a friend chat's turn is posted — the errand's guard, generalised from an errand
 * to an item source, and not weaker than it.
 *
 * The items are the SPEAKER'S side's: every vault note of its owner, every vault note of the Agent's own, and all of the Agent's hearsay
 * (errands/guard.ts `guardItemsOf`): nothing is released — a friend chat releases nothing. On the text the post would write (and on
 * nothing else), outside any transaction:
 *  1. the verbatim guard (`guardHit`: free, local) — a shared run of text, a date, a number of 4 digits or more of any item;
 *  2. clean → `reveals`, the site judge, with THE measured wording and threshold of an errand's (`revealsRequest`, `ERRANDS.revealsAt`),
 *     20 items a call, at most `ERRANDS.revealsCalls` calls (so at most `ERRANDS.revealsMax` items, ranked by overlap with the text, then
 *     newest), each call reserved on the friends' count first (`reserveFriendCalls`, bucket `guard`) and its items read again just before
 *     the send. FAIL CLOSED: an item asked without an answer, a failed call, a refused count, a null threshold and no judgement model
 *     are hits. Under `ERRANDS.unjudgedVault` `exclude` a note the judge may never read is not sent (the verbatim guard still holds it).
 * Cost per line: nothing, or ⌈items / 20⌉ calls (40 items → 2). `clean` only when nothing hit. Counted `friend_guard {verdict}`; nothing
 * of the text or of an item is logged.
 */
export async function friendGuard(
  deps: FriendJudgeDeps & { config: FriendJudgeDeps["config"] & Pick<Config, "errands"> },
  speaker: { ownerId: string; agentId: string },
  text: string,
): Promise<"clean" | "hit" | "no_count"> {
  const E = deps.config.errands;
  const items = await guardItemsOf(deps.db, speaker);
  const said = (verdict: "hit" | "no_count", at: "verbatim" | "reveals"): "hit" | "no_count" => {
    deps.log.info({ metric: "friend_guard", verdict, at }, "a friend chat's line was held back by the guard");
    return verdict;
  };
  if (guardHit(text, items)) return said("hit", "verbatim");
  const eligible = (i: GuardItem): boolean => !(E.unjudgedVault === "exclude" && i.unjudged);
  const all = items.filter(eligible);
  if (all.length === 0) return "clean";
  const cap = Math.min(E.revealsMax, REVEALS_PER_CALL * E.revealsCalls);
  if (all.length > cap) deps.log.info({ metric: "friend_reveals_capped" }, "a friend chat's reveals check left items unasked");
  const asked = ranked(all, text).slice(0, cap);
  const at = E.revealsAt;
  // A null threshold: every item a hit, nothing sent, nothing counted.
  if (at === null) return said("hit", "reveals");
  const itemKey = (i: GuardItem): string => `${i.kind}:${i.id}`;
  for (let from = 0; from < asked.length; from += REVEALS_PER_CALL) {
    const batch = asked.slice(from, from + REVEALS_PER_CALL);
    // The count reserved FIRST; a refusal is a hit (fail closed).
    const refusal = await reserveFriendCalls(deps, speaker.ownerId, 1, "guard");
    if (refusal !== null) return said(refusal === "no_judge" || refusal === "unread" ? "hit" : "no_count", "reveals");
    // Then the items read again, just before the send: one placed in the vault by hand since is not sent under `exclude`; one gone is
    // not asked; an edited one is asked as it is now.
    const now = new Map((await guardItemsOf(deps.db, speaker)).filter(eligible).map((i) => [itemKey(i), i]));
    const send = batch.flatMap((i) => now.get(itemKey(i)) ?? []);
    if (send.length === 0) continue;
    const request = revealsRequest(text, send.map((i) => i.text));
    const answers = await askFriendJudge(deps, request.state, request.questions);
    if (answers === null || request.read(answers, at).some((revealed) => revealed)) return said("hit", "reveals");
  }
  return "clean";
}
