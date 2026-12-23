import { compared, CJK_RUN, CJK_RUN_MIN, DIGIT_RUN, DIGIT_RUN_MIN, LATIN_RUN_MIN, latinRuns, queryForm, windows } from "../agents/tools/web/text.ts";

/**
 * The verbatim guard, as a module of its own with no errand in it (pictures in chat, design 2026-12-07 §7, moved it here unchanged from
 * errands/guard.ts, which re-exports it): the pure check that a text which is about to leave the service shares nothing word for word
 * with a set of items that must not leave — an errand's unreleased vault notes and hearsay (errands/guard.ts), the owner's and the
 * Agent's vault notes for a picture's description (agents/tools/image.ts). No database, no log, no judge.
 */

/** What the guard reads of an item: its text (`vault`: kept for its callers; every rule reads both kinds alike). */
export interface GuardedText {
  text: string;
  vault: boolean;
}

/** The shortest number of a vault note or hearsay item the guard holds a text to (a date is held whatever its digits). */
const NUMBER_MIN = 4;

/** English month names, full or cut short (`Sept` too), each to its number. */
const MONTH_NAMES: ReadonlyArray<[RegExp, number]> = [
  [/^jan(uary)?$/, 1], [/^feb(ruary)?$/, 2], [/^mar(ch)?$/, 3], [/^apr(il)?$/, 4], [/^may$/, 5], [/^june?$/, 6], [/^july?$/, 7],
  [/^aug(ust)?$/, 8], [/^sep(t(ember)?)?$/, 9], [/^oct(ober)?$/, 10], [/^nov(ember)?$/, 11], [/^dec(ember)?$/, 12],
];
const MONTH = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const monthOf = (name: string): number => MONTH_NAMES.find(([re]) => re.test(name))![1];
const ORDINAL = "(?:st|nd|rd|th)?";

/**
 * The written forms of a date the guard reads (ruling g of fix round 2 added the English ones), in this order, each taken out once read:
 *  1. year-month-day: `2026-05-02`, `2026/5/2`, `2026.5.2`, `2026年5月2日`;
 *  2. month-day in Chinese and Japanese: `5月2日`, `5月2号`;
 *  3. English month name, then day: `May 2`, `May 2nd`, `Sept. 30`, `May 2, 2026`;
 *  4. day, then English month name: `2 May`, `2nd May`, `the 2nd of May`;
 *  5. slash dates without a year first, or with a year last: `5/2`, `5/2/2026`, `5/2/26` — read BOTH ways (5-2 and 2-5), as the order of
 *     month and day is the writer's habit.
 * Each date is kept as month-day (`5-2`): another year, or another form, of the same day is the same date (the stricter reading).
 * Every number of a date is a COMPLETE digit token (fix round 2 leftover d): no digit right before or after it, so a year never takes the
 * first four digits of a longer number (`May 2 884212` is the date May 2 and the number 884212) and no date is read inside a number.
 * A slash pair with no year is a FRACTION, not a date, when it is the fraction of a mixed number (`1 1/2`) or an amount followed by its
 * unit (`1/2 cup`, `1/2 of`, `1/2 杯`: `FRACTION_UNIT`); a bare `1/2` is still read both ways (the stricter reading).
 */
type DateRead = (m: RegExpExecArray, before: string, after: string) => Array<[number, number]>;
const DATE_FORMS: ReadonlyArray<{ re: RegExp; read: DateRead }> = [
  { re: /(?<!\d)(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})(?!\d)\s*[日号]?/gu, read: (m) => [[Number(m[2]), Number(m[3])]] },
  { re: /(?<!\d)(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/gu, read: (m) => [[Number(m[1]), Number(m[2])]] },
  {
    re: new RegExp(`(?<![\\p{L}])${MONTH}\\.?\\s+(\\d{1,2})${ORDINAL}(?![\\p{L}\\d])(?:,?\\s*\\d{4}(?!\\d))?`, "gu"),
    read: (m) => [[monthOf(m[1]!), Number(m[2])]],
  },
  {
    re: new RegExp(`(?<![\\p{L}\\d])(\\d{1,2})${ORDINAL}\\s+(?:of\\s+)?${MONTH}(?![\\p{L}])`, "gu"),
    read: (m) => [[monthOf(m[2]!), Number(m[1])]],
  },
  {
    re: /(?<![\d/])(\d{1,2})\/(\d{1,2})(\/(?:\d{4}|\d{2}))?(?![\d/])/gu,
    read: (m, before, after) =>
      m[3] === undefined && (MIXED_NUMBER.test(before) || FRACTION_UNIT.test(after))
        ? []
        : [
            [Number(m[1]), Number(m[2])],
            [Number(m[2]), Number(m[1])],
          ],
  },
];
/** A whole number and a space right before a slash pair: a mixed number's fraction (`1 1/2`). */
const MIXED_NUMBER = /\d\s+$/u;
/** A unit (or `of`) right after a slash pair: an amount (`1/2 cup`, `3/4 inch`, `1/2 of it`, `1/2杯`). */
const FRACTION_UNIT =
  /^\s*(?:(?:cups?|tsp|tbsp|teaspoons?|tablespoons?|oz|ounces?|lbs?|pounds?|kg|g|grams?|ml|lit(?:er|re)s?|inch(?:es)?|feet|ft|miles?|km|cm|mm|hours?|hrs?|minutes?|mins?|of)(?![\p{L}\d])|[杯勺匙碗片块份个斤克升]|小时|公斤|毫升|分钟|公里|カップ|個|時間)/u;

/** The dates in `text` (NFKC, lower case), each as month-day (`5-2`), and the text with them taken out. */
function datesOf(text: string): { dates: Set<string>; rest: string } {
  let rest = text.normalize("NFKC").toLowerCase();
  const dates = new Set<string>();
  for (const form of DATE_FORMS) {
    rest = rest.replace(form.re, (...args: unknown[]) => {
      // (match, …groups, offset, whole string): the context a slash pair is read in.
      const whole = args.at(-1) as string;
      const offset = args.at(-2) as number;
      const m = args.slice(0, -2) as unknown as RegExpExecArray;
      const before = whole.slice(0, offset);
      const after = whole.slice(offset + (m[0] as string).length);
      for (const [month, day] of form.read(m, before, after)) if (month >= 1 && month <= 12 && day >= 1 && day <= 31) dates.add(`${month}-${day}`);
      return " ";
    });
  }
  return { dates, rest };
}

/**
 * The verbatim guard (pure): true when `text` shares with any item a run the web query's guard refuses — 6 CJK characters in a row, 7
 * digits in a row (both in the comparison form, `compared`), 3 Latin words in a row (in `queryForm`) — or holds a date of an item (the
 * same month and day, in any of the written forms `DATE_FORMS` reads) or a number of 4 digits or more of one (dates taken out first, so
 * that the year of a date is not a number of its own; found in the text's comparison form). Vault notes and hearsay alike (ruling g).
 * No owner-typed exemption.
 */
export function guardHit(text: string, items: ReadonlyArray<GuardedText>): boolean {
  return guardFor(items)(text);
}

/**
 * `guardHit` against one set of `items`, for many texts: what it reads of the items worked out once (their comparison forms, Latin runs,
 * dates and numbers), each text then held to them exactly as `guardHit` holds it. A file an Agent makes is guarded so, string by string
 * (attachments/making/guard.ts).
 */
export function guardFor(items: ReadonlyArray<GuardedText>): (text: string) => boolean {
  const read = items.map((item) => {
    const { dates, rest } = datesOf(item.text);
    return { form: compared(item.text), latin: new Set(latinRuns(queryForm(item.text), LATIN_RUN_MIN)), dates, numbers: (rest.match(/[0-9]+/g) ?? []).filter((n) => n.length >= NUMBER_MIN) };
  });
  return (text: string): boolean => {
    if (read.length === 0) return false;
    const form = compared(text);
    const runs = [...windows(form, CJK_RUN, CJK_RUN_MIN), ...windows(form, DIGIT_RUN, DIGIT_RUN_MIN)];
    const latin = latinRuns(queryForm(text), LATIN_RUN_MIN);
    const textDates = datesOf(text).dates;
    for (const item of read) {
      if (runs.some((w) => item.form.includes(w))) return true;
      if (latin.some((r) => item.latin.has(r))) return true;
      for (const d of item.dates) if (textDates.has(d)) return true;
      for (const n of item.numbers) if (form.includes(n)) return true;
    }
    return false;
  };
}

/** How few CJK characters in a row are a piece of a note: a small town, a full name. */
const PIECE_MIN = 3;
/** A piece of grammar, not of a note (`ている`). */
const HIRAGANA = /^\p{scx=Hiragana}+$/u;
/** Two words in a row both written with a capital: a name, as a note writes one (`Mia Chen`). Their one form is `latinRuns`'. */
const NAME_PAIR = /(?<![\p{L}\p{N}])(?=(\p{Lu}[\p{Script=Latin}\p{M}0-9]*)[^\p{L}\p{N}]+(\p{Lu}[\p{Script=Latin}\p{M}0-9]*))/gu;
const namesIn = (note: string): string[] => [...note.normalize("NFKC").matchAll(NAME_PAIR)].flatMap((m) => latinRuns(queryForm(`${m[1]} ${m[2]}`), 2));

/**
 * The guard on a web query while somebody else's text is in sight (agents/given.ts; tools/web/tool.ts runs it after `guardQuery`): true
 * when `text` holds a small piece of a note — 3 CJK characters in a row, a date (month-day), a number of 4 digits or more, a name of two
 * words — that stands in none of the `released` texts: what the owner last typed, and what the run has read of others (no secret of the
 * owner's). A year within one of `year` is no piece: it says only when it is asked. What an ordinary search shares with a note is most
 * often a word of two characters or one English word, and those pass. A guard, not a proof. Pure.
 */
export function pieceBeyond(text: string, released: readonly string[], notes: readonly string[], year: number): boolean {
  if (notes.length === 0) return false;
  const form = compared(text);
  const free = released.map(compared);
  const beyond = (piece: string): boolean => form.includes(piece) && !free.some((f) => f.includes(piece));
  const runs = new Set(windows(form, CJK_RUN, PIECE_MIN).filter((w) => !HIRAGANA.test(w)));
  const pairs = new Set(latinRuns(queryForm(text), 2));
  const dates = datesOf(text).dates;
  for (const note of notes) {
    if (windows(queryForm(note), CJK_RUN, PIECE_MIN).some((w) => runs.has(w) && beyond(w))) return true;
    if (namesIn(note).some((n) => pairs.has(n) && !released.some((r) => latinRuns(queryForm(r), 2).includes(n)))) return true;
    const read = datesOf(note);
    if ([...read.dates].some((d) => dates.has(d) && !released.some((r) => datesOf(r).dates.has(d)))) return true;
    if ((read.rest.match(/[0-9]+/g) ?? []).some((n) => n.length >= NUMBER_MIN && !(n.length === 4 && Math.abs(Number(n) - year) <= 1) && beyond(n))) return true;
  }
  return false;
}

/**
 * The verbatim guard with what someone typed released PIECE BY PIECE (pictures in chat, design 2026-12-07 §7; the image fix round,
 * finding 4): true when `text` shares with any item something `guardHit` refuses — a run of 6 CJK characters or 7 digits, 3 Latin words
 * in a row, a date (month-day), a number of 4 digits or more — that `typed` does not itself contain. Typing one fact of a note releases
 * that fact, never the rest of the note. Pure; `guardHit`, and the errands that use it, are not changed by it.
 */
export function guardHitBeyond(text: string, typed: string, items: ReadonlyArray<GuardedText>): boolean {
  const form = compared(text);
  const typedForm = compared(typed);
  const runs = [...windows(form, CJK_RUN, CJK_RUN_MIN), ...windows(form, DIGIT_RUN, DIGIT_RUN_MIN)].filter((w) => !typedForm.includes(w));
  const typedLatin = new Set(latinRuns(queryForm(typed), LATIN_RUN_MIN));
  const latin = latinRuns(queryForm(text), LATIN_RUN_MIN).filter((r) => !typedLatin.has(r));
  const typedDates = datesOf(typed).dates;
  const textDates = [...datesOf(text).dates].filter((d) => !typedDates.has(d));
  for (const item of items) {
    const itemForm = compared(item.text);
    if (runs.some((w) => itemForm.includes(w))) return true;
    if (latin.length > 0) {
      const itemLatin = new Set(latinRuns(queryForm(item.text), LATIN_RUN_MIN));
      if (latin.some((r) => itemLatin.has(r))) return true;
    }
    const { dates, rest } = datesOf(item.text);
    if (textDates.some((d) => dates.has(d))) return true;
    for (const n of rest.match(/[0-9]+/g) ?? []) if (n.length >= NUMBER_MIN && form.includes(n) && !typedForm.includes(n)) return true;
  }
  return false;
}
