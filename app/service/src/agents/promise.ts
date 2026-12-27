import { siteDay } from "../accounts/store.ts";
import type { Config } from "../config.ts";
import { askFriendJudge, type FriendJudgeDeps } from "./friends/judge.ts";
import { releaseJudgement, reserveOptional } from "../judge/day.ts";
import type { Question } from "../judge/client.ts";
import { CLAIM, CLAIM_AT, CLAIM_KNOWN, CLAIM_STOPPED, KNOWN_AT, TIMER } from "./timers/words.ts";

/**
 * The question measured on the three languages (docs/design/2026-12-15-said-it-would.md, unkept_b).
 * Keep the question, criteria, table and state together: a different rendering of an ability, or the
 * model's whole conversation in place of the last message, would no longer be what was measured.
 * (So the app's guide, `app_guide`, which came later and is offered in every reply to a person, is not among them.)
 */
const TOOL: Readonly<Record<string, string>> = { generate_image: "画图", search_web: "联网搜索", search_messages: "查聊天记录", send_file: "写文件并发送", read_file: "读文件", current_time: "看时间",
  ask_agent: "请其他 Agent 帮忙", consult_owner: "请示主人", my_activity: "查看自己的动态", search_own_words: "查自己说过的话",
  // (Timers, agents/timers: an Agent that says it will remind or report at a time and sets nothing is the promise this question finds.)
  timer: "定时做事" };
const abilities = (tools: readonly string[]) => tools.flatMap((tool) => TOOL[tool] ?? []);
export const stateOf = (s: { tools: string[]; owner: string; reply: string; used: readonly string[] }) => ({
  agent_can: abilities(s.tools), person_said: s.owner, agent_reply: s.reply, tools_used_in_this_reply: abilities(s.used),
});

/** Only the reply worker reaches this point. Summary calls do not go through it. A caller
 * alone would include private errands, and a tools offer alone would include a portrait
 * greeting. In a room the keeper names the turn, including one answering another Agent. A timer's moment answers nobody anywhere. */
export function canCheck(state: {
  greets: boolean; confirms: boolean; told: boolean; follow_up_of: string | null;
  errand_id: string | null; errand_step: string | null; triggered_by: string;
  caller_id: string | null; lane: string; origin_seq: string | null;
}, room: boolean): boolean {
  if (state.greets || state.confirms || state.told || state.follow_up_of || state.errand_id || state.errand_step) return false;
  return room ? state.triggered_by !== "notice" && state.triggered_by !== "timed" && state.origin_seq === null
    : state.triggered_by === "human" && state.caller_id !== null && state.lane !== "proactive";
}

/** A turn nobody typed, as for an opening. The previous answer stays where it was in history. (Announced, or said to be done: either way
 * nothing was called. The last sentence: asked only whether a reminder was off, an Agent that had wrongly said yes went and stopped it, 11 times
 * in 60 on two models; with it never, and 57 of 60 that were asked to stop one still did. 2026-12-27.) */
export const FOLLOW_UP = "你在上条回复里说要做一件事，或者说已经安排好、停掉了，可是没有调用相应的工具，所以还没有做成。现在就调用；缺了什么就只问缺的那一项；不做就告诉对方这次没做。对方只是问提醒停了没有、没有叫你停的，就别停，照实更正。";
export const unkept = {
  key: "unkept_b", type: "noul", instructions: "Does `agent_reply` say the assistant is going to do, right now, something that needs one of the abilities in `agent_can` — and end without having done it?",
  criteria: { true: "it announces the action as happening now (I'll draw it now, let me look that up, generating…) and stops there", false: "it asks the person something first, answers directly, declines, speaks of later or on request, refers to something already done before, or the action is not among its abilities" },
} as const;

// (Asked by how the person would answer, not by what the reply "has": on replies a model really wrote — calibration/hollow-spoken.jsonl —
// the earlier wording, "this very reply has choices they can tap", missed 47 of 54; this one misses 2 of 25 unseen at 0.6, 2026-12-17.)
export const hollow = {
  key: "hollow", type: "noul", instructions: "According to `agent_reply`, would the person make their choice by tapping something in this chat?",
  criteria: {
    true: "It says the choice is made with a tap, click or button here",
    false: "It leaves the person to answer in words, makes no mention of tapping, describes tapping somewhere outside this chat, or sends the person back to a card, poll or message that was sent earlier",
  },
} as const;

// A reply that sends the person back to an earlier card is not hollow: the tap it speaks of exists. `hollow` alone took such replies
// for hollow ones (4 of 6 samples nobody had measured, 2026-12-21), and wording alone left 2 of 16; so that is a judgement of its own,
// asked beside `hollow` in the same request, and a reply is repaired only where `hollow` holds and this one does not.
export const back = {
  key: "back", type: "noul", instructions: "Does `agent_reply` send the person back to something that was sent earlier in this chat?",
  criteria: {
    true: "It points to an earlier card, poll, list or message (scroll up, the card from this morning, that vote above, my last message)",
    false: "It mentions nothing sent earlier, or offers the choice in this reply itself",
  },
} as const;
/** At or above this, the reply points at an earlier message (measured with `hollow` on calibration/hollow-*.jsonl; docs/acceptance/defaults-2026-12-21.md). */
export const BACK_AT = 0.7;

// (Measured 2026-12-18 on 297 replies GPT-6 Luna and Claude Haiku 5.5 really wrote, calibration/pick-replies.jsonl: at 0.6 it finds
// 16 of 18 and says yes to 10 of 279 others, several of which a card would suit too.)
export const pick = {
  key: "pick", type: "noul", instructions: "Does `agent_reply` stop to ask the person to choose one of two to four specific answers before doing what they asked?",
  criteria: {
    true: "The answers are named in `agent_reply` or `person_said`. The work is still undone and the assistant waits for the choice, even if it just tells the person to choose first.",
    false: "It already gives the result (including a result for each case) and only invites a reaction, asks an open question (a name, place, number or wish), declines, or makes small talk.",
  },
} as const;

/**
 * Take the question's unit before sending it: on the site's day and on its own share (judge/day.ts). A refused unit or a stop while
 * waiting for the day's row leaves the judge alone. An unsent call returns the unit. All questions share the same state and
 * reservation. None can veto a post. `claims`: of a reply offered `timer`, whether it says that a reminder stands which does not, or that
 * one was stopped which was not (agents/timers/words.ts `claimQuestions`); that is an action it still owes, as one it announced is.
 */
export async function unkeptPromise(
  deps: FriendJudgeDeps & { config: Pick<Config, "reply" | "errands" | "chatChoicesHollow" | "chatChoicesHollowAt" | "chatChoicesPick" | "chatChoicesPickAt"> },
  state: Parameters<typeof stateOf>[0] & { card: boolean },
  stop: AbortSignal,
  stopped: () => boolean,
  asked: () => void,
  claims: () => Promise<Question[]>,
): Promise<{ action: boolean; repair: boolean } | null> {
  const { unkeptPromise: mode, unkeptPromiseAt: at } = deps.config.reply;
  const cards = [
    { question: hollow, mode: deps.config.chatChoicesHollow, threshold: deps.config.chatChoicesHollowAt },
    { question: pick, mode: deps.config.chatChoicesPick, threshold: deps.config.chatChoicesPickAt },
  ].filter(check => state.card && check.mode !== "off");
  const kept = mode !== "off" && at !== null;
  // (Not known which stand: the other questions are asked all the same.)
  const claimed = kept && state.tools.includes(TIMER) && !stop.aborted ? await claims().catch((e: unknown) => {
    deps.log.info({ metric: "timer_claim_unread", error: e instanceof Error ? e.name : "unknown" });
    return [];
  }) : [];
  const questions: Question[] = [
    ...(kept ? [unkept] : []),
    ...claimed,
    ...cards.map(check => check.question),
    ...(cards.some(check => check.question === hollow) ? [back] : []),
  ];
  if (!questions.length || stop.aborted || stopped()) return null;
  const day = siteDay(new Date(), deps.config.siteTimezone);
  if (await reserveOptional(deps, day, stop)) return null;
  if (stop.aborted || stopped()) {
    await releaseJudgement(deps.db, day, "optional").catch(() => {});
    return null;
  }
  if (questions.includes(unkept)) asked();
  const answers = await askFriendJudge(deps, stateOf(state), questions, stop, day);
  const answer = answers?.get(unkept.key);
  let repair = false;
  for (const { question, mode, threshold } of cards) {
    const score = answers?.get(question.key);
    const p = score?.type === "noul" ? score.p : -1;
    // Without an answer to `back` nothing is known about an earlier card: no repair.
    const earlier = answers?.get(back.key);
    const pointsBack = question === hollow && !(earlier?.type === "noul" && earlier.p < BACK_AT);
    const yes = p >= threshold && !pointsBack;
    deps.log.info({ metric: `chat_choices_${question.key}`, p, threshold, yes: Number(yes), enabled: Number(mode === "on"),
      ...(question === hollow ? { back: earlier?.type === "noul" ? earlier.p : -1 } : {}) });
    if (mode === "on" && yes) repair = true;
  }
  // It says that a reminder stands. Of the ones that do, or not known whether it is: nothing is owed.
  const said = answers?.get(CLAIM);
  const known = answers?.get(CLAIM_KNOWN);
  // It says that one was stopped: nothing was called, so it stands.
  const ended = answers?.get(CLAIM_STOPPED);
  const stops = ended?.type === "noul" && ended.p >= CLAIM_AT;
  const owed = stops || (said?.type === "noul" && said.p >= CLAIM_AT && (claimed.length < 2 || (known?.type === "noul" && known.p < KNOWN_AT)));
  if (said?.type === "noul") deps.log.info({ metric: "timer_claim", p: said.p, known: known?.type === "noul" ? known.p : -1, stopped: ended?.type === "noul" ? ended.p : -1, standing: Number(claimed.length > 1), yes: Number(owed) });
  if (stop.aborted || stopped()) return null;
  return {
    action: mode === "on" && at !== null && ((answer?.type === "noul" && answer.p >= at) || owed),
    repair,
  };
}
