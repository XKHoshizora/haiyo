import { z } from "zod";
import { calendarDate, clockTime } from "../agents/timers/when.ts";
import { hasVisibleText } from "../schemas.ts";

export const cardLabel = (max: number) => z.string().refine(s => !/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(s))
  .transform(s => s.trim()).refine(s => hasVisibleText(s) && [...s].length <= max &&
    !/@|[〔〕]|:\/{2}|(?:https?|mailto|tel|data|javascript):|(?:[\p{L}\d-]+\.)+[\p{L}]{2,}|\b(?:\d{1,3}\.){3}\d{1,3}\b/iu.test(s.normalize("NFKC")));

/** Replay checks the same labels as a new offer, without loading message readers or running a tool. */
export const OFFER_CHOICES = "offer_choices";
export const START_POLL = "start_poll";
export const isCard = (name: string) => name === OFFER_CHOICES || name === START_POLL;

const options = (length: number, count: number) => z.array(cardLabel(length)).min(2).max(count)
  .refine(a => new Set(a.map(s => s.normalize("NFKC"))).size === a.length);

export const choiceInput = z.strictObject({ question: cardLabel(40), options: options(12, 4) });
export const pollInput = z.strictObject({
  mode: z.enum(["vote", "signup"]),
  question: cardLabel(40),
  options: options(16, 6),
  closes_at: z.string().optional(),
});

/** Only a new poll checks how far away this time is. A previous call keeps its original local spelling. */
export function pollTime(value: string) {
  const parts = /^(\d{4}-\d{2}-\d{2})[ T](\d\d?:\d\d)$/.exec(value);
  const date = calendarDate(parts?.[1]);
  const time = clockTime(parts?.[2]);
  return date && time ? { ...date, time, wallMs: Date.parse(`${parts![1]}T${time}:00Z`) } : null;
}
