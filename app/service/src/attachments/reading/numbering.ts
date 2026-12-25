import { on, valueOf } from "./docx.ts";
import { scanPart } from "./scan.ts";
import type { Zip } from "./zip.ts";

/**
 * A Word document's lists (`word/numbering.xml`) in the reading child, for a person's view (docx-view.ts): what stands before each
 * paragraph that is in one, counted in the order the paragraphs come, as Word writes it — `1.`, `1.2`, `（三）`, `第四章`, or a bullet.
 */

/** What every bullet is told as, whatever sign the file draws. */
export const BULLET = "•";

/** Levels a list has. */
const LEVELS = 9;
/** Characters of a level's text (Word's own limit). */
const LABEL_MAX = 255;

interface Level {
  start: number;
  format: string;
  /** `%1.%2`: where the numbers of the levels stand. */
  text: string;
  /** It begins again after one of the levels 1 to this one; 0: never; null: after every level above it. */
  restart: number | null;
  /** All its numbers are 1, 2, 3, whatever the levels' own are. */
  legal: boolean;
  /** The paragraph style that stands on it. */
  style: string | null;
}
type LevelMap = Map<number, Level>;
/** `sameAs`: a list may be written once, under a name, and used by that name. */
interface List {
  levels: LevelMap;
  sameAs: string | null;
  counts: Array<number | undefined>;
}
/** What a paragraph names: a list, with levels of its own, and with where levels begin again when it is first used. */
interface Use {
  list: string;
  levels: LevelMap;
  starts: Map<number, number>;
  begun: Set<number>;
}

/** A whole number a file writes, if it is one that a list can hold. */
export const whole = (value: string | null | undefined): number | null => (value !== null && value !== undefined && /^[0-9]{1,9}$/.test(value) ? Number(value) : null);

const ROMAN = [["m", 1000], ["cm", 900], ["d", 500], ["cd", 400], ["c", 100], ["xc", 90], ["l", 50], ["xl", 40], ["x", 10], ["ix", 9], ["v", 5], ["iv", 4], ["i", 1]] as const;
function roman(n: number): string {
  let out = "";
  for (const [letters, value] of ROMAN) for (; n >= value; n -= value) out += letters;
  return out;
}
/** a … z, aa, bb … */
const letters = (n: number): string => String.fromCharCode(97 + ((n - 1) % 26)).repeat(Math.ceil(n / 26));
/** 一百零五: `digits` from zero, `units` from the ones. */
function chinese(n: number, digits: string, units: string): string {
  const written = String(n);
  let out = "";
  let gap = false;
  for (let k = 0; k < written.length; k++) {
    if (written[k] === "0") {
      gap = true;
      continue;
    }
    if (gap) out += digits[0];
    gap = false;
    out += digits[Number(written[k])]! + (written.length - 1 - k > 0 ? units[written.length - 1 - k] : "");
  }
  return out;
}
const digits = (own: string) => (n: number): string => String(n).replace(/[0-9]/g, (d) => own[Number(d)]!);
/** One sign for each number, from 1. */
const signs = (all: string) => (n: number): string | undefined => Array.from(all)[n - 1];

/** How numbers are written, by Word's names (`w:numFmt`), each up to the number given; every other, and every other number, is 1, 2, 3. */
const FORMATS: Record<string, readonly [upTo: number, (n: number) => string | undefined]> = {
  decimalZero: [9, (n) => `0${n}`],
  upperRoman: [3999, (n) => roman(n).toUpperCase()],
  lowerRoman: [3999, roman],
  upperLetter: [260, (n) => letters(n).toUpperCase()],
  lowerLetter: [260, letters],
  chineseLegalSimplified: [9999, (n) => chinese(n, "零壹贰叁肆伍陆柒捌玖", " 拾佰仟")],
  ideographTraditional: [10, signs("甲乙丙丁戊己庚辛壬癸")],
  ideographZodiac: [12, signs("子丑寅卯辰巳午未申酉戌亥")],
  decimalEnclosedCircle: [20, signs("①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳")],
  decimalEnclosedParen: [20, signs("⑴⑵⑶⑷⑸⑹⑺⑻⑼⑽⑾⑿⒀⒁⒂⒃⒄⒅⒆⒇")],
  decimalFullWidth: [Number.POSITIVE_INFINITY, digits("０１２３４５６７８９")],
  ideographDigital: [Number.POSITIVE_INFINITY, digits("〇一二三四五六七八九")],
  none: [Number.POSITIVE_INFINITY, () => ""],
};
const COUNTED: (typeof FORMATS)[string] = [9999, (n) => chinese(n, "零一二三四五六七八九", " 十百千").replace(/^一十/, "十")];
for (const name of ["chineseCounting", "chineseCountingThousand", "japaneseCounting", "taiwaneseCounting", "taiwaneseCountingThousand"]) FORMATS[name] = COUNTED;
FORMATS.decimalEnclosedCircleChinese = FORMATS.decimalEnclosedCircle!;

function written(n: number, format: string): string {
  const [upTo, write] = FORMATS[format] ?? [0, String];
  return (n >= 1 && n <= upTo ? write(n) : undefined) ?? (format === "none" ? "" : String(n));
}

export class Numbering {
  private readonly lists = new Map<string, List>();
  private readonly named = new Map<string, List>();
  private readonly uses = new Map<string, Use>();

  async read(zip: Zip, part: string): Promise<void> {
    const stack: string[] = [];
    let list: List | null = null;
    let use: Use | null = null;
    let level: Level | null = null;
    let override: number | null = null;
    await scanPart(zip, part, {
      open: (name, attrs) => {
        const parent = stack.at(-1);
        stack.push(name);
        const value = () => valueOf(attrs) ?? "";
        const at = () => {
          const n = whole(attrs.prefixed("ilvl"));
          return n !== null && n < LEVELS ? n : null;
        };
        if (name === "abstractNum") this.lists.set(attrs.prefixed("abstractNumId") ?? "", (list = { levels: new Map(), sameAs: null, counts: [] }));
        else if (name === "num") this.uses.set(attrs.prefixed("numId") ?? "", (use = { list: "", levels: new Map(), starts: new Map(), begun: new Set() }));
        else if (name === "lvlOverride") override = at();
        else if (name === "lvl") {
          const n = at();
          level = { start: 0, format: "decimal", text: "", restart: null, legal: false, style: null };
          if (n !== null) (use ?? list)?.levels.set(n, level);
        } else if (parent === "abstractNum" && list !== null) {
          if (name === "numStyleLink") list.sameAs = value();
          else if (name === "styleLink") this.named.set(value(), list);
        } else if (parent === "num" && use !== null && name === "abstractNumId") use.list = value();
        else if (parent === "lvlOverride" && use !== null && override !== null && name === "startOverride") use.starts.set(override, whole(value()) ?? 0);
        else if (parent === "lvl" && level !== null) {
          if (name === "start") level.start = whole(value()) ?? 0;
          else if (name === "numFmt") level.format = value();
          else if (name === "lvlText") level.text = value().slice(0, LABEL_MAX);
          else if (name === "lvlRestart") level.restart = whole(value());
          else if (name === "isLgl") level.legal = on(attrs);
          else if (name === "pStyle") level.style = value();
        }
      },
      close: (name) => {
        stack.pop();
        if (name === "abstractNum") list = null;
        else if (name === "num") use = null;
        else if (name === "lvl") level = null;
      },
      text() {},
    });
  }

  private find(numId: string): { list: List; use: Use } | null {
    const use = this.uses.get(numId);
    const list = use && this.lists.get(use.list);
    if (!use || !list) return null;
    return { use, list: (list.sameAs !== null && this.named.get(list.sameAs)) || list };
  }

  /** The level a paragraph style stands on in a list that says so; null: none. */
  levelOf(numId: string, style: string): number | null {
    const found = this.find(numId);
    for (const [n, level] of found?.list.levels ?? []) if (level.style === style) return n;
    return null;
  }

  /** What stands before the next paragraph of the list `numId` at the level `ilvl` (from 0); null: nothing does. */
  next(numId: string, ilvl: number): string | null {
    const found = this.find(numId);
    if (found === null) return null;
    const { list, use } = found;
    const at = (n: number) => use.levels.get(n) ?? list.levels.get(n);
    const first = (n: number) => use.starts.get(n) ?? at(n)?.start ?? 0;
    const level = at(ilvl);
    if (level === undefined) return null;
    const { counts } = list;
    if (use.starts.has(ilvl) && !use.begun.has(ilvl)) counts[ilvl] = undefined;
    use.begun.add(ilvl);
    const last = counts[ilvl];
    counts[ilvl] = last === undefined ? first(ilvl) : last + 1;
    for (let n = ilvl + 1; n < LEVELS; n++) if (ilvl < (at(n)?.restart ?? n)) counts[n] = undefined;
    if (level.format === "bullet") return BULLET;
    const label = level.text.replace(/%([1-9])/g, (_, n: string) => written(counts[Number(n) - 1] ?? first(Number(n) - 1), level.legal ? "decimal" : (at(Number(n) - 1)?.format ?? "decimal")));
    return label.trim() || null;
  }
}
