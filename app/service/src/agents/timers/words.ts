import type { Question } from "../../judge/client.ts";
import type { ToolSpec } from "../../models/gateway.ts";
import { momentWords } from "./when.ts";

/**
 * What the model is told of timers (design 2026-12-16, step 2 as built), in a leaf of its own so that the context and the prompt read
 * it whatever order the agents' modules load in. Facts and notes only: never a sentence for the Agent to say (principle P2).
 */

export const TIMER = "timer";

/**
 * The one tool (agents/timers/tool.ts). Its description carries what it is for and its rules; no system text names it. The shape is
 * closed: four repeats, one clock time, and `in_minutes` for "in twenty minutes".
 */
export const timerSpec: ToolSpec = {
  name: TIMER,
  description:
    "主人让你到时间或定期做一件事（如每周一早上报天气）时用，也用来查看、改时间、停掉。只算主人自己说的。到点时系统把主人原话交给你，你在原处回复。" +
    "最细到每天固定时刻，一天几次就定几个。按主人时区；说得含糊就挑个合适时刻并在回复里说出来。要做的事变了，就停掉旧的再定新的。结果是事实（ISO 时间），照它说。",
  parameters: {
    type: "object",
    properties: {
      do: { type: "string", enum: ["set", "list", "change", "stop"] },
      number: { type: "integer", description: "list 里的编号" },
      repeat: { type: "string", enum: ["once", "daily", "weekly", "monthly"] },
      date: { type: "string", description: "YYYY-MM-DD" },
      time: { type: "string", description: "HH:MM" },
      in_minutes: { type: "integer", minimum: 1, description: "几分钟后，代替 date、time" },
      weekdays: { type: "array", items: { type: "integer", minimum: 1, maximum: 7 }, description: "1 周一…7 周日" },
      day: { type: "integer", minimum: 1, maximum: 31, description: "每月几号" },
      what: { type: "string", maxLength: 40, description: "set：要做的事，几个字" },
    },
    required: ["do"],
    additionalProperties: false,
  },
};

/** The notes of the tool's answers (said to the model, never posted). */
export const TIMER_NOTES = {
  set: "定好了。到时间系统会把主人这次的话交给你。告诉主人时照 rule 和 next 说。",
  changed: "时间改好了，要做的事没变。告诉主人时照 rule 和 next 说。",
  unsure: "从主人这句话看不出要你到时间或定期做事，这次没有定。不清楚就问问主人。",
  stopped: "停掉了，以后不会再到时间做。",
  resumed: "继续了。",
  past: "这个时间已经过了，没有定。照实告诉主人。",
  owner_only: "只有你的主人亲口说的才能定时、改或停。这次什么也没做，照实告诉对方。",
  not_found: "没有这个编号。先用 list 看看定好的。",
  full: "已经定了很多件事，这次没有定。照实告诉主人，可以先停掉用不上的。",
} as const;

/** What a run made by a timer carries (`agent_runs.timed`), and the history reads back: the fact it was made from. */
export interface Timed {
  /** The timer. */
  id: string;
  /** Its number with this Agent (`定时 n`). */
  n: number;
  /** The owner's own sentence. */
  said: string;
  /** Where the owner said it (its seq in the room): a reader who came after it is never shown it. Null: not known. */
  saidSeq: number | null;
  /** What the Agent noted it as, when it was set. */
  what: string;
  /** When the timer was set (ISO). */
  setAt: string;
  /** The moment that came (ISO). */
  at: string;
  /** When the worker queued the reply (ISO): the present it is told is never earlier. */
  firedAt: string;
  /** Its answers went unread: this firing stops it and says so. */
  stop?: true;
}

/** A stored `timed` read back, or null (a row written otherwise). */
export function timedOf(v: unknown): Timed | null {
  if (typeof v !== "object" || v === null) return null;
  const t = v as Record<string, unknown>;
  if (typeof t.id !== "string" || typeof t.n !== "number" || typeof t.said !== "string" || typeof t.what !== "string" || typeof t.setAt !== "string" || typeof t.at !== "string") return null;
  const firedAt = typeof t.firedAt === "string" ? t.firedAt : t.at;
  const saidSeq = typeof t.saidSeq === "number" && Number.isSafeInteger(t.saidSeq) ? t.saidSeq : null;
  return { id: t.id, n: t.n, said: t.said, saidSeq, what: t.what, setAt: t.setAt, at: t.at, firedAt, ...(t.stop === true ? { stop: true as const } : {}) };
}

/**
 * Whether the owner's sentence may be shown to a reply whose history starts after `from` (its strictest reader's line: in a group the
 * asker's line, in the Agent's own conversation 0): the sentence is history at its own place, as every message is. A sentence of
 * unknown place is shown nowhere but the owner's own conversation.
 */
export const saidShown = (timed: Pick<Timed, "saidSeq">, from: number, own: boolean): boolean => (timed.saidSeq === null ? own : timed.saidSeq > from);

/** A day as the facts say it: `12月16日`. */
const dayWords = (at: Date, zone: string): string => momentWords(at, zone).split(" ")[0]!;

/** Late by more than this, the fact says both the moment agreed and the time now. */
const LATE_MS = 5 * 60_000;

/**
 * The turn a timed reply answers, last, in the system's voice (`created`: never something the owner wrote): the owner's sentence and
 * the day it was said, the moment that came, and what to do with it — do it, without explaining that it came by itself or greeting
 * each time. A firing whose answers went unread (`stop`): it does not do the thing; it says in its own words that it stops, and where
 * to go on.
 */
export function timedTurn(timed: Timed, zone: string, begun: Date, shown: boolean): string {
  // The present: when the reply begins — never before the moment the worker queued it.
  const now = new Date(Math.max(begun.getTime(), Date.parse(timed.firedAt)));
  const said = shown
    ? `主人在 ${dayWords(new Date(timed.setAt), zone)} 对你说过：「${timed.said}」（定时 ${timed.n}，你记作「${timed.what}」）。`
    : `主人在 ${dayWords(new Date(timed.setAt), zone)} 让你定时做一件事（定时 ${timed.n}）。`;
  const at = new Date(timed.at);
  const when =
    now.getTime() - at.getTime() > LATE_MS
      ? `约定的时间是 ${momentWords(at, zone)}，现在是 ${momentWords(now, zone)}，晚了一些。`
      : `现在是 ${momentWords(now, zone)}，到了约定的时间。`;
  if (timed.stop) {
    return `（系统：${said}${when}你按时发的最近几条，主人都还没看。这次不做了，以后的也先停下：用你自己的口吻，一两句话告诉主人你先停了，想继续就点这条消息下面的「继续」。）`;
  }
  return `（系统：${said}${when}照主人这句话去做：直接说要说的，不用解释这是按时发的，也不用每次打招呼。）`;
}

/**
 * What a later reply sees before an answer a timer made: the fact, short, in the system's voice — with the owner's sentence and the note
 * made of it only when the reply may be shown that sentence where it was said (`shown`: `saidShown`).
 */
export function timedHistory(timed: Timed, zone: string, shown: boolean): string {
  const at = new Date(timed.at);
  const set = `主人 ${dayWords(new Date(timed.setAt), zone)} 定的时间 ${momentWords(at, zone)}`;
  if (timed.stop) return `（系统：到了${set}，你按时发的几条主人都没看，你${shown ? `停下了「${timed.what}」` : "先停下了"}。）`;
  return shown ? `（系统：到了${set}：「${timed.said}」）` : `（系统：到了${set}，下面是你按时发的。）`;
}

/**
 * The one question put to the decision model before a timer is saved (agents/timers/tool.ts), about the owner's own typed message that
 * caused the reply alone — never a file, a quote, a page or anyone else's words. Kept here, in one place.
 */
export const TIMER_QUESTION: Question = {
  key: "timer_asked",
  type: "noul",
  instructions: "Does `owner_said` ask the assistant to do something at a set later time or on a repeating schedule (a reminder, a report at a given hour, something every day or week), or to change when such a thing happens?",
  criteria: {
    true: "the person asks for it to happen later or repeatedly, or to move its time (remind me tomorrow at three, every Monday at eight tell me…, move it to 7:30)",
    false: "anything else: a question, a request to do something now, talk about schedules without asking for one, or words that only mention a time",
  },
};
/** Above this the answer is yes. */
export const TIMER_YES = 0.7;
