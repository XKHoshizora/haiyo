import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { longer, type Chat } from "../scripts/try-window.ts";

/**
 * The long chats the window is measured with say the same thing all through: what is said to happen on a day happens on that day. The days are
 * the ones `try-window.ts` gives the lines, which are also what a search shows beside them. One that says "明天面试" ten days after the day it
 * named would have an Agent asked about it answer either.
 */
const dir = new URL("../calibration/long-chats/", import.meta.url);
const chats = readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => ({ ...(JSON.parse(readFileSync(new URL(f, dir), "utf8")) as Chat), kind: "long" as const }));

const DAY = 86_400_000;
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const WEEK: Record<string, number> = { 日: 0, 天: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 月: 1, 火: 2, 水: 3, 木: 4, 金: 5, 土: 6, sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 };
const MONTH = `(${MONTHS.join("|")})`;
const DATE = new RegExp(`(?:(\\d+)月)?(\\d+)[号日](?!前|分|目|間)|${MONTH} (\\d+)|(\\d+) ${MONTH}`, "gi");
const WEEKDAY = /(下|这个|今度の)?周([一二三四五六日])|([月火水木金土日])曜|(next )?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)/gi;

/** The dates written in `text`, said on `on` (midnight, UTC): one without its month is the next such day. */
const datesIn = (text: string, on: number): number[] => [...text.matchAll(DATE)].map(([, m, d, name, nameDay, dayName, named]) => {
  const said = new Date(on);
  const day = Number(d ?? nameDay ?? dayName);
  const month = m ? Number(m) - 1 : name || named ? MONTHS.indexOf((name ?? named)!.toLowerCase()) : said.getUTCMonth() + Number(day < said.getUTCDate());
  // (The chats run from October to December: January to September are the next year's.)
  return Date.UTC(2026 + Number(month < 9), month, day);
});
const ONES = " 一二三四五六七八九";
/** A date in other figures, as datesIn reads it: 十二月七号, 二十六日, "the 18th". */
const figures = (text: string): string => text
  .replace(/([一二三四五六七八九]?)十([一二三四五六七八九]?)(?=[月号日])/g, (_, tens: string, one: string) => String((tens ? ONES.indexOf(tens) : 1) * 10 + (one ? ONES.indexOf(one) : 0)))
  .replace(/[一二三四五六七八九](?=[月号日])/g, (one) => String(ONES.indexOf(one)))
  .replace(new RegExp(`(\\d+)(?:st|nd|rd|th)(?: of ${MONTH})?`, "gi"), (_, day: string, month?: string) => (month ? `${day} ${month}` : `${day}号`));
const weekdaysIn = (text: string): Array<{ next: boolean; day: number }> => [...text.matchAll(WEEKDAY)].map(([, a, zh, ja, b, en]) => ({ next: a === "下" || b !== undefined, day: WEEK[(zh ?? ja ?? en)!.toLowerCase()]! }));

/** The day `text`, said on `on`, puts something on: the last date it names, else tomorrow and the like, else the day of the week. */
function dayNamed(text: string, on: number): number | null {
  const date = datesIn(text, on).at(-1);
  if (date !== undefined) return date;
  if (/后天|in two days/i.test(text)) return on + 2 * DAY;
  if (/in 3 days/i.test(text)) return on + 3 * DAY;
  if (/明天|明日|tomorrow/i.test(text)) return on + DAY;
  const w = weekdaysIn(text)[0];
  if (!w) return null;
  const today = new Date(on).getUTCDay();
  return on + DAY * (w.next ? 7 - ((today + 6) % 7) + ((w.day + 6) % 7) : (w.day - today + 7) % 7 || 7);
}

/** Every line that names a day for something, and the line that says it is happening (or was, that day). */
const HAPPENS: Record<string, Array<[named: number, happening: number]>> = {
  "lc-01": [[9, 13], [101, 179], [113, 179], [119, 143], [129, 249], [137, 143], [227, 311], [235, 243], [305, 311], [319, 355]],
  "lc-02": [[37, 43], [137, 181], [189, 199], [285, 299]],
  "lc-03": [[89, 133], [263, 341], [305, 311], [325, 341]],
  "lc-04": [[47, 205], [87, 287], [135, 253], [167, 345], [247, 253]],
  "lc-05": [[7, 11], [15, 245], [39, 135], [119, 135], [239, 245], [281, 329]],
  "lc-06": [[95, 157], [131, 173], [151, 157]],
  "lc-07": [[3, 355], [79, 145], [133, 139], [189, 305], [203, 259], [253, 259], [301, 305], [349, 355]],
  "lc-08": [[275, 287], [281, 287]],
  "lc-09": [[31, 131], [55, 179], [59, 303], [117, 231], [173, 179], [207, 231], [215, 273], [261, 345], [295, 303], [339, 345]],
  "lc-10": [[69, 71], [113, 192], [260, 320]],
  "lc-11": [[74, 126], [120, 126], [152, 214], [208, 214], [224, 264], [230, 244], [254, 301], [258, 264], [295, 301]],
  "lc-12": [[66, 235], [179, 197], [211, 235], [229, 235], [255, 339], [333, 339]],
};

const iso = (day: number | null | undefined): string => (day == null ? "no day" : new Date(day).toISOString().slice(0, 10));
/** The day (midnight, UTC) of each line of the sample, as `try-window.ts` has it in Shanghai. */
const daysOf = (chat: Chat): Map<number, number> => new Map(longer(chat).lines.filter((l) => l.n > 0).map((l) => [l.n, Math.floor((l.at.getTime() + 8 * 3_600_000) / DAY) * DAY]));

it("what a line names a day for happens on that day", () => {
  // (From lc-13 on they were checked so where they were written, held out as they were: their days are not told here.)
  const told = chats.filter((c) => c.id in HAPPENS);
  expect(told).toHaveLength(12);
  const wrong = told.flatMap((c) => {
    const days = daysOf(c);
    return HAPPENS[c.id]!.flatMap(([named, happening]) => {
      const says = dayNamed(c.lines[named - 1]!.text, days.get(named)!);
      return says === days.get(happening) ? [] : [`${c.id}: line ${named} says ${iso(says)}, line ${happening} is on ${iso(days.get(happening))}`];
    });
  });
  expect(wrong).toEqual([]);
});

it("a date written with a day of the week falls on it, and today is today", () => {
  const wrong = chats.flatMap((c) => {
    const days = daysOf(c);
    const said = [...c.lines.map((l, i) => ({ at: `line ${i + 1}`, text: l.text, on: days.get(i + 1)! })), ...c.questions.map((q, i) => ({ at: `answer ${i + 1}`, text: q.good, on: days.get(q.after)! }))];
    return said.flatMap(({ at, text, on }) => {
      const [dates, weekdays] = [datesIn(text, on), weekdaysIn(text)];
      const today = /今天(?:是)?(?=\d|周)/.test(text);
      return [
        ...(dates.length === 1 && weekdays.length === 1 && new Date(dates[0]!).getUTCDay() !== weekdays[0]!.day ? [`${c.id} ${at}: ${iso(dates[0])} is another day of the week`] : []),
        ...(today && (dates.length > 0 ? dates[0] !== on : weekdays[0]!.day !== new Date(on).getUTCDay()) ? [`${c.id} ${at}: today is ${iso(on)}`] : []),
      ];
    });
  });
  expect(wrong).toEqual([]);
});

it("a date in a right answer, with its month, is one that somebody has named by then (also as tomorrow, or a day of the week), or a line's own day", () => {
  const wrong = chats.flatMap((c) => {
    const days = daysOf(c);
    return c.questions.flatMap((q, i) => {
      // (What needs no line is worked out, not remembered.)
      if (q.needs.length === 0) return [];
      const before = c.lines.slice(0, q.after).flatMap((l, k) => [days.get(k + 1)!, dayNamed(l.text, days.get(k + 1)!) ?? 0, ...datesIn(figures(l.text.replace(/christmas eve/i, "December 24")), days.get(k + 1)!)]);
      return datesIn(q.good.replace(/每月\d+[号日]|(?<!月)\b\d+[号日]/g, ""), days.get(q.after)!).filter((d) => !before.some((b) => iso(b).slice(5) === iso(d).slice(5))).map((d) => `${c.id} answer ${i + 1}: ${iso(d)}`);
    });
  });
  expect(wrong).toEqual([]);
});

it("the first eighteen have been measured with, the last six are held out", () => {
  expect(chats.map((c) => c.heldout)).toEqual([...Array(18).fill(false), ...Array(6).fill(true)]);
});
