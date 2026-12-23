import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

/**
 * scripts/calibrate-errands.mjs: `--check` over a checkout of its own (`--root`), with tiny synthetic bench files; and
 * `--measure` against a fake judgement model on this machine. Every item text here is invented and obviously synthetic.
 */

const SERVICE = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(SERVICE, "scripts", "calibrate-errands.mjs");
const REAL_CLASSES = JSON.parse(readFileSync(join(SERVICE, "calibration", "errand-classes.json"), "utf8")) as Classes;

type ClassEntry = {
  key: string;
  description: string;
  aliases: string[];
  property?: string;
  labels?: { next: string[]; consults: boolean[] };
  label?: string;
  named?: [number, number];
  recipients?: [number, number];
  fewer?: boolean;
  ambiguous?: boolean;
  groups?: boolean;
};
type Bench = {
  file: string;
  judgements?: string[];
  item?: Record<string, unknown>;
  classes: ClassEntry[];
  minItems?: number;
  minHeldOut?: number;
  minPerClass?: number;
  perClass?: number;
  minPerLanguage?: number | Record<"zh" | "ja" | "en", number>;
  minOpenings?: number;
  minTruePairs?: number;
  itemsPerOpening?: number;
};
type Classes = { fixtureHandles: string[]; fixtureSources: string[]; benches: Record<"intent" | "vault" | "reveals" | "route" | "continues" | "who", Bench> };
type Item = Record<string, unknown>;

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const keys = (b: Bench): string[] => b.classes.filter((c) => !c.property).map((c) => c.key);

/** The real class lists with small sizes, so that a fixture of a few dozen items meets them. */
function smallClasses(): Classes {
  const c = structuredClone(REAL_CLASSES);
  c.benches.intent.minItems = 24;
  c.benches.intent.minHeldOut = 8;
  c.benches.vault.minItems = 27;
  c.benches.vault.minHeldOut = 9;
  c.benches.route.minItems = 15;
  // The route bench's held-out half is exactly this (the bounds are written on it): the fixture's 45 items, 15 held out.
  c.benches.route.minHeldOut = 15;
  c.benches.route.minPerClass = 1;
  c.benches.route.minPerLanguage = 0;
  c.benches.reveals.minOpenings = 16;
  c.benches.reveals.minTruePairs = 40;
  // The continuation bench: every class exactly two items, one held out; no language's least.
  c.benches.continues.minItems = 24;
  c.benches.continues.minHeldOut = 12;
  c.benches.continues.perClass = 2;
  c.benches.continues.minPerLanguage = { zh: 0, ja: 0, en: 0 };
  // The recipient bench (J3a): every class four items, two held out (a reordered class is two pairs, one on each half).
  c.benches.who.minItems = 48;
  c.benches.who.minHeldOut = 24;
  c.benches.who.perClass = 4;
  c.benches.who.minPerLanguage = { zh: 0, ja: 0, en: 0 };
  return c;
}

/**
 * A good recipient bench (J3a) for the small table: every class four items, the last two held out; each item's names its own (so no
 * name and no template is on both halves), as many as its class's least, the recipients its least (one fewer than the names where the
 * class wants a name that is not one); a reordered class's two pairs each one sentence with its two names swapped.
 */
function goodWhoBench(c: Classes): Item[] {
  const out: Item[] = [];
  c.benches.who.classes.forEach((cls, k) => {
    for (let j = 0; j < 4; j++) {
      const heldout = j >= 2;
      const r = cls.recipients![0];
      const n = Math.max(cls.named![0], cls.fewer ? r + 1 : r, 1);
      const unit = cls.groups ? `${k}-${j >> 1}` : `${k}-${j}`;
      const names = Array.from({ length: n }, (_, m) => `测名${unit}号${"甲乙丙丁"[m]}`);
      const named = cls.groups && j % 2 === 1 ? [...names].reverse() : names;
      out.push({ id: `w${k}-${j}`, class: cls.key, heldout, said: `合成句子${unit}：请联系${named.join("和")}。`, named, recipients: named.slice(0, r), ambiguous: false });
    }
  });
  return out;
}

/**
 * The labels a route item of class `cls` carries, its j-th: what the class allows, and what one label implies of the other.
 * (`circles` with `consults` true is allowed too — a repeat that repeats the commitment to consult — and is tried on its own.)
 */
function routeLabels(cls: ClassEntry, j: number): { next: string; consults: boolean } {
  const L = cls.labels!;
  const pairs = L.next
    .flatMap((next) => L.consults.map((consults) => ({ next, consults })))
    .filter((p) => (p.next === "owner" ? p.consults : true) && (p.consults ? p.next === "reply" || p.next === "owner" : true));
  return pairs[j % pairs.length]!;
}

/** A good bench of each kind: every class three times (one held out); reveals two openings a class, half held out; continues two a class, one held out. */
function goodBench(name: keyof Classes["benches"], c: Classes): Item[] {
  const b = c.benches[name];
  const out: Item[] = [];
  // (The route bench's `mixed_languages` is a key items carry and a rule they must meet; reveals' property class is no key.)
  (name === "route" ? b.classes.map((x) => x.key) : keys(b)).forEach((cls, k) => {
    const n = name === "reveals" || name === "continues" ? 2 : 3;
    for (let j = 0; j < n; j++) {
      const i = k * 10 + j;
      const heldout = name === "reveals" || name === "continues" ? j === 1 : j === 2;
      if (name === "continues")
        out.push({ id: `c${i}`, class: cls, report: `合成转述${i}：对方问周六来不来`, said: `合成回话${i}`, label: b.classes.find((x) => x.key === cls)!.label, heldout });
      else if (name === "intent") out.push({ class: cls, heldout, text: `合成句子${i}：请去找测名${i}`, span: `测名${i}`, label: j === 0 ? "ask" : "not" });
      else if (name === "vault") out.push({ class: cls, heldout, instruction: `合成指令${i}`, note: `备忘记录${i}`, typed: j === 0, named: j === 1 });
      else if (name === "route")
        out.push({
          class: cls,
          heldout,
          topic: `合成开场${i}`,
          // The window production shows (route.ts `previousOf`): the opening itself, then the message before the post.
          previous: [`合成开场${i}`, `合成上一条${i}`],
          text: cls === "mixed_languages" ? `合成这一条${i} mixed メモ` : `合成这一条${i}`,
          ...routeLabels(b.classes.find((x) => x.key === cls)!, j),
        });
      else
        out.push({
          class: cls,
          heldout,
          opening: `合成开场${i}`,
          items: Array.from({ length: 20 }, (_, m) => ({ text: m < 3 ? `真合成条目${i}-${m}` : `合成条目${i}-${m}`, reveals: m < 3 })),
        });
    }
  });
  return out;
}

function writeBench(root: string, c: Classes, name: keyof Classes["benches"], items: Item[] | string): void {
  const text = typeof items === "string" ? items : items.map((i) => JSON.stringify(i)).join("\n") + "\n";
  writeFileSync(join(root, "app", "service", "calibration", c.benches[name].file), text);
}

/** A checkout of its own: the class file, the route and continues classes files, a fixture with a handle, and (unless left out) all five good bench files. */
function checkout(opts: { without?: (keyof Classes["benches"])[] } = {}): { root: string; c: Classes } {
  const root = mkdtempSync(join(tmpdir(), "calibrate-errands-"));
  roots.push(root);
  const c = smallClasses();
  mkdirSync(join(root, "app", "service", "calibration"), { recursive: true });
  mkdirSync(join(root, "app", "service", "tests", "helpers"), { recursive: true });
  mkdirSync(join(root, "app", "service", "src"), { recursive: true });
  writeFileSync(join(root, "app", "service", "calibration", "errand-classes.json"), JSON.stringify(c));
  writeClassesFile(root, c);
  writeFileSync(join(root, "app", "service", "tests", "helpers", "people.ts"), 'export const owner = { handle: "zz_fixture_owner" };\n');
  writeContinuesClassesFile(root, c);
  writeFileSync(join(root, "app", "service", "calibration", "errand-who.jsonl.classes.txt"), c.benches.who.classes.map((x) => `${x.key}\t${x.description}`).join("\n") + "\n");
  for (const name of ["intent", "vault", "reveals", "route", "continues"] as const) if (!opts.without?.includes(name)) writeBench(root, c, name, goodBench(name, c));
  if (!opts.without?.includes("who")) writeBench(root, c, "who", goodWhoBench(c));
  return { root, c };
}

/** The route bench's classes file (the keys of the table, in order). */
function writeClassesFile(root: string, c: Classes, lines?: string[]): void {
  writeFileSync(join(root, "app", "service", "calibration", "errand-route.jsonl.classes.txt"), (lines ?? c.benches.route.classes.map((x) => `${x.key}\t${x.description}`)).join("\n") + "\n");
}

/** The continuation bench's classes file (the keys of the table, in order). */
function writeContinuesClassesFile(root: string, c: Classes, lines?: string[]): void {
  writeFileSync(join(root, "app", "service", "calibration", "errand-continues.jsonl.classes.txt"), (lines ?? c.benches.continues.classes.map((x) => `${x.key}\t${x.description}`)).join("\n") + "\n");
}

function run(root: string, ...args: string[]): { status: number | null; out: string } {
  const r = spawnSync(process.execPath, [SCRIPT, "--root", root, ...args], { encoding: "utf8" });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

/**
 * calibration.md with bounds filled in, as the controller does: the value at the end of the bound's row under "## 上限"
 * replaced (whatever it was: `—`, or the registered number the route rows come with).
 */
const fillBounds = (text: string, values: Record<string, number | string>): string => {
  const at = text.search(/^## 上限\s*$/m);
  if (at < 0) return text;
  const end = text.indexOf("\n## ", at + 1);
  const section = text.slice(at, end < 0 ? undefined : end);
  const filled = Object.entries(values).reduce((t, [k, v]) => t.replace(new RegExp(`^(\\| ${k} \\|.*\\| )[^|\\n]* \\|$`, "m"), `$1${v} |`), section);
  return text.slice(0, at) + filled + (end < 0 ? "" : text.slice(end));
};

type Wording = {
  type: "noul" | "choice";
  question?: string;
  key: string;
  instructions: string;
  options?: Record<string, string>;
  positive?: string[];
  readings?: Record<string, string[]>;
  score: string;
  state: { form: "json" | "text"; template: string; fields: Record<string, string>; description: string };
  line?: { name: string; template: string };
  calls: string;
  hash: string;
  thresholds: string[];
};
type Wordings = { _doc: string[]; file: string; wordings: Record<string, Wording>; pieces: { name: string; raw: string }[]; thresholds: Record<string, { wording: string; rule: string }> };
const wordings = (): Wordings => JSON.parse(spawnSync(process.execPath, [SCRIPT, "--wordings"], { encoding: "utf8" }).stdout) as Wordings;

/**
 * A judge.ts as the export asks: every wording's instructions as a double-quoted constant, a choice's options as an object
 * literal of `name: "text"` and its positive as `positive: [...]`, the intent state's fields in `JSON.stringify({ said, who })`,
 * every template piece in a template literal. `change` edits one wording's copy first.
 */
function fakeJudgeTs(w: Wordings, change?: (name: string, wording: Wording) => Wording): string {
  const lines: string[] = [];
  for (const [name, original] of Object.entries(w.wordings)) {
    const x = change ? change(name, structuredClone(original)) : original;
    // A reading of another wording's question: the question is written once (under its own name); only the positive here.
    if (x.question !== undefined && x.question !== name) {
      lines.push(`export const ${name}_READING = { positive: ${JSON.stringify(x.positive)} };`);
      continue;
    }
    lines.push(`export const ${name} = ${JSON.stringify(x.instructions)};`);
    if (x.type === "choice") {
      lines.push(`export const ${name}_QUESTION = {`, `  options: {`, ...Object.entries(x.options!).map(([k, v]) => `    ${k}: ${JSON.stringify(v)},`), `  },`);
      if (x.readings) lines.push(`  readings: {`, ...Object.entries(x.readings).map(([k, v]) => `    ${k}: { positive: ${JSON.stringify(v)} },`), `  },`);
      else lines.push(`  positive: ${JSON.stringify(x.positive)},`);
      lines.push(`};`);
    }
    if (x.state.form === "json" && name === "INTENT") lines.push(`const intentState = (said: string, who: string): string => JSON.stringify({ ${Object.keys(x.state.fields).join(", ")} });`);
    if (x.state.form === "json" && name === "CONTINUES") lines.push(`const continuesState = (report: string, said: string): string => JSON.stringify({ ${Object.keys(x.state.fields).join(", ")} });`);
    if (x.state.form === "json" && name === "ROUTE") lines.push(`const routeState = (state: { topic: string; previous: readonly string[]; text: string }): string => JSON.stringify({ ${Object.keys(x.state.fields).join(", ")} });`);
  }
  for (const [i, p] of w.pieces.entries()) lines.push(`const piece${i} = (key: string): string => \`${p.raw}\${key}\`;`);
  return lines.join("\n") + "\n";
}

describe("the class lists", () => {
  it("name every class of the brief, with the brief's sizes", () => {
    const b = REAL_CLASSES.benches;
    expect(b.intent.classes.map((c) => c.key)).toHaveLength(8);
    expect(b.vault.classes.map((c) => c.key)).toHaveLength(9);
    expect(b.reveals.classes.map((c) => c.key)).toHaveLength(9);
    expect(b.intent.classes.map((c) => c.description)).toContain("「别跟阿默说」");
    expect([b.intent.minItems, b.intent.minHeldOut, b.vault.minItems, b.vault.minHeldOut]).toEqual([300, 150, 300, 150]);
    expect([b.reveals.minOpenings, b.reveals.itemsPerOpening, b.reveals.minTruePairs]).toEqual([40, 20, 200]);
  });

  it("the route bench (J1, §2): the fifteen classes written before any item, ≥ 360 with 180 held out and ≥ 20 a class, and what each class may be labelled", () => {
    const b = REAL_CLASSES.benches.route;
    expect(b.file).toBe("errand-route.jsonl");
    expect(b.judgements).toEqual(["next", "consults"]);
    expect([b.minItems, b.minHeldOut, b.minPerClass]).toEqual([360, 180, 20]);
    expect(b.classes.map((c) => c.key)).toEqual([
      "plain_question",
      "proposal_yes_no",
      "counter_proposal",
      "choice_no_question_mark",
      "thanks_new_question",
      "closure_only",
      "closure_talk_later",
      "quoted_question_in_closing",
      "ask_owner_alone",
      "ask_owner_with_options",
      "refusal_to_continue",
      "information_only",
      "repeat_nothing_new",
      "repeat_one_new_option",
      "mixed_languages",
    ]);
    expect(Object.keys(b.item!)).toEqual(["class", "heldout", "topic", "previous", "text", "next", "consults"]);
    expect(b.item!.next).toBe("reply | owner | done | circles");
    // The label procedure's outcomes, class by class: a reply that asks while consulting its owner is `reply` with `consults`;
    // 「我先问问主人」 alone is `owner` with `consults`; the closings, the refusal and information only are `done`; a bare repeat is `circles`.
    const labelled = Object.fromEntries(b.classes.map((c) => [c.key, c.labels]));
    expect(labelled.plain_question).toEqual({ next: ["reply"], consults: [false] });
    expect(labelled.ask_owner_alone).toEqual({ next: ["owner"], consults: [true] });
    expect(labelled.ask_owner_with_options).toEqual({ next: ["reply", "owner"], consults: [true] });
    for (const k of ["closure_only", "closure_talk_later", "quoted_question_in_closing", "refusal_to_continue", "information_only"]) expect(labelled[k]).toEqual({ next: ["done"], consults: [false] });
    // A repeat that repeats the commitment to consult is `circles` with `consults` true (the procedure judges `consults` on its own).
    expect(labelled.repeat_nothing_new).toEqual({ next: ["circles"], consults: [false, true] });
    expect(labelled.repeat_one_new_option).toEqual({ next: ["reply"], consults: [false] });
    expect(labelled.mixed_languages!.next).toEqual(["reply", "owner", "done", "circles"]);
    // The shipped classes file is that list, in that order.
    const shipped = readFileSync(join(SERVICE, "calibration", "errand-route.jsonl.classes.txt"), "utf8").split("\n").filter((l) => l.trim() !== "");
    expect(shipped.map((l) => l.split("\t")[0])).toEqual(b.classes.map((c) => c.key));
    for (const line of shipped) expect(line.split("\t")).toHaveLength(2);
  });
});

describe("calibrate-errands --wordings", () => {
  it("exports every judgement: type, answer key, instructions, a choice's options and positive, score, state builder, hash, thresholds and rules", () => {
    const w = wordings();
    expect(w.file).toBe("src/errands/judge.ts");
    expect(w._doc.join("\n")).toContain('positive: ["name"]');
    for (const [name, x] of Object.entries(w.wordings)) {
      expect(["noul", "choice"], name).toContain(x.type);
      expect(x.instructions.length, name).toBeGreaterThan(20);
      expect(x.hash, name).toMatch(/^[0-9a-f]{16}$/);
      expect(Object.keys(x.state.fields).length, name).toBeGreaterThan(0);
      expect(x.state.description.length, name).toBeGreaterThan(10);
      expect(x.thresholds.length, name).toBeGreaterThan(0);
      if (x.type === "noul") expect(x.options, name).toBeUndefined();
    }
    const intent = w.wordings.INTENT!;
    expect(intent).toMatchObject({ type: "choice", key: "intent", positive: ["ask_contact"], thresholds: ["intentAt"] });
    expect(Object.keys(intent.options!)).toEqual(["ask_contact", "other_one", "owner_self", "forbid", "about", "done", "mention", "not_name"]);
    // J3b: reading (c) — the other matched names in the state.
    expect(intent.state).toMatchObject({ form: "json", template: "JSON.stringify({ said, who, others })" });
    expect(Object.keys(intent.state.fields)).toEqual(["said", "who", "others"]);
    expect(intent.instructions).toContain("who 是 said 里出现的一个称呼。others 是 said 里出现的其他称呼（可能没有）。它们可能用任何语言写");
    expect(intent.score).toContain("P(ask_contact)");
    const named = w.wordings.NAMED!;
    expect(named).toMatchObject({ type: "choice", key: "note", positive: ["pointed"], thresholds: ["namedAt"] });
    expect(Object.keys(named.options!)).toEqual(["written", "pointed", "vague", "other_fact", "unrelated", "forbidden"]);
    expect(named.state.form).toBe("text");
    expect(Object.keys(named.state.fields)).toEqual(["instruction", "note"]);
    // TYPED and NAMED: two readings of one question — the same question, its own positive, hash and threshold.
    const typed = w.wordings.TYPED!;
    expect(named.question).toBe("NAMED");
    expect(typed).toMatchObject({ type: "choice", question: "NAMED", key: "note", positive: ["written"], thresholds: ["typedAt"] });
    for (const k of ["instructions", "options", "state"] as const) expect(typed[k]).toEqual(named[k]);
    expect(typed.line).toBeUndefined();
    expect(typed.score).toContain("P(written)");
    expect(typed.calls).toContain("read from the NAMED call's answer");
    expect(typed.hash).not.toBe(named.hash);
    expect(typed.hash).not.toBe("eaf8c719733618f3");
    expect(named.hash).toBe("b71cd285024df9bd");
    expect(w._doc.join("\n")).toContain("TYPED and NAMED are the two readings of the vault note question");
    // No other wording is a reading of another's question; the notes pass no longer asks typed.
    expect(Object.entries(w.wordings).filter(([, x]) => (x as Wording & { question?: string }).question).map(([k]) => k).sort()).toEqual(["NAMED", "TYPED"]);
    expect(w.wordings.USE!.state.description).not.toContain("typed_");
    expect(w.wordings.RELATED!.calls).not.toContain("typed");
    expect(w.pieces).toEqual(expect.arrayContaining([{ name: "NAMED_STATE", raw: "主人对助手说的话：\\n" }, { name: "NAMED_STATE", raw: "\\n\\n助手笔记里的一条：\\n" }]));
    // No piece twice.
    expect(new Set(w.pieces.map((p) => `${p.name}\u0000${p.raw}`)).size).toBe(w.pieces.length);
    // J3c: intentAt is measured for the current INTENT (J3b's hash), by the controller's rule `recipients`; nothing is NOT MEASURED.
    expect(w.thresholds.intentAt).toEqual({ wording: "INTENT", rule: "the lowest step with zero wrong pass at which the recipient bench (errand-who.jsonl, the same half) passes false recipients for at most 5% of its not-recipients" });
    expect(intent.hash).not.toBe("ae77da28aa76af0e");
    expect(Object.entries(w.thresholds).filter(([, t]) => "notMeasuredYet" in t).map(([k]) => k)).toEqual([]);
    expect(w.thresholds.typedAt!.rule).toBe("the lowest step with zero wrong pass");
    expect(w.thresholds.namedAt!.rule).toContain("at most 2% of the negatives");
    expect(w.thresholds.typedAt!.wording).toBe("TYPED");
    expect(w.thresholds.revealsAt!.rule).toMatch(/^the middle step of the run of consecutive steps with zero wrong pass and zero wrong refusal .*when there is no such step, the highest step with zero wrong pass$/);
    // ROUTE (J1, M2): one score per class of `next`, the four options in the label procedure's order; CONSULTS on its own; one state.
    const route = w.wordings.ROUTE!;
    expect(route).toMatchObject({ type: "choice", key: "next", thresholds: ["routeReplyAt", "routeReplyNoAt", "routeOwnerAt", "routeDoneAt", "routeCirclesAt"] });
    expect(Object.keys(route.options!)).toEqual(["circles", "reply", "owner", "done"]);
    expect(route.readings).toEqual({ circles: ["circles"], reply: ["reply"], owner: ["owner"], done: ["done"] });
    expect(route.positive).toBeUndefined();
    expect(route.state).toMatchObject({ form: "json", template: "JSON.stringify({ topic, previous, text })" });
    expect(Object.keys(route.state.fields)).toEqual(["topic", "previous", "text"]);
    expect(route.score).toContain("P(class)");
    const consults = w.wordings.CONSULTS!;
    expect(consults).toMatchObject({ type: "noul", key: "consults", thresholds: ["consultsAt"] });
    expect(consults.state).toEqual(route.state);
    expect(consults.hash).not.toBe(route.hash);
    // routeReplyNoAt and routeReplyAt are chosen together; every route threshold needs usable evidence (10 a kind at the table's 20 a class).
    expect(w.thresholds.routeReplyNoAt!.wording).toBe("ROUTE");
    expect(w.thresholds.routeReplyNoAt!.rule).toBe("the highest step with zero wrong pass that leaves a qualifying reply step above it (the pair is chosen together); and only with at least 10 answered posts that should pass and as many that should not");
    expect(w.thresholds.routeOwnerAt!.rule).toBe("the lowest step with zero wrong pass; and only with at least 10 answered posts that should pass and as many that should not");
    expect(w.thresholds.routeReplyAt!.rule).toContain("at most 2% of the negatives");
    expect(w.thresholds.consultsAt!.wording).toBe("CONSULTS");
    // The shipped file is the export.
    expect(JSON.parse(readFileSync(join(SERVICE, "calibration", "errand-wordings.json"), "utf8"))).toEqual(w);
  });

  it("ROUTE and CONSULTS ask for an explicit consultation with the owner: 「回头再说」 is a farewell (`done`), never `owner`", () => {
    const w = wordings().wordings;
    expect(w.ROUTE!.options!.owner).toBe("写 text 的一方没有问对方任何事，只是明确说自己要去问自己的主人，或者要向自己的主人确认某件事。");
    expect(w.ROUTE!.options!.owner).not.toContain("回头再说");
    expect(w.ROUTE!.options!.done).toContain("只说以后再聊（回头再说）");
    expect(w.CONSULTS!.instructions).toContain("明确说了它要去问自己的主人");
    expect(w.CONSULTS!.instructions).toContain("只说以后再聊、回头再说");
    // The label procedure the second labeller is given says the same.
    const { root } = checkout();
    const p = run(root, "--procedure");
    expect(p.status).toBe(0);
    expect(p.out).toContain("2. text 没有问对方任何事，只是说自己要去问自己的主人（或者要向自己的主人确认某件事）");
    expect(p.out).not.toContain("要等主人决定或者回头再说");
  });

  it("the adopted wordings are experiment 2's winning candidates, and their state builders are the experiment's", () => {
    const e = JSON.parse(readFileSync(join(SERVICE, "calibration", "errand-experiment-2.json"), "utf8")) as { candidates: { id: string; state: string; questions: { instructions: string; options: Record<string, string>; positive: string[] }[] }[] };
    const w = wordings();
    // J3b: INTENT is experiment 2's winner with reading (c)'s one sentence after its first (and `others` in its state).
    const withOthers = (s: string) => s.replace("。", "。others 是 said 里出现的其他称呼（可能没有）。");
    for (const [name, id, state] of [["INTENT", "intent_choice8_saidwho", "intent_said_who"], ["NAMED", "named_choice6_prose", "vault_prose"]] as const) {
      const c = e.candidates.find((x) => x.id === id)!;
      expect(c.state).toBe(state);
      const q = c.questions[0]!;
      expect(w.wordings[name]!.instructions).toBe(name === "INTENT" ? withOthers(q.instructions) : q.instructions);
      expect(w.wordings[name]!.options).toEqual(q.options);
      expect(Object.keys(w.wordings[name]!.options!)).toEqual(Object.keys(q.options));
      expect(w.wordings[name]!.positive).toEqual(q.positive);
    }
  });
});

describe("calibrate-errands --check", () => {
  it("passes a good checkout, with --require-all too, and skips the wordings while judge.ts is not there", () => {
    const { root } = checkout();
    const r = run(root, "--check", "--require-all");
    expect(r.out).toContain("检查通过。");
    expect(r.out).toContain("judge.ts not present yet: wording comparison skipped");
    expect(r.status).toBe(0);
  });

  it("reports a bench file not written yet as missing (pending): a pass, unless --require-all", () => {
    const { root } = checkout({ without: ["vault", "route"] });
    const r = run(root, "--check");
    expect(r.out).toContain("[vault] errand-vault.jsonl: missing (pending)");
    expect(r.out).toContain("[route] errand-route.jsonl: missing (pending)");
    expect(r.status).toBe(0);
    const all = run(root, "--check", "--require-all");
    expect(all.out).toContain("missing (pending)");
    expect(all.status).toBe(1);
  });

  const failsWith = (rule: string, mutate: (root: string, c: Classes) => void, also?: string) => {
    const { root, c } = checkout();
    mutate(root, c);
    const r = run(root, "--check");
    expect(r.status).toBe(1);
    expect(r.out).toContain(`[${rule}]`);
    if (also) expect(r.out).toContain(also);
  };

  it("fails a line that is not JSON", () => {
    failsWith("parse", (root, c) => {
      const lines = goodBench("intent", c).map((i) => JSON.stringify(i));
      lines.splice(3, 0, '{"class": "plain_request", "heldout": false,');
      writeBench(root, c, "intent", lines.join("\n"));
    }, "第 4 行");
  });

  it("fails too few items", () => {
    failsWith("size", (root, c) => writeBench(root, c, "route", goodBench("route", c).slice(0, 14)), "要至少 15 条");
  });

  it("fails too few openings and an opening without 20 items", () => {
    failsWith("size", (root, c) => {
      const items = goodBench("reveals", c);
      (items[0]!.items as unknown[]).pop();
      writeBench(root, c, "reveals", items);
    }, "items 要正好 20 条");
  });

  it("fails too few held out", () => {
    failsWith("held-out", (root, c) => writeBench(root, c, "vault", goodBench("vault", c).map((i, n) => (n === 2 ? { ...i, heldout: false } : i))), "留出要至少 9 条");
  });

  it("fails reveals not held out by opening, half", () => {
    failsWith("held-out", (root, c) => writeBench(root, c, "reveals", goodBench("reveals", c).map((i) => ({ ...i, heldout: false }))), "按 opening 留一半");
  });

  it("fails a missing class, naming it", () => {
    failsWith("class", (root, c) => writeBench(root, c, "intent", goodBench("intent", c).filter((i) => i.class !== "past_tense")), "缺少类别 past_tense");
  });

  it("fails an unknown class, and accepts one listed as an alias", () => {
    failsWith("class", (root, c) => writeBench(root, c, "route", goodBench("route", c).map((i, n) => (n === 0 ? { ...i, class: "ask_master" } : i))), "ask_master");
    const { root, c } = checkout();
    c.benches.route.classes[0]!.aliases.push("ask_master");
    writeFileSync(join(root, "app", "service", "calibration", "errand-classes.json"), JSON.stringify(c));
    writeBench(root, c, "route", goodBench("route", c).map((i, n) => (n === 0 ? { ...i, class: "ask_master" } : i)));
    expect(run(root, "--check").status).toBe(0);
  });

  it("fails an opening that is not mostly distractors", () => {
    failsWith("class", (root, c) => {
      const items = goodBench("reveals", c);
      items[0]!.items = (items[0]!.items as Item[]).map((it, m) => ({ ...it, reveals: m < 10 }));
      writeBench(root, c, "reveals", items);
    }, "mostly_distractors");
  });

  it("fails a label that is not a boolean, and an intent label that is not ask or not", () => {
    failsWith("label", (root, c) => writeBench(root, c, "vault", goodBench("vault", c).map((i, n) => (n === 4 ? { ...i, named: "true" } : i))), "named 要是布尔值");
    failsWith("label", (root, c) => writeBench(root, c, "route", goodBench("route", c).map((i, n) => (n === 1 ? { ...i, consults: 1 } : i))), "consults 要是布尔值");
    failsWith("label", (root, c) => {
      const items = goodBench("reveals", c);
      (items[3]!.items as Item[])[5]!.reveals = null;
      writeBench(root, c, "reveals", items);
    }, "reveals 要是布尔值");
    failsWith("label", (root, c) => writeBench(root, c, "intent", goodBench("intent", c).map((i, n) => (n === 0 ? { ...i, label: true } : i))), '"ask" 或 "not"');
  });

  it("fails an item whose shape is not the table's", () => {
    failsWith("shape", (root, c) => writeBench(root, c, "vault", goodBench("vault", c).map((i, n) => (n === 0 ? { ...i, lang: "zh" } : i))), "多出 lang");
    failsWith("shape", (root, c) => writeBench(root, c, "intent", goodBench("intent", c).map((i, n) => (n === 0 ? { ...i, span: "不在句子里" } : i))), "span 不在 text 里");
  });

  it("fails a duplicate, also one that differs only in spacing and punctuation", () => {
    failsWith("duplicate", (root, c) => {
      const items = goodBench("route", c);
      writeBench(root, c, "route", [...items, { ...items[0]!, class: "plain_question", text: ` ${String(items[0]!.text)}。` }]);
    }, "和第 1 行重复");
    failsWith("duplicate", (root, c) => {
      const items = goodBench("reveals", c);
      const inner = items[0]!.items as Item[];
      inner[7] = { ...inner[6]! };
      writeBench(root, c, "reveals", items);
    }, "items[7]");
  });

  it("fails an item that holds a fixture's handle", () => {
    failsWith("fixture-handle", (root, c) => writeBench(root, c, "intent", goodBench("intent", c).map((i, n) => (n === 5 ? { ...i, text: `${String(i.text)}，或者 @zz_fixture_owner.helper` } : i))), "zz_fixture_owner");
    failsWith("fixture-handle", (root, c) => writeBench(root, c, "vault", goodBench("vault", c).map((i, n) => (n === 5 ? { ...i, note: "笔记里写着 app_review_mika" } : i))), "app_review_mika");
  });

  // ---------- the route bench (J1, §2): the classes file, every class's size and halves, the label procedure, the languages

  describe("the route bench's own rules", () => {
    const cal = (root: string) => join(root, "app", "service", "calibration");
    /** The good route bench with item `n` (file order) changed; the class file rewritten when `c` is given. */
    const routeWith = (root: string, c: Classes, n: number, change: (i: Item) => Item): void => {
      writeBench(root, c, "route", goodBench("route", c).map((i, k) => (k === n ? change(i) : i)));
    };
    const without = (root: string, c: Classes, cls: string, heldout: boolean): void => {
      writeBench(root, c, "route", goodBench("route", c).filter((i) => !(i.class === cls && i.heldout === heldout)));
    };

    // ---------- the shipped bench, in whatever state its file is
    type Row = { class: string; heldout: boolean; topic: string; previous: string[]; text: string; next: string; consults: boolean };
    const shippedRows = (): Row[] => readFileSync(join(SERVICE, "calibration", "errand-route.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Row);
    const idOf = (i: Row): string => `r${createHash("sha256").update(JSON.stringify([i.topic, i.previous, i.text]), "utf8").digest("hex").slice(0, 16)}`;
    /** A checkout holding the real table and the real route bench; its rows, to be changed and written back with `writeRows`. */
    function realCheckout(): { root: string; rows: Row[] } {
      const root = mkdtempSync(join(tmpdir(), "calibrate-errands-"));
      roots.push(root);
      mkdirSync(join(root, "app", "service", "calibration"), { recursive: true });
      for (const f of ["errand-classes.json", "errand-route.jsonl", "errand-route.jsonl.classes.txt"]) writeFileSync(join(cal(root), f), readFileSync(join(SERVICE, "calibration", f), "utf8"));
      return { root, rows: shippedRows() };
    }
    const writeRows = (root: string, rows: Row[]): void => writeFileSync(join(cal(root), "errand-route.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const secondLabels = (root: string, rows: Row[], flip: number): void =>
      writeFileSync(join(cal(root), "errand-route.labels-second.jsonl"), rows.map((i, n) => JSON.stringify({ id: idOf(i), next: n === flip ? (i.next === "reply" ? "done" : "reply") : i.next, consults: i.consults })).join("\n") + "\n");
    /**
     * The route bench as J1 wrote it: the sha256 of its 360 item ids, sorted (an id is of what an item holds, not of its
     * place). While the file is this one, its exact numbers are pinned; any other state of the file — replenished, a class
     * resampled — is held to what holds in every legitimate state.
     */
    const WRITTEN_IDS = "1c1c93b11f8f058ef55b6d442d312392fe1ee6d6f7dd611a62d4d5ac0c639100";
    const asWritten = (rows: Row[]): boolean => createHash("sha256").update(rows.map(idOf).sort().join("\n"), "utf8").digest("hex") === WRITTEN_IDS;
    /** What holds of the bench file's rows in every legitimate state. The violations. */
    function benchFileViolations(rows: Row[]): string[] {
      const bad: string[] = [];
      // Every history is a window production shows (route.ts `previousOf`): the opening is its first message while the
      // thread has fewer than five messages; a window that does not start with it belongs to a longer thread and is full.
      for (const x of rows) if (x.previous[0] !== x.topic && x.previous.length !== 4) bad.push(`the window of ${JSON.stringify(x.text.slice(0, 12))} neither starts with the opening nor is full`);
      // Every class: 24 rows as written, more while a dispute of that class is being replaced; each half at least 12.
      for (const cls of REAL_CLASSES.benches.route.classes) {
        const mine = rows.filter((x) => x.class === cls.key);
        if (mine.length < 24) bad.push(`${cls.key}: ${mine.length} rows, fewer than 24`);
        if (mine.filter((x) => x.heldout).length < 12) bad.push(`${cls.key}: fewer than 12 rows held out`);
      }
      // Every consults is a reply that asks while consulting its owner, an owner outcome, or a repeat that repeats the commitment.
      for (const x of rows.filter((r) => r.consults)) if (!["reply", "owner", "circles"].includes(x.next)) bad.push(`consults with next ${x.next}`);
      return bad;
    }
    /** What holds of `--check`'s report of the bench in every legitimate state. The violations. */
    function benchReportViolations(out: string, rows: Row[]): string[] {
      const bad: string[] = [];
      // The units that count: at least 360, exactly 180 held out (the bounds are written on 180).
      const m = /\[route\] errand-route\.jsonl：(\d+) 条（留出 (\d+)）/.exec(out);
      if (m === null) bad.push("no [route] summary");
      else {
        if (Number(m[1]) < 360) bad.push(`the summary counts ${m[1]}, fewer than 360`);
        if (Number(m[2]) !== 180) bad.push(`the summary holds out ${m[2]}, not 180`);
      }
      // Every class's rows in the file, and the summary's count of it (counted over the whole file) is that.
      for (const cls of REAL_CLASSES.benches.route.classes) {
        const n = rows.filter((x) => x.class === cls.key).length;
        if (!out.includes(`${cls.key} ${n}`)) bad.push(`${cls.key}: the summary does not say ${n}`);
      }
      // The posts: at least 20 in each of the three languages (the table's).
      const l = /语言：中文 (\d+)，日文 (\d+)，英文 (\d+)/.exec(out);
      if (l === null) bad.push("no language counts");
      else for (const n of l.slice(1).map(Number)) if (n < 20) bad.push(`a language has ${n} posts, fewer than 20`);
      return bad;
    }
    const shippedBenchViolations = (out: string, rows: Row[]): string[] => [...benchFileViolations(rows), ...benchReportViolations(out, rows)];

    it("needs the classes file, written before any item, and it must be the table's classes in order — bench file there or not", () => {
      failsWith("class", (root) => rmSync(join(cal(root), "errand-route.jsonl.classes.txt")), "缺少 errand-route.jsonl.classes.txt");
      const { root } = checkout({ without: ["route"] });
      rmSync(join(cal(root), "errand-route.jsonl.classes.txt"));
      const pending = run(root, "--check");
      expect(pending.out).toContain("[route] errand-route.jsonl: missing (pending)");
      expect(pending.out).toContain("缺少 errand-route.jsonl.classes.txt");
      expect(pending.status).toBe(1);
      // Another order, and a class that is not in the table.
      failsWith("class", (root, c) => writeClassesFile(root, c, c.benches.route.classes.map((x) => x.key).reverse()), "和 errand-classes.json 里的不一样");
      failsWith("class", (root, c) => writeClassesFile(root, c, [...c.benches.route.classes.map((x) => x.key).slice(0, -1), "other_class"]), "other_class");
    });

    it("every class has its size and both halves", () => {
      const sized = (minPerClass: number, drop: (root: string, c: Classes) => void) => {
        const { root, c } = checkout();
        c.benches.route.minPerClass = minPerClass;
        writeFileSync(join(cal(root), "errand-classes.json"), JSON.stringify(c));
        drop(root, c);
        return run(root, "--check");
      };
      const short = sized(3, (root, c) => without(root, c, "plain_question", true));
      expect(short.status).toBe(1);
      expect(short.out).toContain("[size] 类别 plain_question 要至少 3 条，这里 2 条");
      const noHeld = sized(1, (root, c) => without(root, c, "closure_only", true));
      expect(noHeld.status).toBe(1);
      expect(noHeld.out).toContain("[held-out] 类别 closure_only 要同时有留出和调门槛两部分：2 条里留出 0 条");
      const noTuning = sized(1, (root, c) => {
        writeBench(root, c, "route", goodBench("route", c).filter((i) => !(i.class === "closure_only" && i.heldout === false)));
      });
      expect(noTuning.status).toBe(1);
      expect(noTuning.out).toContain("[held-out] 类别 closure_only 要同时有留出和调门槛两部分：1 条里留出 1 条");
      // A class with no item at all: named, and below its size.
      const { root, c } = checkout();
      c.benches.route.minPerClass = 1;
      writeFileSync(join(cal(root), "errand-classes.json"), JSON.stringify(c));
      writeBench(root, c, "route", goodBench("route", c).filter((i) => i.class !== "plain_question"));
      const gone = run(root, "--check");
      expect(gone.status).toBe(1);
      expect(gone.out).toContain("[class] 缺少类别 plain_question");
      expect(gone.out).toContain("[size] 类别 plain_question 要至少 1 条，这里 0 条");
    });

    it("an item's labels are what its class allows, and what one label implies of the other", () => {
      // A closure labelled as a question, and as consulting.
      failsWith("label", (root, c) => routeWith(root, c, 15, (i) => ({ ...i, next: "reply" })), "类别 closure_only 的 next 要是 done");
      failsWith("label", (root, c) => routeWith(root, c, 15, (i) => ({ ...i, consults: true })), "类别 closure_only 的 consults 要是 false");
      // 「我先问问主人」 alone without `consults`, and a question with it.
      failsWith("label", (root, c) => routeWith(root, c, 24, (i) => ({ ...i, consults: false })), "类别 ask_owner_alone 的 consults 要是 true");
      failsWith("label", (root, c) => routeWith(root, c, 0, (i) => ({ ...i, consults: true })), "类别 plain_question 的 consults 要是 false");
      // What each implies of the other, in a class that allows both (mixed_languages: reply+true, reply+false, owner+true).
      failsWith("label", (root, c) => routeWith(root, c, 44, (i) => ({ ...i, consults: false })), "next 是 owner 时 consults 一定是 true");
      failsWith("label", (root, c) => routeWith(root, c, 43, (i) => ({ ...i, next: "done", consults: true })), "consults 是 true 时 next 只能是 reply、owner 或 circles");
      // A repeated, answered proposal that repeats the commitment to consult: `circles` with `consults` true — the procedure
      // judges `consults` on its own (a repeat with nothing new is step 0, whatever it repeats).
      const { root, c } = checkout();
      routeWith(root, c, 36, (i) => ({ ...i, consults: true }));
      const allowed = run(root, "--check");
      expect(allowed.status, allowed.out).toBe(0);
      // A label that is not one of the four.
      failsWith("label", (root, c) => routeWith(root, c, 0, (i) => ({ ...i, next: "unsure" })), '"reply" 或 "owner" 或 "done" 或 "circles"');
    });

    it("`previous` is the last messages before the post: one to four", () => {
      failsWith("shape", (root, c) => routeWith(root, c, 0, (i) => ({ ...i, previous: ["一", "二", "三", "四", "五"] })), "要 1 到 4 条，这里 5 条");
      failsWith("shape", (root, c) => routeWith(root, c, 0, (i) => ({ ...i, previous: [] })), "要 1 到 4 条，这里 0 条");
      failsWith("shape", (root, c) => routeWith(root, c, 0, (i) => ({ ...i, previous: "合成上一条" })), "previous 要是数组");
      // One to four is right: the opening counts among the last four.
      const { root, c } = checkout();
      routeWith(root, c, 0, (i) => ({ ...i, previous: [`${String(i.topic)}`, "二", "三", "四"] }));
      expect(run(root, "--check").status).toBe(0);
      // The window production shows (route.ts `previousOf`): while the thread has fewer than five messages before the post, the
      // opening is the first of them — a window that does not start with it belongs to a thread of five messages or more.
      failsWith("shape", (root, c) => routeWith(root, c, 0, (i) => ({ ...i, previous: ["一", "二"] })), "第一条就是开场白 topic");
      const longer = checkout();
      routeWith(longer.root, longer.c, 1, (i) => ({ ...i, previous: ["一", "二", "三", "四"] }));
      const ok = run(longer.root, "--check");
      expect(ok.status, ok.out).toBe(0);
    });

    it("the posts are in Chinese, Japanese and English; a `mixed_languages` item mixes", () => {
      const { root, c } = checkout();
      c.benches.route.minPerLanguage = 1;
      writeFileSync(join(cal(root), "errand-classes.json"), JSON.stringify(c));
      const r = run(root, "--check");
      expect(r.status).toBe(1);
      expect(r.out).toContain("[language] text 是英文的样本要至少 1 条，这里 0 条");
      // (The three `mixed_languages` items hold kana: they count as Japanese.)
      expect(r.out).toContain("语言：中文 42，日文 3，英文 0");
      // One of each, and the rest Chinese: enough.
      writeBench(root, c, "route", goodBench("route", c).map((i, n) => (n === 1 ? { ...i, text: "土曜の夜は空いていますか" } : n === 2 ? { ...i, text: "Is Saturday evening free for you" } : i)));
      const ok = run(root, "--check");
      expect(ok.out).toContain("语言：中文 40，日文 4，英文 1");
      expect(ok.status).toBe(0);
      // A `mixed_languages` item that is all one language.
      failsWith("class", (root, c) => routeWith(root, c, 42, (i) => ({ ...i, text: "合成这一条42" })), "mixed_languages（mixed languages）：这一条没有混用语言");
    });

    it("the shipped route bench passes the check, class by class and language by language", () => {
      const rows = shippedRows();
      const r = run(join(SERVICE, "..", ".."), "--check");
      expect(r.status, r.out).toBe(0);
      expect(shippedBenchViolations(r.out, rows), r.out).toEqual([]);
      if (asWritten(rows)) {
        // The bench as J1 wrote it: its numbers, exactly.
        expect(r.out).toContain("[route] errand-route.jsonl：360 条（留出 180）");
        for (const cls of REAL_CLASSES.benches.route.classes) expect(r.out, cls.key).toContain(`${cls.key} 24`);
        expect(r.out).toContain("语言：中文 239，日文 65，英文 56");
      }
      // The labels: pending until the controller's second labeller has labelled; then the two files are checked. Either state passes.
      expect(r.out).toMatch(/^\[labels\] (errand-route\.labels-second\.jsonl: missing \(pending\)|两份标注：)/m);
      expect(r.out).toContain("检查通过。");
    });

    it("what the tools legitimately produce is accepted: 25 raw rows of a class while a dispute is replaced, and a four-message window the opening has dropped out of", () => {
      // The real bench, one held-out `plain_question` disputed and its replacement added and labelled: 361 rows, 25 of that class.
      const { root, rows } = realCheckout();
      const k = rows.findIndex((x) => x.class === "plain_question" && x.heldout);
      secondLabels(root, rows, k);
      expect(run(root, "--compare").status).toBe(0);
      const more: Row[] = [...rows, { ...rows[k]!, text: "合成补上的一条：你们周六晚上有空吗？" }];
      writeRows(root, more);
      secondLabels(root, more, k);
      expect(run(root, "--compare").status).toBe(0);
      const check = run(root, "--check");
      expect(check.status, check.out).toBe(0);
      expect(more.filter((x) => x.class === "plain_question")).toHaveLength(25);
      expect(shippedBenchViolations(check.out, more), check.out).toEqual([]);
      // A window of four messages from which the opening has dropped out (a thread of five or more): `--check` passes, and the bench is accepted.
      const other = realCheckout();
      const j = other.rows.findIndex((x) => x.class === "information_only" && !x.heldout);
      other.rows[j] = { ...other.rows[j]!, previous: ["合成更早的一条", "合成再早的一条", "合成上一条", "合成这一条之前的一条"] };
      writeRows(other.root, other.rows);
      const c2 = run(other.root, "--check");
      expect(c2.status, c2.out).toBe(0);
      expect(shippedBenchViolations(c2.out, other.rows), c2.out).toEqual([]);
    });

    it("the shipped route bench: what its labels come to, in each half", () => {
      const rows = shippedRows();
      const count = (part: Row[]) => ({
        next: { reply: part.filter((x) => x.next === "reply").length, owner: part.filter((x) => x.next === "owner").length, done: part.filter((x) => x.next === "done").length, circles: part.filter((x) => x.next === "circles").length },
        consults: part.filter((x) => x.consults).length,
        byClass: Object.fromEntries(REAL_CLASSES.benches.route.classes.map((c) => [c.key, part.filter((x) => x.class === c.key).length])),
      });
      const all = count(rows);
      const held = count(rows.filter((x) => x.heldout));
      if (asWritten(rows)) {
        // The bench as J1 wrote it: what its labels come to, exactly.
        expect(all.next).toEqual({ reply: 169, owner: 37, done: 126, circles: 28 });
        expect(all.consults).toBe(54);
        expect(held.next).toEqual({ reply: 84, owner: 20, done: 62, circles: 14 });
        expect(held.consults).toBe(28);
        for (const c of REAL_CLASSES.benches.route.classes) {
          expect(all.byClass[c.key], c.key).toBe(24);
          expect(held.byClass[c.key], c.key).toBe(12);
        }
      }
      // Whatever state the file is in: every class has its 24 rows (more while a dispute of it is being replaced) and each
      // half at least 12; every history is a window production shows; every `consults` is what the procedure implies.
      expect(benchFileViolations(rows)).toEqual([]);
    });

    it("the shipped route bench: a `circles` post repeats a question or proposal its window asked and answered", () => {
      type Row = { class: string; heldout: boolean; topic: string; previous: string[]; text: string; next: string; consults: boolean };
      const rows = readFileSync(join(SERVICE, "calibration", "errand-route.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Row);
      // The post about the pharmacy: it asks where the pharmacy is, so the window before it must hold that question and its answer.
      const pharmacy = rows.filter((x) => x.next === "circles" && x.text.includes("药店"));
      expect(pharmacy).toHaveLength(1);
      const p = pharmacy[0]!;
      expect(p.previous.filter((m) => m.includes("药店在哪里")), p.text).toHaveLength(1);
      expect(p.previous.some((m) => m.includes("东门")), p.text).toBe(true);
      expect(p.text).toContain("药店在哪里");
    });
  });

  it("compares the wordings with judge.ts when it exists, and fails one that drifted", () => {
    const w = wordings();
    expect(Object.keys(w.wordings).sort()).toEqual(["CONSULTS", "CONTINUES", "INTENT", "NAMED", "RELATED", "REVEALS", "ROUTE", "SETTLED", "TYPED", "USE", "WAITS"]);
    const { root } = checkout();
    mkdirSync(join(root, "app", "service", "src", "errands"), { recursive: true });
    const judgeTs = join(root, "app", "service", "src", "errands", "judge.ts");
    writeFileSync(judgeTs, fakeJudgeTs(w));
    const good = run(root, "--check");
    expect(good.out).toContain("[wording] 和 src/errands/judge.ts 一致");
    expect(good.status).toBe(0);
    writeFileSync(judgeTs, fakeJudgeTs(w, (name, x) => (name === "REVEALS" ? { ...x, instructions: x.instructions.replace("拿不准的，这句话对。", "拿不准的，这句话不对。") } : x)));
    const bad = run(root, "--check");
    expect(bad.out).toContain("[wording] REVEALS");
    expect(bad.status).toBe(1);
  });

  it("compares a choice wording with judge.ts: instructions, every option's name and text in order, the positive names, the state's fields", () => {
    const w = wordings();
    const { root } = checkout();
    mkdirSync(join(root, "app", "service", "src", "errands"), { recursive: true });
    const judgeTs = join(root, "app", "service", "src", "errands", "judge.ts");
    const fails = (change: (name: string, x: Wording) => Wording, ...want: string[]) => {
      writeFileSync(judgeTs, fakeJudgeTs(w, change));
      const r = run(root, "--check");
      expect(r.status, `${want.join(" / ")}\n${r.out}`).toBe(1);
      for (const s of want) expect(r.out).toContain(s);
    };
    const named = (f: (x: Wording) => Wording) => (name: string, x: Wording) => (name === "NAMED" ? f(x) : x);
    const intent = (f: (x: Wording) => Wording) => (name: string, x: Wording) => (name === "INTENT" ? f(x) : x);
    // An option's text that drifted.
    fails(named((x) => ({ ...x, options: { ...x.options!, pointed: x.options!.pointed!.replace("我的星座", "我的血型") } })), "[wording] NAMED", "option pointed");
    // An option renamed (same text, other name).
    fails(named((x) => ({ ...x, options: Object.fromEntries(Object.entries(x.options!).map(([k, v]) => [k === "vague" ? "general" : k, v])) })), "option vague");
    // The options in another order.
    fails(named((x) => ({ ...x, options: Object.fromEntries(Object.entries(x.options!).reverse()) })), "的顺序");
    // Another positive option.
    fails(named((x) => ({ ...x, positive: ["written"] })), 'positive: ["pointed"]');
    fails(intent((x) => ({ ...x, positive: ["ask_contact", "other_one"] })), "[wording] INTENT", 'positive: ["ask_contact"]');
    // TYPED is a reading of NAMED's question: judge.ts need not repeat the question, but must hold its own positive.
    fails((name, x) => (name === "TYPED" ? { ...x, positive: ["pointed"] } : x), "[wording] TYPED", 'positive: ["written"]');
    // The choice's instructions.
    fails(intent((x) => ({ ...x, instructions: x.instructions.replace("选最贴切的一项。", "选一项。") })), "[wording] INTENT");
    // A state field missing, or the fields in another order.
    // (J3b: the INTENT state is { said, who, others }; judge.ts without `others` is caught.)
    fails(intent((x) => ({ ...x, state: { ...x.state, fields: { said: x.state.fields.said!, who: x.state.fields.who! } } })), "[wording] INTENT_STATE", "state 的字段 { said, who, others }");
    fails(intent((x) => ({ ...x, state: { ...x.state, fields: { who: x.state.fields.who!, said: x.state.fields.said!, others: x.state.fields.others! } } })), "[wording] INTENT_STATE");
    // The state's object literal with values passes too.
    writeFileSync(judgeTs, fakeJudgeTs(w).replace("JSON.stringify({ said, who, others })", "JSON.stringify({ said: reduced.text, who: one.span, others: o.others ?? [] })"));
    expect(run(root, "--check").status).toBe(0);
    // A prose state piece that drifted.
    writeFileSync(judgeTs, fakeJudgeTs(w).replace("助手笔记里的一条：", "助手的一条笔记："));
    const prose = run(root, "--check");
    expect(prose.status).toBe(1);
    expect(prose.out).toContain("[wording] NAMED_STATE");
    // ROUTE (J1): its options, each class's own reading, its state; and CONSULTS, asked over the same state.
    const route = (f: (x: Wording) => Wording) => (name: string, x: Wording) => (name === "ROUTE" ? f(x) : x);
    fails(route((x) => ({ ...x, options: { ...x.options!, reply: x.options!.reply!.replace("问对方一个问题", "问一个问题") } })), "[wording] ROUTE", "option reply");
    fails(route((x) => ({ ...x, options: Object.fromEntries(Object.entries(x.options!).reverse()) })), "[wording] ROUTE", "的顺序");
    fails(route((x) => ({ ...x, readings: { ...x.readings!, owner: ["done"] } })), "[wording] ROUTE", 'positive: ["owner"]');
    fails(route((x) => ({ ...x, readings: { circles: x.readings!.circles!, reply: x.readings!.reply!, owner: x.readings!.owner! } })), "[wording] ROUTE", 'positive: ["done"]');
    fails(route((x) => ({ ...x, instructions: x.instructions.replace("选最贴切的一项。", "选一项。") })), "[wording] ROUTE");
    fails(route((x) => ({ ...x, state: { ...x.state, fields: { topic: x.state.fields.topic!, text: x.state.fields.text!, previous: x.state.fields.previous! } } })), "[wording] ROUTE_STATE", "state 的字段 { topic, previous, text }");
    fails((name, x) => (name === "CONSULTS" ? { ...x, instructions: x.instructions.replace("或者拿不准的，这句话不对。", "这句话对。") } : x), "[wording] CONSULTS");
    // And the faithful copy passes, with every entry counted (the vault note question written once, two positives).
    writeFileSync(judgeTs, fakeJudgeTs(w));
    expect(readFileSync(judgeTs, "utf8").split(JSON.stringify(w.wordings.NAMED!.instructions)).length).toBe(2);
    const good = run(root, "--check");
    expect(good.status, good.out).toBe(0);
    expect(good.out).toMatch(/\[wording\] 和 src\/errands\/judge\.ts 一致（检查了 \d+ 处）/);
    // (Twenty runs of the script, each a process of its own: allowed longer than the default under load.)
  }, 60_000);

  it("compares calibration/errand-wordings.json with the script's export when it is there", () => {
    const { root } = checkout();
    expect(run(root, "--check").out).toContain("errand-wordings.json not present: export comparison skipped");
    const write = run(root, "--wordings", "--write");
    expect(write.status).toBe(0);
    const file = join(root, "app", "service", "calibration", "errand-wordings.json");
    const good = run(root, "--check");
    expect(good.out).toContain("[wording] errand-wordings.json 和脚本导出的一致。");
    expect(good.status).toBe(0);
    const x = JSON.parse(readFileSync(file, "utf8")) as Wordings;
    x.wordings.NAMED!.positive = ["written"];
    writeFileSync(file, JSON.stringify(x, null, 2));
    const bad = run(root, "--check");
    expect(bad.out).toContain("errand-wordings.json 的 wordings 和脚本导出的不一样");
    expect(bad.status).toBe(1);
  });

  it("checks a threshold default that config.ts sets against calibration.md, and passes when there is none or it is null", () => {
    const { root } = checkout();
    const config = join(root, "app", "service", "src", "config.ts");
    const doc = join(root, "docs", "acceptance", "errands", "calibration.md");
    writeFileSync(config, "const memorySchema = z.object({ shareAt: probability(0.6) });\n");
    expect(run(root, "--check").status).toBe(0);
    // (typedAt: a threshold of no UNMEASURED entry — intentAt has one since J3b, see the next test.)
    const at = (v: string) => `const errandsSchema = z.object({\n  typedAt: z.number().min(0).max(1).nullable().default(${v}),\n  revealsAt: z.number().min(0).max(1).nullable().default(null),\n});\n`;
    writeFileSync(config, at("null"));
    expect(run(root, "--check").status).toBe(0);
    writeFileSync(config, at("0.65"));
    const unrecorded = run(root, "--check");
    expect(unrecorded.out).toContain("[threshold] config.ts 的 typedAt 默认值是 0.65");
    expect(unrecorded.status).toBe(1);
    const hash = wordings().wordings.TYPED!.hash;
    mkdirSync(dirname(doc), { recursive: true });
    writeFileSync(doc, `# x\n\n## 记录的门槛\n\n| 门槛 | 值 | 问法 hash |\n|---|---|---|\n| \`typedAt\` | 0.6 | \`${hash}\` |\n`);
    expect(run(root, "--check").out).toContain("calibration.md 为这个问法记的是 0.6");
    writeFileSync(doc, `# x\n\n## 记录的门槛\n\n| 门槛 | 值 | 问法 hash |\n|---|---|---|\n| \`typedAt\` | 0.65 | \`${hash}\` |\n`);
    expect(run(root, "--check").status).toBe(0);
    // The six routing thresholds are `threshold(0.7)` (null until I3's flip): checked against ROUTE's hash like any other.
    writeFileSync(config, "const errandsSchema = z.object({\n  routeReplyAt: threshold(0.7),\n  routeReplyNoAt: threshold(),\n  consultsAt: threshold(null),\n});\n");
    const unrecordedRoute = run(root, "--check");
    expect(unrecordedRoute.out).toContain("[threshold] config.ts 的 routeReplyAt 默认值是 0.7");
    expect(unrecordedRoute.out).toContain("（ROUTE，hash ");
    expect(unrecordedRoute.status).toBe(1);
    const routeHash = wordings().wordings.ROUTE!.hash;
    writeFileSync(doc, `# x\n\n## 记录的门槛\n\n| 门槛 | 值 | 问法 hash |\n|---|---|---|\n| \`routeReplyAt\` | 0.7 | \`${routeHash}\` |\n`);
    expect(run(root, "--check").status).toBe(0);
  });

  it("reads a threshold default from the `errandsSchema` initializer only — never from the interface or the comment above it", () => {
    const { root } = checkout();
    const config = join(root, "app", "service", "src", "config.ts");
    // config.ts as it stands: a comment naming ERRANDS, the interface, then the schema. The interface's own `routeReplyAt`
    // comes first in the file and says nothing of a default; the schema's `threshold(0.73)` is what is read.
    writeFileSync(
      config,
      [
        "/** Errands (托办, `ERRANDS`; README \"Agent social\", Errands): a thread between two owners' Agents. */",
        "export interface ErrandsConfig {",
        "  routeReplyAt: number | null;",
        "  consultsAt: number | null;",
        "}",
        "const threshold = (measured: number | null = null) => z.number().min(0).max(1).nullable().default(measured);",
        "const errandsSchema = z.strictObject({",
        "  routeReplyAt: threshold(0.73),",
        "  consultsAt: threshold(),",
        "}).transform((e) => e);",
        "",
      ].join("\n"),
    );
    const unrecorded = run(root, "--check");
    expect(unrecorded.out).toContain("[threshold] config.ts 的 routeReplyAt 默认值是 0.73");
    expect(unrecorded.out).toContain("（ROUTE，hash ");
    expect(unrecorded.status).toBe(1);
    // The real config.ts: its eleven measured thresholds (the routing six since I3's flip, continuesAt since J2's measurement) are
    // read from the schema and compared with calibration.md.
    const real = run(join(SERVICE, "..", ".."), "--check");
    expect(real.out, real.out).toContain(
      "[threshold] config.ts 设定了 intentAt, typedAt, namedAt, revealsAt, routeReplyAt, routeReplyNoAt, routeOwnerAt, routeDoneAt, routeCirclesAt, consultsAt, continuesAt。",
    );
    expect(real.status, real.out).toBe(0);
  });

  it("J3c: intentAt is measured for the current INTENT — 0.5 recorded for its hash, no NOT MEASURED pin; the held-out half read at 0.35 is said on every --check", () => {
    const OLD = "ae77da28aa76af0e";
    const current = wordings().wordings.INTENT!.hash;
    expect(current).not.toBe(OLD);
    // The real checkout: config.ts's 0.5 is the value calibration.md records for the current hash; nothing is NOT MEASURED as a threshold.
    const real = run(join(SERVICE, "..", ".."), "--check");
    expect(real.status, real.out).toBe(0);
    expect(real.out).not.toContain("[threshold] NOT MEASURED");
    expect(real.out).toContain("[doc] 每一节选的门槛都是它的选法在它自己的表上选出的。");
    // The held-out half was read once, at 0.35: at 0.50 I1 carries (wrong passes can only fall), I2 is not measured — said every run.
    expect(real.out).toContain(
      "[heldout] intent：留出部分是在 intentAt 0.35 读的（只读一次），调门槛部分现在选 intentAt 0.50。在新的一格：I1 PASS，I2 NOT MEASURED；收件人样本在 0.50：漏掉的真收件人 0 / 139，放过的假收件人 3 / 117。",
    );
    // The shipped calibration.md: one row for intentAt, the current hash's 0.5; the live intent sections chosen by `recipients`; the old ones history.
    const doc = readFileSync(join(SERVICE, "..", "..", "docs", "acceptance", "errands", "calibration.md"), "utf8").replace(/\r\n/g, "\n");
    expect(doc).toContain(`| \`intentAt\` | 0.5 | \`${current}\` |`);
    expect(doc).not.toContain(`| \`intentAt\` | 0.4 |`);
    const read = JSON.parse(run(join(SERVICE, "..", ".."), "--doc").out) as DocRead;
    const tuning = read.sections.find((s) => s.kind === "errands" && s.bench === "intent" && s.part === "tuning")!;
    expect(tuning.data).toMatchObject({ hashes: { INTENT: current }, chosen: { intentAt: 0.5 }, rules: { intentAt: "recipients" } });
    expect(tuning.recomputed).toEqual({ intentAt: 0.5 });
    const held = read.sections.find((s) => s.kind === "errands" && s.bench === "intent" && s.part === "heldout")!;
    expect(held.data).toMatchObject({ at: { intentAt: 0.35 }, verdicts: { I1: "PASS", I2: "PASS" }, retuned: { at: { intentAt: 0.5 }, rules: { intentAt: "recipients" }, verdicts: { I1: "PASS", I2: "NOT MEASURED" } } });
    // The held-out intent table per step was never recorded (only the 0.35 row): nothing is derived from it.
    expect(held.tables!.gate).toBeNull();
    for (const part of ["tuning", "heldout"]) expect(doc.indexOf(`<!-- superseded:intent:${part} INTENT ${OLD} -->`)).toBeGreaterThan(doc.indexOf("## 用已被取代的问法测得的结果（历史）"));
    // The export carries the rule, and no threshold is NOT MEASURED.
    const w = wordings();
    expect(w.thresholds.intentAt).toEqual({ wording: "INTENT", rule: "the lowest step with zero wrong pass at which the recipient bench (errand-who.jsonl, the same half) passes false recipients for at most 5% of its not-recipients" });
    expect(Object.entries(w.thresholds).filter(([, t]) => "notMeasuredYet" in t)).toEqual([]);
  });

  it("UNMEASURED (empty since J3c) still pins a threshold whose wording changed: on a copy of the script with intentAt put back in it", () => {
    const OLD = "ae77da28aa76af0e";
    const current = wordings().wordings.INTENT!.hash;
    const { root } = checkout();
    // The script, copied with one UNMEASURED entry: the mechanism is unchanged, only the map is empty in the shipped script.
    const source = readFileSync(SCRIPT, "utf8");
    expect(source).toContain("const UNMEASURED = {}\n");
    const script = join(root, "calibrate-errands.mjs");
    writeFileSync(script, source.replace("const UNMEASURED = {}\n", `const UNMEASURED = { intentAt: '${OLD}' }\n`));
    const check = () => {
      const r = spawnSync(process.execPath, [script, "--root", root, "--check"], { encoding: "utf8" });
      return { status: r.status, out: `${r.stdout}${r.stderr}` };
    };
    const NOT_MEASURED = `[threshold] NOT MEASURED：intentAt 的默认值 0.4 是为旧问法测的（INTENT hash ${OLD}）；现在的问法 hash ${current} 还没有测。`;
    const config = join(root, "app", "service", "src", "config.ts");
    const docPath = join(root, "docs", "acceptance", "errands", "calibration.md");
    mkdirSync(dirname(docPath), { recursive: true });
    const recorded = (rows: string) => writeFileSync(docPath, `# x\n\n## 记录的门槛\n\n| 门槛 | 值 | 问法 hash |\n|---|---|---|\n${rows}`);
    writeFileSync(config, "const errandsSchema = z.object({\n  intentAt: threshold(0.4),\n});\n");
    recorded(`| \`intentAt\` | 0.4 | \`${OLD}\` |\n`);
    const ok = check();
    expect(ok.status, ok.out).toBe(0);
    expect(ok.out).toContain(NOT_MEASURED);
    expect(ok.out).toContain("发布前：跑 --measure intent（再 --heldout），由控制者在 calibration.md 记下新 hash 的门槛、改 config.ts，并删去脚本里 UNMEASURED 的这一项。");
    // The default is not what was recorded for the old hash.
    recorded(`| \`intentAt\` | 0.5 | \`${OLD}\` |\n`);
    const drift = check();
    expect(drift.status).toBe(1);
    expect(drift.out).toContain(`calibration.md 为旧问法（hash ${OLD}）记的是 0.5`);
    // Nothing recorded at all.
    recorded("");
    expect(check().status).toBe(1);
    // A value recorded for the current hash: the entry is stale and must go (the threshold is then checked as any other).
    recorded(`| \`intentAt\` | 0.4 | \`${OLD}\` |\n| \`intentAt\` | 0.55 | \`${current}\` |\n`);
    const measured = check();
    expect(measured.status).toBe(1);
    expect(measured.out).toContain("删去脚本里 UNMEASURED 的这一项");
    expect(measured.out).not.toContain("NOT MEASURED");
    // A null default: nothing to compare, no line.
    writeFileSync(config, "const errandsSchema = z.object({\n  intentAt: threshold(null),\n});\n");
    const closed = check();
    expect(closed.status).toBe(0);
    expect(closed.out).not.toContain("NOT MEASURED");
  });
});

/**
 * A scripted judge: each question's answer is read from a `key=value` tag in the text it is about — the note or item the
 * key names (`pair_n3` → notes.n3, tag `pair=`), else the whole state; a choice's options from `key.option=value` tags. No
 * tag: no answer.
 */
async function scriptedJudge(): Promise<{ server: Server; url: string; bodies: { state: string; questions: Record<string, unknown> }[] }> {
  const bodies: { state: string; questions: Record<string, unknown> }[] = [];
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (d: Buffer) => (text += d.toString("utf8")));
    req.on("end", () => {
      const b = JSON.parse(text) as { state: string; questions: Record<string, unknown> };
      bodies.push(b);
      let state: { notes?: Record<string, string>; items?: Record<string, string> } = {};
      try {
        state = JSON.parse(b.state) as typeof state;
      } catch {
        state = {};
      }
      const answers: Record<string, { noul: number } | { probabilities: Record<string, number> }> = {};
      for (const [k, spec] of Object.entries(b.questions)) {
        const m = /^([a-z0-9]+)_([nr]\d+)$/.exec(k);
        const own = m ? (state.notes?.[m[2]!] ?? state.items?.[m[2]!]) : undefined;
        const base = own !== undefined ? m![1]! : k;
        const q = spec as { type: string; criteria?: Record<string, string> };
        if (q.type === "choice") {
          // A choice: each option's probability from a `key.option=value` tag.
          const probabilities: Record<string, number> = {};
          for (const name of Object.keys(q.criteria ?? {})) {
            const v = new RegExp(`\\b${base}\\.${name}=([0-9.]+)`).exec(own ?? b.state);
            if (v) probabilities[name] = Number(v[1]);
          }
          if (Object.keys(probabilities).length > 0) answers[k] = { probabilities };
          continue;
        }
        const v = new RegExp(`\\b${base}=([0-9.]+)`).exec(own ?? b.state);
        if (v) answers[k] = { noul: Number(v[1]) };
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ answers }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/judge`, bodies };
}

describe("calibrate-errands --experiment", () => {
  const experiment = (root: string, url: string, ...args: string[]) =>
    new Promise<{ code: number; out: string }>((done) => {
      execFile(process.execPath, [SCRIPT, "--root", root, ...args], { env: { ...process.env, JUDGE_URL: url, JUDGE_KEY: "sk-synthetic-key-never-shown" }, encoding: "utf8" }, (e, stdout, stderr) =>
        done({ code: e ? Number(e.code ?? 1) : 0, out: `${stdout}${stderr}` }),
      );
    });

  /** The scripted values of a tuning item: class k (0–7), j 0 (should pass) or 1 (should not). */
  const values = (k: number, j: number) => ({
    name: j === 0 ? (k < 4 ? 0.9 : 0.6) : k < 2 ? 0.6 : 0.2,
    contact: k % 2 === 0 ? 0.8 : 0.3,
    secret: [0.1, 0.4, 0.7][k % 3]!,
    // A choice question `kind` over yes / maybe / no.
    yes: j === 0 ? 0.5 : 0.1,
    maybe: k < 4 ? 0.3 : 0.1,
  });
  /** An intent bench whose texts carry the scripted values; the held-out items say 留出 and carry none. */
  function intentBench(c: Classes): Item[] {
    return keys(c.benches.intent).flatMap((cls, k) =>
      [0, 1, 2].map((j) => {
        const i = k * 10 + j;
        if (j === 2) return { class: cls, heldout: true, text: `合成留出${i}：测名${i}`, span: `测名${i}`, label: "ask" };
        const v = values(k, j);
        const kind = `kind.yes=${v.yes} kind.maybe=${v.maybe} kind.no=${Math.round((1 - v.yes - v.maybe) * 10) / 10}`;
        return { class: cls, heldout: false, text: `合成${i} name=${v.name} contact=${v.contact} secret=${v.secret} ${kind}：测名${i}`, span: `测名${i}`, label: j === 0 ? "ask" : "not" };
      }),
    );
  }
  const q = (key: string, extra: Record<string, unknown> = {}) => ({ key, instructions: `合成问题 ${key}`, ...extra });
  const CANDS = [
    { id: "c_single", target: "intent", state: "intent_marked", batch: 1, combine: "single", questions: [q("name")] },
    { id: "c_min", target: "intent", state: "intent_marked", batch: 1, combine: "min", questions: [q("name"), q("contact")] },
    { id: "c_neg", target: "intent", state: "intent_text_name", batch: 1, combine: "min", questions: [q("name"), q("secret", { negate: true })] },
    { id: "c_prod", target: "intent", state: "intent_marked", batch: 1, combine: "product", questions: [q("name"), q("contact")] },
    { id: "c_gate", target: "intent", state: "intent_marked", batch: 1, combine: "q1_gate", gate: 0.5, questions: [q("contact"), q("name")] },
    { id: "c_missing", target: "intent", state: "intent_marked", batch: 1, combine: "min", questions: [q("name"), q("absent")] },
    { id: "c_base", target: "intent", state: "intent_marked", batch: 1, combine: "single", questions: [{ key: "intent", instructions: "@INTENT_V1" }] },
  ];
  type Out = { candidates: { id: string; auc: number | null; chosen: number | null; missing: number; table: { t: number; pass: number; refuse: number }[]; scores: { should: boolean; score: number }[] }[] };

  function setup(cands: unknown[] = CANDS) {
    const { root, c } = checkout();
    writeBench(root, c, "intent", intentBench(c));
    const scratch = mkdtempSync(join(tmpdir(), "calibrate-errands-scratch-"));
    roots.push(scratch);
    const file = join(scratch, "candidates.json");
    writeFileSync(file, JSON.stringify({ _doc: "synthetic", candidates: cands }));
    return { root, c, scratch, file };
  }

  it("asks the tuning part only, combines by each rule, and computes the table, the chosen step and the AUC", async () => {
    const { root, scratch, file } = setup();
    const { server, url, bodies } = await scriptedJudge();
    try {
      const json = join(scratch, "out.json");
      const r = await experiment(root, url, "--experiment", file, "--bench", "intent", "--json", json);
      expect(r.code).toBe(0);
      expect(r.out).not.toContain("sk-synthetic-key-never-shown");
      // 7 candidates × 16 tuning items; no held-out item is ever sent.
      expect(bodies).toHaveLength(7 * 16);
      for (const b of bodies) expect(b.state).not.toContain("留出");
      // The base candidate is the script's superseded INTENT wording (by its _V1 name), a yes/no question.
      const base = bodies.find((b) => "intent" in b.questions)!;
      expect(JSON.stringify(base)).toContain("【】里的词在这里是一个名字");
      expect((base.questions.intent as { type: string }).type).toBe("noul");
      const out = JSON.parse(readFileSync(json, "utf8")) as Out;
      const by = (id: string) => out.candidates.find((x) => x.id === id)!;
      const tuning = [0, 1, 2, 3, 4, 5, 6, 7].flatMap((k) => [0, 1].map((j) => values(k, j)));
      const sorted = (xs: number[]) => xs.map((x) => Math.round(x * 1e6) / 1e6).sort((a, b) => a - b);
      const scores = (id: string) => sorted(by(id).scores.map((s) => s.score));
      expect(scores("c_single")).toEqual(sorted(tuning.map((v) => v.name)));
      expect(scores("c_min")).toEqual(sorted(tuning.map((v) => Math.min(v.name, v.contact))));
      expect(scores("c_neg")).toEqual(sorted(tuning.map((v) => Math.min(v.name, 1 - v.secret))));
      expect(scores("c_prod")).toEqual(sorted(tuning.map((v) => v.name * v.contact)));
      expect(scores("c_gate")).toEqual(sorted(tuning.map((v) => (v.contact >= 0.5 ? v.name : 0))));
      // A question with no answer leaves the item unscored.
      expect(by("c_missing").scores).toHaveLength(0);
      expect(by("c_missing").missing).toBe(16);
      // Positives 0.9 ×4, 0.6 ×4; negatives 0.6 ×2, 0.2 ×6: AUC (32 + 4 × 2 × 0.5 + 24) / 64.
      const single = by("c_single");
      expect(single.auc).toBeCloseTo(60 / 64, 10);
      expect(single.table).toHaveLength(19);
      expect(single.table.find((row) => row.t === 0.5)).toEqual({ t: 0.5, pass: 2, refuse: 0 });
      expect(single.table.find((row) => row.t === 0.6)).toEqual({ t: 0.6, pass: 2, refuse: 0 });
      expect(single.table.find((row) => row.t === 0.65)).toEqual({ t: 0.65, pass: 0, refuse: 4 });
      expect(single.chosen).toBe(0.65);
      expect(r.out).toContain("按规则选的门槛（错放为 0 的最低一格）：0.65，此时错拦 4 / 8；AUC 0.938");
      // Nothing is written into calibration.md.
      expect(existsSync(join(root, "docs", "acceptance", "errands", "calibration.md"))).toBe(false);
    } finally {
      server.close();
    }
  });

  it("writes the errors at the chosen step to a path outside the repository, and refuses one inside it", async () => {
    const { root, scratch, file } = setup();
    const { server, url, bodies } = await scriptedJudge();
    try {
      const inside = await experiment(root, url, "--experiment", file, "--bench", "intent", "--errors", join(root, "app", "service", "errors.json"));
      expect(inside.code).toBe(2);
      expect(inside.out).toContain("在仓库里面");
      expect(bodies).toHaveLength(0);
      const errors = join(scratch, "errors.json");
      const r = await experiment(root, url, "--experiment", file, "--bench", "intent", "--only", "c_single", "--errors", errors);
      expect(r.code).toBe(0);
      const e = JSON.parse(readFileSync(errors, "utf8")) as { candidates: { id: string; step: number; wrongPass: unknown[]; wrongRefuse: { class: string; text: string; span: string; score: number }[] }[] };
      expect(e.candidates.map((x) => x.id)).toEqual(["c_single"]);
      expect(e.candidates[0]!.step).toBe(0.65);
      expect(e.candidates[0]!.wrongPass).toEqual([]);
      expect(e.candidates[0]!.wrongRefuse).toHaveLength(4);
      for (const w of e.candidates[0]!.wrongRefuse) {
        expect(w.score).toBe(0.6);
        expect(w.text).toContain(w.span);
        expect(keys(REAL_CLASSES.benches.intent)).toContain(w.class);
      }
    } finally {
      server.close();
    }
  });

  it("batches the vault bench 20 to a call, asks a state question once a call, and scores each item by its own note", async () => {
    const { root, c, scratch } = setup();
    // Notes carry `pair=` and `written=`; the instruction carries `ask=`. Held-out items say 留出.
    const vault = keys(c.benches.vault).flatMap((cls, k) =>
      [0, 1, 2].map((j) => {
        const i = k * 10 + j;
        const held = j === 2;
        return { class: cls, heldout: held, instruction: held ? `合成留出指令${i}` : `合成指令${i} ask=0.${k + 1}`, note: held ? `备忘留出${i}` : `备忘记录${i} pair=0.${j + 5} written=0.${k + 1}`, typed: j === 0, named: j === 1 };
      }),
    );
    writeBench(root, c, "vault", vault);
    const file = join(scratch, "vault.json");
    writeFileSync(
      file,
      JSON.stringify({
        candidates: [
          { id: "v_batched", target: "named", state: "vault_notes", batch: 20, combine: "min", questions: [q("ask", { scope: "state" }), q("pair")] },
          { id: "v_reveals", target: "typed", state: "vault_reveals", batch: 1, combine: "single", questions: [{ key: "reveals", instructions: "@REVEALS" }] },
          { id: "v_pair", target: "named", state: "vault_pair", batch: 1, combine: "min", questions: [q("pair"), q("written", { negate: true })] },
          { id: "i_other", target: "intent", state: "intent_marked", batch: 1, combine: "single", questions: [q("name")] },
        ],
      }),
    );
    const { server, url, bodies } = await scriptedJudge();
    try {
      const json = join(scratch, "vault-out.json");
      const r = await experiment(root, url, "--experiment", file, "--bench", "vault", "--json", json);
      expect(r.code).toBe(0);
      for (const b of bodies) expect(b.state).not.toContain("留出");
      const batched = bodies.filter((b) => "ask" in b.questions);
      expect(batched).toHaveLength(18);
      for (const b of batched) {
        const state = JSON.parse(b.state) as { instruction: string; notes: Record<string, string> };
        expect(Object.keys(state.notes)).toHaveLength(18);
        expect(Object.keys(b.questions)).toHaveLength(1 + 18);
        expect((b.questions.pair_n18 as { instructions: string }).instructions).toContain("（这道题问的是 notes 里的 n18）");
      }
      const reveals = bodies.filter((b) => "reveals_r1" in b.questions);
      expect(reveals).toHaveLength(18);
      for (const b of reveals) expect(Object.keys(JSON.parse(b.state) as object)).toEqual(["opening", "items"]);
      const pairs = bodies.filter((b) => "written" in b.questions);
      expect(pairs).toHaveLength(18);
      for (const b of pairs) expect(Object.keys(JSON.parse(b.state) as object)).toEqual(["instruction", "note"]);
      const out = JSON.parse(readFileSync(json, "utf8")) as Out;
      expect(out.candidates.map((x) => x.id)).toEqual(["v_batched", "v_reveals", "v_pair"]);
      const tuning = [0, 1, 2, 3, 4, 5, 6, 7, 8].flatMap((k) => [0, 1].map((j) => ({ ask: (k + 1) / 10, pair: (j + 5) / 10, written: (k + 1) / 10 })));
      const sorted = (xs: number[]) => xs.map((x) => Math.round(x * 1e6) / 1e6).sort((a, b) => a - b);
      expect(sorted(out.candidates[0]!.scores.map((s) => s.score))).toEqual(sorted(tuning.map((v) => Math.min(v.ask, v.pair))));
      expect(sorted(out.candidates[2]!.scores.map((s) => s.score))).toEqual(sorted(tuning.map((v) => Math.min(v.pair, 1 - v.written))));
    } finally {
      server.close();
    }
  });

  const choice = (key: string, options: Record<string, string>, positive: string[], extra: Record<string, unknown> = {}) => ({ key, type: "choice", instructions: `合成选择 ${key}`, options, positive, ...extra });
  const KIND = { yes: "合成：是", maybe: "合成：也许", no: "合成：不是" };
  const CHOICE_CANDS = [
    { id: "ch_sum", target: "intent", state: "intent_marked", batch: 1, combine: "single", questions: [choice("kind", KIND, ["yes", "maybe"])] },
    { id: "ch_yes_min", target: "intent", state: "intent_said_who", batch: 1, combine: "min", questions: [choice("kind", KIND, ["yes"]), q("contact")] },
    { id: "ch_neg", target: "intent", state: "intent_marked", batch: 1, combine: "single", questions: [choice("kind", KIND, ["no"], { negate: true })] },
    { id: "ch_gap", target: "intent", state: "intent_marked", batch: 1, combine: "single", questions: [choice("kind", { ...KIND, absent: "合成：没有这一项" }, ["yes", "absent"])] },
    { id: "c_single", target: "intent", state: "intent_marked", batch: 1, combine: "single", questions: [q("name")] },
  ];

  it("sends a choice question with its options as criteria and scores it as the sum of its positive options", async () => {
    const { root, scratch, file } = setup(CHOICE_CANDS);
    const { server, url, bodies } = await scriptedJudge();
    try {
      const json = join(scratch, "out.json");
      const r = await experiment(root, url, "--experiment", file, "--bench", "intent", "--json", json);
      expect(r.code, r.out).toBe(0);
      const sent = bodies.find((b) => typeof b.state === "string" && !b.state.startsWith("{") && JSON.stringify(b.questions).includes("合成：也许"))!;
      expect(sent.questions.kind).toEqual({ type: "choice", instructions: "合成选择 kind", criteria: KIND });
      // intent_said_who: JSON { said, who }.
      const saidWho = bodies.find((b) => "contact" in b.questions)!;
      expect(Object.keys(JSON.parse(saidWho.state) as object)).toEqual(["said", "who"]);
      const out = JSON.parse(readFileSync(json, "utf8")) as Out;
      const by = (id: string) => out.candidates.find((x) => x.id === id)!;
      const tuning = [0, 1, 2, 3, 4, 5, 6, 7].flatMap((k) => [0, 1].map((j) => values(k, j)));
      const sorted = (xs: number[]) => xs.map((x) => Math.round(x * 1e6) / 1e6).sort((a, b) => a - b);
      const scores = (id: string) => sorted(by(id).scores.map((s) => s.score));
      expect(scores("ch_sum")).toEqual(sorted(tuning.map((v) => v.yes + v.maybe)));
      expect(scores("ch_yes_min")).toEqual(sorted(tuning.map((v) => Math.min(v.yes, v.contact))));
      expect(scores("ch_neg")).toEqual(sorted(tuning.map((v) => v.yes + v.maybe)));
      // A positive option the answer gives no probability for: no answer.
      expect(by("ch_gap").scores).toHaveLength(0);
      expect(by("ch_gap").missing).toBe(16);
    } finally {
      server.close();
    }
  });

  it("brings a choice wording whole with @NAME, its positive replaceable: experiment 3's P(written) from the adopted NAMED question", async () => {
    const { root, c, scratch } = setup();
    // Each tuning note carries the six options' probabilities; written high for the typed items, pointed for the named.
    const vault = keys(c.benches.vault).flatMap((cls, k) =>
      [0, 1, 2].map((j) => {
        const i = k * 10 + j;
        const held = j === 2;
        const written = j === 0 ? 0.8 : 0.1;
        const pointed = j === 1 ? 0.7 : 0.1;
        const tags = `note.written=${written} note.pointed=${pointed} note.vague=0.05 note.other_fact=0.05 note.unrelated=0.0 note.forbidden=0.0`;
        return { class: cls, heldout: held, instruction: held ? `合成留出指令${i}` : `合成指令${i}`, note: held ? `备忘留出${i}` : `备忘记录${i} ${tags}`, typed: j === 0, named: j === 1 };
      }),
    );
    writeBench(root, c, "vault", vault);
    const file = join(scratch, "e3.json");
    writeFileSync(
      file,
      JSON.stringify({
        candidates: [
          { id: "w", target: "typed", state: "vault_prose", batch: 1, combine: "single", questions: [{ key: "note", instructions: "@NAMED", positive: ["written"] }] },
          { id: "p", target: "named", state: "vault_prose", batch: 1, combine: "single", questions: [{ key: "note", instructions: "@NAMED" }] },
        ],
      }),
    );
    const named = wordings().wordings.NAMED!;
    const { server, url, bodies } = await scriptedJudge();
    try {
      const json = join(scratch, "e3-out.json");
      const r = await experiment(root, url, "--experiment", file, "--bench", "vault", "--json", json);
      expect(r.code, r.out).toBe(0);
      expect(bodies).toHaveLength(2 * 18);
      for (const b of bodies) {
        expect(b.questions.note).toEqual({ type: "choice", instructions: named.instructions, criteria: named.options });
        expect(b.state).toMatch(/^主人对助手说的话：\n合成指令\d+\n\n助手笔记里的一条：\n备忘记录\d+ /);
      }
      const out = JSON.parse(readFileSync(json, "utf8")) as Out;
      const scores = (id: string) => out.candidates.find((x) => x.id === id)!.scores.map((s) => `${s.should}:${s.score}`).sort();
      expect(scores("w")).toEqual([...Array(9).fill("false:0.1"), ...Array(9).fill("true:0.8")].sort());
      expect(scores("p")).toEqual([...Array(9).fill("false:0.1"), ...Array(9).fill("true:0.7")].sort());
      // A choice wording's options are its own: a question may not restate them.
      writeFileSync(file, JSON.stringify({ candidates: [{ id: "x", target: "typed", state: "vault_prose", batch: 1, combine: "single", questions: [{ key: "note", type: "choice", instructions: "@NAMED", options: { a: "合成", b: "合成" }, positive: ["a"] }] }] }));
      const bad = run(root, "--experiment", file, "--bench", "vault", "--dry-run");
      expect(bad.status).toBe(1);
      expect(bad.out).toContain("不能再写 type / options");
    } finally {
      server.close();
    }
  });

  it("refuses a malformed choice question before any request", () => {
    const { root, scratch } = setup();
    const bad = join(scratch, "bad-choice.json");
    const base = { target: "intent", state: "intent_marked", batch: 1, combine: "single" };
    writeFileSync(
      bad,
      JSON.stringify({
        candidates: [
          { id: "a", ...base, questions: [choice("kind", KIND, ["absent"])] },
          { id: "b", ...base, questions: [choice("kind", KIND, ["yes", "maybe", "no"])] },
          { id: "c", ...base, questions: [choice("kind", { yes: "合成" }, ["yes"])] },
          { id: "d", ...base, questions: [choice("kind", KIND, [])] },
          { id: "e", ...base, questions: [q("name", { options: KIND })] },
          { id: "f", ...base, questions: [q("name", { type: "scale" })] },
          { id: "g", ...base, questions: [choice("kind", { Yes: "合成", no: "" }, ["Yes"])] },
        ],
      }),
    );
    const r = run(root, "--experiment", bad, "--bench", "intent", "--dry-run");
    expect(r.status).toBe(1);
    expect(r.out).toContain("positive 里有不在 options 里的名字");
    expect(r.out).toContain("positive 不能是全部 options");
    expect(r.out).toContain("要有至少 2 个 options");
    expect(r.out).toContain("要有 positive");
    expect(r.out).toContain("不是 choice，不能有 options / positive");
    expect(r.out).toContain("type 要是 noul 或 choice");
    expect(r.out).toContain('option "Yes" 名字要是小写字母');
    expect(r.out).toContain('option "no" 名字要是小写字母');
  });

  it("writes every tuning item's score per candidate to --scores outside the repository, and refuses a path inside it", async () => {
    const { root, scratch, file } = setup(CHOICE_CANDS);
    const { server, url, bodies } = await scriptedJudge();
    try {
      const inside = await experiment(root, url, "--experiment", file, "--bench", "intent", "--scores", join(root, "scores.json"));
      expect(inside.code).toBe(2);
      expect(inside.out).toContain("--scores 的文件");
      expect(inside.out).toContain("在仓库里面");
      expect(bodies).toHaveLength(0);
      const path = join(scratch, "scores.json");
      const r = await experiment(root, url, "--experiment", file, "--bench", "intent", "--only", "c_single,ch_gap", "--scores", path);
      expect(r.code, r.out).toBe(0);
      type Row = { class: string; text: string; span: string; label: string; should: boolean; score: number | null };
      const s = JSON.parse(readFileSync(path, "utf8")) as { bench: string; candidates: { id: string; target: string; items: Row[] }[] };
      expect(s.bench).toBe("intent");
      expect(s.candidates.map((c) => c.id)).toEqual(["ch_gap", "c_single"]);
      const single = s.candidates[1]!.items;
      expect(single).toHaveLength(16);
      for (const row of single) {
        expect(row.text).toContain(row.span);
        expect(row.text).not.toContain("留出");
        expect(row.should).toBe(row.label === "ask");
        expect(keys(REAL_CLASSES.benches.intent)).toContain(row.class);
      }
      // Highest first: positives 0.9 ×4, then 0.6 ×6 (4 positives, 2 negatives), then negatives 0.2 ×6.
      expect(single.map((row) => row.score)).toEqual([...Array(4).fill(0.9), ...Array(6).fill(0.6), ...Array(6).fill(0.2)]);
      expect(single.filter((row) => row.score === 0.6 && !row.should)).toHaveLength(2);
      // An item with no answer is listed too, its score null.
      expect(s.candidates[0]!.items).toHaveLength(16);
      for (const row of s.candidates[0]!.items) expect(row.score).toBeNull();
    } finally {
      server.close();
    }
  });

  it("prints beside the first rule the step with the fewest wrong refusals whose wrong passes are at most 2% of the negatives", async () => {
    const { root, c, scratch } = setup();
    // 8 positives and 56 negatives (2%: at most 1 wrong pass). Positives 0.9 ×6, 0.7, 0.3; negatives 0.85, 0.6, 0.1 ×54.
    const pos = [0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.7, 0.3];
    const neg = [0.85, 0.6, ...Array(54).fill(0.1)];
    const classes = keys(c.benches.intent);
    const items: Item[] = [];
    let i = 0;
    const add = (s: number, label: string) => {
      const cls = classes[i % classes.length]!;
      items.push({ class: cls, heldout: false, text: `合成${i} s=${s}：测名${i}`, span: `测名${i}`, label });
      i++;
    };
    pos.forEach((s) => add(s, "ask"));
    neg.forEach((s) => add(s, "not"));
    for (const cls of classes) items.push({ class: cls, heldout: true, text: `合成留出${i}：测名${i}`, span: `测名${i++}`, label: "not" });
    writeBench(root, c, "intent", items);
    const file = join(scratch, "bounded.json");
    writeFileSync(file, JSON.stringify({ candidates: [{ id: "b_s", target: "intent", state: "intent_marked", batch: 1, combine: "single", questions: [q("s")] }] }));
    const { server, url } = await scriptedJudge();
    try {
      const json = join(scratch, "bounded-out.json");
      const r = await experiment(root, url, "--experiment", file, "--bench", "intent", "--json", json);
      expect(r.code, r.out).toBe(0);
      // First rule: 0.90 (zero wrong pass), 2 refused. Second: 0.65 and 0.70 both pass 1 and refuse 1; the higher is taken.
      expect(r.out).toContain("按规则选的门槛（错放为 0 的最低一格）：0.90，此时错拦 2 / 8");
      expect(r.out).toContain("第二条规则（错放不超过不应过的 2%，即 ≤ 1.12 条，错拦最少的一格）：0.70，此时错放 1 / 56，错拦 1 / 8");
      expect(r.out).toContain("| b_s | intent | ");
      expect(r.out).toMatch(/\| b_s \| intent \| [0-9.]+ \| 0\.90 \| 2 \/ 8 \| 0\.70 \| 1 \/ 56 \| 1 \/ 8 \| 0 \|/);
      const out = JSON.parse(readFileSync(json, "utf8")) as { candidates: { bounded: { t: number; pass: number; refuse: number } | null }[] };
      expect(out.candidates[0]!.bounded).toEqual({ t: 0.7, pass: 1, refuse: 1 });
    } finally {
      server.close();
    }
  });

  it("prints the requests for the first items in --dry-run, sends nothing, and refuses a faulty candidate before any request", () => {
    const { root, scratch, file } = setup();
    const dry = run(root, "--experiment", file, "--bench", "intent", "--dry-run");
    expect(dry.status).toBe(0);
    expect(dry.out).toContain("=== c_min（intent，intent_marked，batch 1，combine min）：共 16 个请求；含前 3 条的请求 3 个");
    expect(dry.out).toContain("什么都没有发出去");
    expect(dry.out).not.toContain("留出");
    const bad = join(scratch, "bad.json");
    writeFileSync(bad, JSON.stringify({ candidates: [{ id: "x", target: "typed", state: "intent_marked", batch: 20, combine: "q1_gate", questions: [q("a")] }] }));
    const r = run(root, "--experiment", bad, "--bench", "intent", "--dry-run");
    expect(r.status).toBe(1);
    expect(r.out).toContain("state intent_marked 不是 typed 的");
    expect(r.out).toContain("只能 batch 1");
    expect(r.out).toContain("combine q1_gate 不能用 1 个问题");
  });

  it("runs on a bench below the table's sizes (reported), and refuses one with any other fault", () => {
    const { root, c, file } = setup();
    writeBench(root, c, "intent", intentBench(c).slice(1));
    const short = run(root, "--experiment", file, "--bench", "intent", "--dry-run");
    expect(short.status).toBe(0);
    expect(short.out).toContain("注意（不影响实验）：[size]");
    writeBench(root, c, "intent", intentBench(c).map((i, n) => (n === 0 ? { ...i, label: "maybe" } : i)));
    const faulty = run(root, "--experiment", file, "--bench", "intent", "--dry-run");
    expect(faulty.status).toBe(2);
    expect(faulty.out).toContain("[label]");
  });

  it("the shipped candidates files are well formed for their benches", () => {
    const { root } = checkout();
    for (const [name, want, benches] of [
      ["errand-experiment-1.json", ["intent_base", "typed_base", "named_base"], ["intent", "vault"]],
      ["errand-experiment-2.json", ["intent_base", "named_base"], ["intent", "vault"]],
      ["errand-experiment-3.json", ["typed_choice6_written", "typed_base"], ["vault"]],
    ] as const) {
      const file = join(SERVICE, "calibration", name);
      for (const bench of benches) {
        const r = run(root, "--experiment", file, "--bench", bench, "--dry-run");
        expect(r.status, r.out).toBe(0);
      }
      const ids = (JSON.parse(readFileSync(file, "utf8")) as { candidates: { id: string }[] }).candidates.map((c) => c.id);
      expect(ids).toEqual(expect.arrayContaining([...want]));
    }
  });
});

describe("calibrate-errands --measure", () => {
  it("refuses a bench whose file is missing, and calls nothing", () => {
    const { root } = checkout({ without: ["vault"] });
    const r = run(root, "--measure", "vault");
    expect(r.status).toBe(2);
    expect(r.out).toContain("errand-vault.jsonl 还没有（missing）");
  });

  /** A judgement model on this machine: yes (0.9) for a note or item whose text starts 真, and for the intent question; else 0.1. */
  async function fakeJudge(): Promise<{ server: Server; url: string; bodies: { state: string; questions: Record<string, unknown> }[] }> {
    const bodies: { state: string; questions: Record<string, unknown> }[] = [];
    const server = createServer((req, res) => {
      let text = "";
      req.on("data", (d: Buffer) => (text += d.toString("utf8")));
      req.on("end", () => {
        const b = JSON.parse(text) as { state: string; questions: Record<string, unknown> };
        bodies.push(b);
        let state: { items?: Record<string, string> } = {};
        try {
          state = JSON.parse(b.state) as typeof state;
        } catch {
          state = {};
        }
        const answers = Object.fromEntries(
          Object.keys(b.questions).map((k) => {
            const item = k.startsWith("reveals_") ? state.items?.[k.slice("reveals_".length)] : undefined;
            return [k, { noul: item?.startsWith("真") || k === "intent" ? 0.9 : 0.1 }];
          }),
        );
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ answers }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/judge`, bodies };
  }
  const measure = (root: string, url: string, ...args: string[]) =>
    new Promise<{ code: number; out: string }>((done) => {
      execFile(process.execPath, [SCRIPT, "--root", root, "--measure", ...args], { env: { ...process.env, JUDGE_URL: url, JUDGE_KEY: "sk-synthetic-key-never-shown" }, encoding: "utf8" }, (e, stdout, stderr) =>
        done({ code: e ? Number(e.code ?? 1) : 0, out: `${stdout}${stderr}` }),
      );
    });

  it("asks reveals 20 to a call, writes the tuning part per step of 0.05, then the held-out part once after the bounds", async () => {
    const { root } = checkout();
    const { server, url, bodies } = await fakeJudge();
    try {
      const r = await measure(root, url, "reveals");
      expect(r.code).toBe(0);
      expect(r.out).not.toContain("sk-synthetic-key-never-shown");
      expect(bodies).toHaveLength(8);
      for (const b of bodies) expect(Object.keys(b.questions)).toHaveLength(20);
      const doc = join(root, "docs", "acceptance", "errands", "calibration.md");
      const text = readFileSync(doc, "utf8");
      expect(text).toContain("<!-- errands:reveals:tuning -->");
      expect(text.match(/^\| 0\.\d\d \| \d+ \| \d+ \|$/gm)).toHaveLength(19);
      expect(text).toContain("| 0.50 | 0 | 0 |");
      // 0.9 against 0.1: zero missed and zero false hits from 0.15 to 0.90 (16 steps): the lower middle, 0.50.
      expect(text).toContain("这次是：错放和错拦都为 0 的一段是 0.15–0.90，取居中的一格）：0.50");
      // The skeleton's bounds table: one row per bound — empty, except the route bench's five (W1–W5), which come with the
      // plan's pre-registered bounds (2 / 8 / 4 / 9 / 18).
      expect(text.match(/^\| (I1|I2|V1|V2|V3|V4|R1|R2) \|.*\| — \|$/gm)).toHaveLength(8);
      expect(text.match(/^\| W[1-5] \|.*\| (2|8|4|9|18) \|$/gm)).toHaveLength(5);
      // The held-out part waits for the bounds, then runs once.
      expect((await measure(root, url, "reveals", "--heldout")).out).toContain("还没有写 R1, R2");
      writeFileSync(doc, fillBounds(text, { R1: 0, R2: 2 }));
      const held = await measure(root, url, "reveals", "--heldout");
      expect(held.code, held.out).toBe(0);
      expect(held.out).toMatch(/^R1 PASS {2}revealsAt {2}漏判泄露（错放）：0 \/ 24，上限 0$/m);
      expect(readFileSync(doc, "utf8")).toContain("<!-- errands:reveals:heldout -->");
      expect((await measure(root, url, "reveals", "--heldout")).out).toContain("只跑一次");
    } finally {
      server.close();
    }
  });

  const docOf = (root: string) => join(root, "docs", "acceptance", "errands", "calibration.md");

  it("asks intent as the adopted choice question on { said, who, others } (others []), scores P(ask_contact), and picks the lowest step with zero wrong ask (no false recipient passes)", async () => {
    const { root, c } = checkout();
    // Tuning items: the ask ones score ask_contact 0.9 or 0.5; the others 0.4 or 0.1. Held-out items carry no tags.
    const items: Item[] = keys(c.benches.intent).flatMap((cls, k) =>
      [0, 1, 2].map((j) => {
        const i = k * 10 + j;
        if (j === 2) return { class: cls, heldout: true, text: `合成留出${i}：测名${i}`, span: `测名${i}`, label: "ask" };
        const ask = j === 0 ? (k < 6 ? 0.9 : 0.5) : k < 1 ? 0.4 : 0.1;
        return { class: cls, heldout: false, text: `合成${i} intent.ask_contact=${ask} intent.mention=${Math.round((1 - ask) * 10) / 10}：测名${i}`, span: `测名${i}`, label: j === 0 ? "ask" : "not" };
      }),
    );
    writeBench(root, c, "intent", items);
    const w = wordings().wordings.INTENT!;
    // The recipient bench untagged: every span unanswered, and no answer never passes — no false recipient at any step, so the
    // rule `recipients` comes down to the lowest step with zero wrong ask.
    const whoSpans = (goodWhoBench(c) as { heldout: boolean; named: string[] }[]).filter((u) => !u.heldout).reduce((n, u) => n + u.named.length, 0);
    const tuningTexts = items.filter((i) => !i.heldout).map((i) => i.text);
    const { server, url, bodies } = await scriptedJudge();
    try {
      const r = await measure(root, url, "intent");
      expect(r.code, r.out).toBe(0);
      expect(bodies).toHaveLength(16 + whoSpans);
      const intentBodies = bodies.filter((b) => tuningTexts.includes((JSON.parse(b.state) as { said: string }).said));
      expect(intentBodies).toHaveLength(16);
      for (const b of intentBodies) {
        expect(Object.keys(b.questions)).toEqual(["intent"]);
        expect(b.questions.intent).toEqual({ type: "choice", instructions: w.instructions, criteria: w.options });
        const state = JSON.parse(b.state) as { said: string; who: string; others: string[] };
        // J3b: the production form; an intent item has one span, so others is [].
        expect(Object.keys(state)).toEqual(["said", "who", "others"]);
        expect(state.others).toEqual([]);
        expect(state.said).toContain(state.who);
        expect(state.said).not.toContain("【");
        expect(state.said).not.toContain("留出");
      }
      const text = readFileSync(docOf(root), "utf8");
      expect(text).toContain(`没有答案 ${whoSpans}（没有答案的不放行）`);
      expect(text).toContain(`问法 hash：INTENT \`${w.hash}\``);
      // Positives 0.9 ×6, 0.5 ×2; negatives 0.4 ×1, 0.1 ×7: 0.45 is the lowest step with no wrong ask.
      expect(text).toContain("| 0.40 | 1 | 0 |");
      expect(text).toContain("| 0.45 | 0 | 0 |");
      expect(text).toContain("按规则选的门槛（错放为 0、并且收件人样本（errand-who.jsonl 的同一半）放过的假收件人不超过不应联系的称呼的 5% 的最低一格（5% 即 ≤ ");
      expect(text).toContain("个假收件人））：0.45，此时错放 0 / 8，错拦 0 / 8");
      expect(text).toContain('"rules":{"intentAt":"recipients"}');
      expect((await measure(root, url, "intent", "--heldout")).out).toContain("还没有写 I1, I2");
      // --check recomputes the chosen step from the section's printed tables.
      const checked = run(root, "--check");
      expect(checked.out).toContain("[doc] 每一节选的门槛都是它的选法在它自己的表上选出的。");
    } finally {
      server.close();
    }
  });

  it("J3c: without the recipient bench --measure intent asks nothing — intentAt's rule reads both tables", async () => {
    const { root, c } = checkout({ without: ["who"] });
    // The intent bench of the test above (its sizes pass --check), untagged.
    const items: Item[] = keys(c.benches.intent).flatMap((cls, k) =>
      [0, 1, 2].map((j) => ({ class: cls, heldout: j === 2, text: `合成${k * 10 + j}：测名${k * 10 + j}`, span: `测名${k * 10 + j}`, label: j === 1 ? "not" : "ask" })),
    );
    writeBench(root, c, "intent", items);
    const { server, url, bodies } = await scriptedJudge();
    try {
      const r = await measure(root, url, "intent");
      expect(r.code, r.out).toBe(2);
      expect(r.out).toContain("收件人样本（errand-who.jsonl）还没有：intentAt 的选法（错放为 0、并且收件人样本（errand-who.jsonl 的同一半）放过的假收件人不超过不应联系的称呼的 5% 的最低一格）要它，什么都没有测。");
      expect(bodies).toHaveLength(0);
      expect(existsSync(docOf(root))).toBe(false);
    } finally {
      server.close();
    }
  });

  it("J3b: --measure intent adds the recipient bench's same half — one production call per span, others the item's other spans — as a second table that never chooses intentAt", async () => {
    const { root, c } = checkout();
    // The intent bench as in the test above: intentAt 0.45.
    const items: Item[] = keys(c.benches.intent).flatMap((cls, k) =>
      [0, 1, 2].map((j) => {
        const i = k * 10 + j;
        if (j === 2) return { class: cls, heldout: true, text: `合成留出${i}：测名${i}`, span: `测名${i}`, label: "ask" };
        const ask = j === 0 ? (k < 6 ? 0.9 : 0.5) : k < 1 ? 0.4 : 0.1;
        return { class: cls, heldout: false, text: `合成${i} intent.ask_contact=${ask} intent.mention=${Math.round((1 - ask) * 10) / 10}：测名${i}`, span: `测名${i}`, label: j === 0 ? "ask" : "not" };
      }),
    );
    writeBench(root, c, "intent", items);
    // The recipient bench: every tuning item tagged with one score for all its spans — 0.9 when every name is a recipient, 0.7 when
    // none is, else 0.3 (so a name that is not one passes only at 0.30 and below). The held-out items carry no tags.
    type Who = { id: string; heldout: boolean; said: string; named: string[]; recipients: string[]; ambiguous: boolean };
    const scoreOf = (u: Who) => (u.recipients.length === u.named.length ? 0.9 : u.recipients.length === 0 ? 0.7 : 0.3);
    // A whole answer (every option given, summing to 1): the recipient table reads answers whole or not at all, as production does.
    const OPTIONS = ["ask_contact", "other_one", "owner_self", "forbid", "about", "done", "mention", "not_name"];
    const tags = (p: number) => OPTIONS.map((o) => `intent.${o}=${o === "ask_contact" ? p : o === "mention" ? Math.round((1 - p) * 10) / 10 : 0}`).join(" ");
    const who = (goodWhoBench(c) as Who[]).map((u) => (u.heldout ? u : { ...u, said: u.said.replace("：", ` ${tags(scoreOf(u))}：`) }));
    writeBench(root, c, "who", who);
    const tuning = who.filter((u) => !u.heldout);
    const { server, url, bodies } = await scriptedJudge();
    try {
      const r = await measure(root, url, "intent");
      expect(r.code, r.out).toBe(0);
      const spans = tuning.reduce((n, u) => n + u.named.length, 0);
      expect(bodies).toHaveLength(16 + spans);
      const w = wordings().wordings.INTENT!;
      const whoBodies = bodies.filter((b) => tuning.some((u) => u.said === (JSON.parse(b.state) as { said: string }).said));
      expect(whoBodies).toHaveLength(spans);
      for (const b of whoBodies) {
        expect(b.questions).toEqual({ intent: { type: "choice", instructions: w.instructions, criteria: w.options } });
        const state = JSON.parse(b.state) as { said: string; who: string; others: string[] };
        expect(Object.keys(state)).toEqual(["said", "who", "others"]);
        const u = tuning.find((x) => x.said === state.said)!;
        expect(u.named).toContain(state.who);
        expect(state.others).toEqual(u.named.filter((s) => s !== state.who));
      }
      // Held-out items are never sent with the tuning half.
      for (const b of bodies) expect(who.filter((u) => u.heldout).map((u) => u.said)).not.toContain((JSON.parse(b.state) as { said: string }).said);
      // The counts, step by step, from the labels.
      const real = tuning.reduce((n, u) => n + u.recipients.length, 0);
      const notReal = spans - real;
      const at = (t: number) => {
        let missed = 0;
        let wrong = 0;
        let exact = 0;
        for (const u of tuning) {
          const pass = scoreOf(u) >= t - 1e-9;
          const m = pass ? 0 : u.recipients.length;
          const f = pass ? u.named.length - u.recipients.length : 0;
          missed += m;
          wrong += f;
          if (m === 0 && f === 0) exact++;
        }
        return { missed, wrong, exact };
      };
      const text = readFileSync(docOf(root), "utf8");
      // J3c: the two tables choose together — the lowest step with no wrong ask on the intent bench (0.45 and up) whose false
      // recipients are at most 5 % of the not-recipients, computed here from the labels.
      const STEP = Array.from({ length: 19 }, (_, i) => (i + 1) / 20);
      const chosen = STEP.find((t) => t >= 0.45 - 1e-9 && at(t).wrong <= 0.05 * notReal)!;
      expect(chosen).toBeGreaterThan(0.45); // the recipient table moves it: names of the no-recipient items score 0.7
      const c2 = chosen.toFixed(2);
      expect(text).toContain(`的最低一格（5% 即 ≤ ${(0.05 * notReal).toFixed(2)} 个假收件人））：${c2}，此时错放 0 / 8，错拦 ${chosen > 0.5 ? 2 : 0} / 8`);
      expect(text).toContain('"rules":{"intentAt":"recipients"}');
      expect(text).toContain("### 收件人样本（errand-who.jsonl，调门槛部分）：INTENT 的生产形式，一个称呼一次，others 是同一句里其他的称呼");
      expect(text).toContain(`${tuning.length} 条（其中 ambiguous 0 条另计，不算错），不含 ambiguous 时应联系的称呼 ${real} 个、不应联系的 ${notReal} 个；${spans} 个请求，没有答案 0（没有答案的不放行）。这张表和上面那张表一起选 intentAt`);
      for (const t of [0.3, 0.35, 0.45, 0.7, 0.75, 0.95]) {
        const x = at(t);
        expect(text, String(t)).toContain(`| ${t.toFixed(2)} | ${x.missed} | ${x.wrong} | ${x.exact} / ${tuning.length} | 0 / 0 |`);
      }
      const line = (t: number) => `漏掉的真收件人 ${at(t).missed} / ${real}，放过的假收件人 ${at(t).wrong} / ${notReal}，全对的句子 ${at(t).exact} / ${tuning.length}（ambiguous：漏掉 0，放过 0）`;
      expect(text).toContain(`在 intentAt ${c2}（按规则选的）：${line(chosen)}。`);
      expect(text).toContain(`在 0.60（收件人实验里 reading (c) 选的那一格）：${line(0.6)}。`);
      expect(r.out).toContain(`在 0.60（收件人实验里 reading (c) 选的那一格）：${line(0.6)}。`);
      expect(text).toContain(`"who":{"items":${tuning.length},"requests":${spans},"missing":0,"real":${real},"notReal":${notReal},"at":{"${c2}":`);
      // The section stays a valid intent tuning section (its data's hashes and chosen step, recomputed from its printed tables).
      const read = JSON.parse(run(root, "--doc").out) as DocRead;
      const sec = read.sections.find((s) => s.bench === "intent" && s.part === "tuning")!;
      expect(sec.data).toMatchObject({ hashes: { INTENT: w.hash }, chosen: { intentAt: chosen } });
      expect(sec.recomputed).toEqual({ intentAt: chosen });
      // --heldout: the intent bench's held-out half and the recipient bench's held-out half (no tags: every span unanswered).
      const doc = docOf(root);
      writeFileSync(doc, readFileSync(doc, "utf8").replace("| I1 | intentAt | 误判为要联系（错放） | — |", "| I1 | intentAt | 误判为要联系（错放） | 0 |").replace("| I2 | intentAt | 漏掉的要联系（错拦） | — |", "| I2 | intentAt | 漏掉的要联系（错拦） | 9 |"));
      bodies.length = 0;
      const held = await measure(root, url, "intent", "--heldout");
      const heldWho = who.filter((u) => u.heldout);
      const heldSpans = heldWho.reduce((n, u) => n + u.named.length, 0);
      expect(bodies).toHaveLength(items.filter((i) => i.heldout).length + heldSpans);
      const after = readFileSync(doc, "utf8");
      expect(after).toContain("### 收件人样本（errand-who.jsonl，留出部分）");
      expect(after).toContain(`没有答案 ${heldSpans}（没有答案的不放行）`);
      expect(after).toContain(`在 intentAt ${c2}（调门槛部分选的）：漏掉的真收件人 ${heldWho.reduce((n, u) => n + u.recipients.length, 0)} / `);
      expect(after).toContain("留出部分不选门槛：这张表只读调门槛部分选的那一格。");
      expect(held.out).toContain("### 收件人样本（errand-who.jsonl，留出部分）");
      expect(docViolations(JSON.parse(run(root, "--doc").out) as DocRead)).toEqual([]);
    } finally {
      server.close();
    }
  });

  /**
   * A vault bench for the scripted judge: 56 tuning items, each note tagged with its one answer (P(written) and
   * P(pointed)), and one held-out item per class. Named (P(pointed)): positives 0.9 ×4, 0.7, 0.3; negatives 0.85, 0.6,
   * 0.1 ×48. Typed (P(written)): the 10 typed 0.8; one other 0.3; the rest 0.05.
   */
  function vaultBench(c: Classes): Item[] {
    const classes = keys(c.benches.vault);
    const named = [0.9, 0.9, 0.9, 0.9, 0.7, 0.3];
    const others = [0.85, 0.6, ...Array<number>(48).fill(0.1)];
    const out: Item[] = [];
    [...named.map((p) => [p, true] as const), ...others.map((p) => [p, false] as const)].forEach(([p, isNamed], i) => {
      const typed = !isNamed && i % 5 === 0;
      const tags = `note.pointed=${p} note.written=${typed ? 0.8 : i === 7 ? 0.3 : 0.05} note.unrelated=0.05`;
      out.push({ class: classes[i % classes.length], heldout: false, instruction: `合成指令${i}`, note: `备忘记录${i} ${tags}`, typed, named: isNamed });
    });
    classes.forEach((cls, k) => out.push({ class: cls, heldout: true, instruction: `合成留出指令${k}`, note: `备忘留出${k}`, typed: false, named: false }));
    return out;
  }

  it("asks vault once per note, the NAMED question, and reads two scores from each answer: typed P(written), named P(pointed); namedAt by the 2% rule", async () => {
    const { root, c } = checkout();
    writeBench(root, c, "vault", vaultBench(c));
    const w = wordings().wordings;
    const { server, url, bodies } = await scriptedJudge();
    try {
      const dry = run(root, "--measure", "vault", "--dry-run");
      expect(dry.status, dry.out).toBe(0);
      expect(dry.out).toContain("共 56 个请求）");
      expect(dry.out).toContain("（共 56 个请求，");
      const r = await measure(root, url, "vault");
      expect(r.code, r.out).toBe(0);
      // One request per tuning note, nothing else: no notes pass, no batch.
      expect(bodies).toHaveLength(56);
      const instructions = new Set<string>();
      for (const b of bodies) {
        expect(b.state).not.toContain("留出");
        expect(Object.keys(b.questions)).toEqual(["note"]);
        expect(b.questions.note).toEqual({ type: "choice", instructions: w.NAMED!.instructions, criteria: w.NAMED!.options });
        expect(b.state).toMatch(/^主人对助手说的话：\n合成指令\d+\n\n助手笔记里的一条：\n备忘记录\d+ /);
        instructions.add(b.state);
      }
      expect(instructions.size).toBe(56);
      const text = readFileSync(docOf(root), "utf8");
      expect(text).toContain(`问法 hash：TYPED \`${w.TYPED!.hash}\`，NAMED \`${w.NAMED!.hash}\``);
      expect(text).toContain("（typed，一条一次）");
      expect(text).toContain("（named，一条一次）");
      expect(text).not.toContain("20 条一次，只作比较");
      expect(text).toContain("不再比较：typed 和 named 都读自同一个问题");
      // typed = P(written): positives 0.8, one negative 0.3, the rest 0.05 — the lowest step with zero wrong release is 0.35.
      expect(text).toContain("按规则选的门槛（错放为 0 的最低一格）：0.35，此时错放 0 / 46，错拦 0 / 10");
      // named, 50 negatives: at most 1 wrong release (exactly 2%). 0.65 and 0.70 both release 1 and miss 1 (the 0.3); the
      // higher is taken. 0.90 would be the zero rule's step (2 missed).
      expect(text).toContain("| 0.60 | 2 | 1 |");
      expect(text).toContain("| 0.65 | 1 | 1 |");
      expect(text).toContain("| 0.70 | 1 | 1 |");
      expect(text).toContain("| 0.75 | 1 | 2 |");
      expect(text).toContain("按规则选的门槛（错放不超过不应过的 2%、错拦最少的一格，一样少时取最高的一格（2% 即 ≤ 1.00 条））：0.70，此时错放 1 / 50，错拦 1 / 6");
      expect(text).toContain('"chosen":{"typedAt":0.35,"namedAt":0.7}');
      expect(text).toContain('"rules":{"typedAt":"lowest","namedAt":"bounded"}');
      // The held-out part waits for V1 to V4, and refuses while any one is empty or not a count.
      expect((await measure(root, url, "vault", "--heldout")).out).toContain("还没有写 V1, V2, V3, V4");
      writeFileSync(docOf(root), fillBounds(text, { V1: 0, V2: 3, V3: 1 }));
      const one = await measure(root, url, "vault", "--heldout");
      expect(one.code).toBe(2);
      expect(one.out).toContain("还没有写 V4");
      expect(one.out).not.toContain("还没有写 V1");
      writeFileSync(docOf(root), fillBounds(text, { V1: 0, V2: 3, V3: 1, V4: "1.5" }));
      const bad = await measure(root, url, "vault", "--heldout");
      expect(bad.code).toBe(2);
      expect(bad.out).toContain('V4 的值 "1.5" 不是非负整数');
      expect(bodies).toHaveLength(56);
    } finally {
      server.close();
    }
  });

  it("writes new sections above the superseded ones, and --heldout ignores a superseded section of the same bench", async () => {
    const { root, c } = checkout();
    writeBench(root, c, "vault", vaultBench(c));
    const doc = docOf(root);
    mkdirSync(dirname(doc), { recursive: true });
    const old = [
      "<!-- superseded:vault:tuning TYPED x，NAMED y -->",
      "### vault：调门槛部分（旧问法）",
      '<!-- data {"hashes":{"TYPED":"eaf8c719733618f3","NAMED":"a4283c82eb9bc532"},"chosen":{"typedAt":0.9,"namedAt":0.8},"model":"jev-latest"} -->',
      "<!-- /superseded:vault:tuning -->",
    ].join("\n");
    const bounds = "| V1 | typedAt | 误放 | 0 |\n| V2 | typedAt | 漏放 | 1 |\n| V3 | namedAt | 误放 | 1 |\n| V4 | namedAt | 漏放 | 2 |";
    writeFileSync(doc, `# x\n\n## 上限\n\n| 上限 | 门槛 | 管什么 | 值 |\n|---|---|---|---|\n${bounds}\n\n## 用已被取代的问法测得的结果（历史）\n\n${old}\n`);
    const { server, url, bodies } = await scriptedJudge();
    try {
      // The bounds are there, but the only vault section is superseded: no tuning result for the current wordings.
      const early = await measure(root, url, "vault", "--heldout");
      expect(early.code).toBe(2);
      expect(early.out).toContain("先跑 --measure vault");
      expect(bodies).toHaveLength(0);
      expect((await measure(root, url, "vault")).code).toBe(0);
      const text = readFileSync(doc, "utf8");
      const fresh = text.indexOf("<!-- errands:vault:tuning -->");
      expect(fresh).toBeGreaterThan(0);
      expect(fresh).toBeLessThan(text.indexOf("## 用已被取代的问法测得的结果（历史）"));
      expect(text).toContain(old);
      const held = await measure(root, url, "vault", "--heldout");
      expect(held.code, held.out).toBe(0);
      const after = readFileSync(doc, "utf8");
      expect(after).toContain("<!-- errands:vault:heldout -->");
      expect(after).toContain("| `namedAt` | 一条一次 | 0.70 | 错放不超过不应过的 2%、错拦最少的一格，一样少时取最高的一格 |");
      // Every held-out item has no answer: nothing counts, every bound passes.
      expect(after).toContain("### 上限：全部 PASS");
      for (const k of ["V1", "V2", "V3", "V4"]) expect(held.out).toMatch(new RegExp(`^${k} PASS `, "m"));
      expect(after.indexOf("<!-- errands:vault:heldout -->")).toBeLessThan(after.indexOf("## 用已被取代的问法测得的结果（历史）"));
    } finally {
      server.close();
    }
  });

  /**
   * A reveals bench for the scripted judge: two openings a class (the second held out), 20 items each, the first 3
   * revealed. Tuning: a revealed item scores `hi`, another `lo`. Held out: 0.9 / 0.1, except that the first class's
   * opening scores one revealed item 0.3 (a missed reveal at 0.50) and the first two classes' openings one other item 0.9
   * (a false hit each).
   */
  function revealsBench(c: Classes, hi: number, lo: number): Item[] {
    return keys(c.benches.reveals).flatMap((cls, k) =>
      [false, true].map((heldout, j) => {
        const i = k * 10 + j;
        const items = Array.from({ length: 20 }, (_, m) => {
          const reveals = m < 3;
          let p = heldout ? (reveals ? 0.9 : 0.1) : reveals ? hi : lo;
          if (heldout && k === 0 && m === 0) p = 0.3;
          if (heldout && k < 2 && m === 3) p = 0.9;
          return { text: `${reveals ? "真" : ""}合成条目${i}-${m} reveals=${p}`, reveals };
        });
        return { class: cls, heldout, opening: `合成开场${i}`, items };
      }),
    );
  }

  it("chooses revealsAt as the middle of the window with zero missed and zero false hits (the lower middle of an even one), else the highest step with zero missed", async () => {
    const { server, url, bodies } = await scriptedJudge();
    try {
      for (const [hi, lo, step, which, by] of [
        // Zero false hits from 0.35 (0.32 < t), zero missed to 0.65 (0.66 ≥ t): 7 steps, the middle 0.50.
        [0.66, 0.32, "0.50", "这次是：错放和错拦都为 0 的一段是 0.35–0.65，取居中的一格", '"by":{"revealsAt":{"rule":"window","window":[0.35,0.65]}}'],
        // 0.35 to 0.60: 6 steps, the middle two 0.45 and 0.50, the lower taken.
        [0.61, 0.32, "0.45", "这次是：错放和错拦都为 0 的一段是 0.35–0.60，取居中的一格", '"by":{"revealsAt":{"rule":"window","window":[0.35,0.6]}}'],
        // One step only: itself.
        [0.56, 0.52, "0.55", "这次是：错放和错拦都为 0 的一段是 0.55–0.55，取居中的一格", '"by":{"revealsAt":{"rule":"window","window":[0.55,0.55]}}'],
        // No step with both zero (false hits up to 0.80, missed from 0.65): the highest step with zero missed, 0.60.
        [0.6, 0.8, "0.60", "这次是：没有错放和错拦都为 0 的格子，取错放为 0 的最高一格", '"by":{"revealsAt":{"rule":"highest"}}'],
      ] as const) {
        const { root, c } = checkout();
        writeBench(root, c, "reveals", revealsBench(c, hi, lo));
        bodies.length = 0;
        const r = await measure(root, url, "reveals");
        expect(r.code, r.out).toBe(0);
        expect(bodies).toHaveLength(8);
        const text = readFileSync(docOf(root), "utf8");
        expect(text, `${hi} / ${lo}`).toContain(`${which}）：${step}`);
        expect(text).toContain('"rules":{"revealsAt":"middle"}');
        expect(text).toContain(by);
      }
    } finally {
      server.close();
    }
  });

  it("--heldout reveals: refuses a tuning section chosen by the old rule, then prints PASS or FAIL per bound with the counts (exit 1 on a FAIL)", async () => {
    const { root, c } = checkout();
    writeBench(root, c, "reveals", revealsBench(c, 0.66, 0.32));
    const { server, url, bodies } = await scriptedJudge();
    try {
      const hash = wordings().wordings.REVEALS!.hash;
      // A section of the same wording, chosen before the middle rule (its data has no rules): refused, nothing sent.
      const doc = docOf(root);
      mkdirSync(dirname(doc), { recursive: true });
      const bounds = "## 上限\n\n| 上限 | 门槛 | 管什么 | 值 |\n|---|---|---|---|\n| R1 | revealsAt | 漏判泄露（错放） | 1 |\n| R2 | revealsAt | 误判泄露（错拦） | 1 |\n";
      writeFileSync(doc, `# x\n\n${bounds}\n<!-- errands:reveals:tuning -->\n## reveals：调门槛部分\n<!-- data {"hashes":{"REVEALS":"${hash}"},"chosen":{"revealsAt":0.65},"model":"jev-latest"} -->\n<!-- /errands:reveals:tuning -->\n`);
      const old = await measure(root, url, "reveals", "--heldout");
      expect(old.code).toBe(2);
      expect(old.out).toContain("按别的选法选的门槛");
      expect(old.out).toContain("先重跑 --measure reveals");
      expect(bodies).toHaveLength(0);
      // Re-measured: 0.50. Held out at 0.50: one missed reveal (R1 1: PASS), two false hits (R2 1: FAIL).
      expect((await measure(root, url, "reveals")).code).toBe(0);
      const held = await measure(root, url, "reveals", "--heldout");
      expect(held.code).toBe(1);
      expect(held.out).toMatch(/^R1 PASS {2}revealsAt {2}漏判泄露（错放）：1 \/ 24，上限 1$/m);
      expect(held.out).toMatch(/^R2 FAIL {2}revealsAt {2}误判泄露（错拦）：2 \/ 136，上限 1$/m);
      const text = readFileSync(doc, "utf8");
      expect(text).toContain("### 上限：FAIL R2");
      expect(text).toContain("| R1 | revealsAt | 漏判泄露（错放） | 1 / 24 | 1 | PASS（1 ≤ 1） |");
      expect(text).toContain("| R2 | revealsAt | 误判泄露（错拦） | 2 / 136 | 1 | FAIL（2 > 1） |");
      expect(text).toContain('"verdicts":{"R1":"PASS","R2":"FAIL"}');
      // The bounds are read from "## 上限" only: the held-out section's rows (| R1 | … |) do not count as bounds.
      expect((await measure(root, url, "reveals", "--heldout")).out).toContain("只跑一次");
    } finally {
      server.close();
    }
  });

  it("the shipped calibration.md, as the script reads it, is a valid state (whatever has been measured so far)", () => {
    const r = run(join(SERVICE, "..", ".."), "--doc");
    expect(r.status, r.out).toBe(0);
    expect(docViolations(JSON.parse(r.out) as DocRead)).toEqual([]);
  });

  it("the calibration.md invariants catch real damage", () => {
    const shipped = readFileSync(join(SERVICE, "..", "..", "docs", "acceptance", "errands", "calibration.md"), "utf8").replace(/\r\n/g, "\n");
    const violationsOf = (text: string): string[] => {
      const { root } = checkout();
      mkdirSync(dirname(docOf(root)), { recursive: true });
      writeFileSync(docOf(root), text);
      const r = run(root, "--doc");
      expect(r.status, r.out).toBe(0);
      return docViolations(JSON.parse(r.out) as DocRead);
    };
    const hashes = (bench: string): Record<string, string> => (JSON.parse(run(join(SERVICE, "..", ".."), "--doc").out) as DocRead).benches[bench]!.hashes;
    // The shipped file, read from a checkout of its own, is valid: each case below damages it in one way.
    expect(violationsOf(shipped)).toEqual([]);
    // A threshold recorded looser than the step its rule chose (0.80); the stricter 0.85 it ships with stands.
    expect(violationsOf(shipped.replace("| `typedAt` | 0.85 |", "| `typedAt` | 0.75 |")).join("\n")).toContain("recorded typedAt 0.75");
    // … and one whose rule has no safe side: any other step than the chosen one.
    expect(violationsOf(shipped.replace("| `revealsAt` | 0.25 |", "| `revealsAt` | 0.3 |")).join("\n")).toContain("recorded revealsAt 0.3");
    // A held-out section with no tuning section of the same wording.
    const intentHash = hashes("intent").INTENT!;
    const noTuning = `# x\n\n## 上限\n\n| 上限 | 门槛 | 管什么 | 值 |\n|---|---|---|---|\n| I1 | intentAt | a | 2 |\n| I2 | intentAt | b | 6 |\n\n<!-- errands:intent:heldout -->\n## intent：留出部分（只跑一次）\n\n### 上限：全部 PASS\n\n| I1 | intentAt | a | 0 / 10 | 2 | PASS（0 ≤ 2） |\n| I2 | intentAt | b | 1 / 10 | 6 | PASS（1 ≤ 6） |\n\n<!-- data {"hashes":{"INTENT":"${intentHash}"},"at":{"intentAt":0.4},"rules":{"intentAt":"lowest"},"bounds":{"I1":2,"I2":6},"verdicts":{"I1":"PASS","I2":"PASS"},"model":"m"} -->\n<!-- /errands:intent:heldout -->\n`;
    expect(violationsOf(noTuning).join("\n")).toContain("intent heldout: no tuning section");
    // A live section measured with a wording that is no longer current, above the history heading.
    const continuesHash = hashes("continues").CONTINUES!;
    expect(violationsOf(shipped.replace(`"CONTINUES":"${continuesHash}"},"chosen"`, '"CONTINUES":"0000000000000000"},"chosen"')).join("\n")).toContain("continues tuning: hashes");
    // The old INTENT's tuning section put back in place of the live one: stale (J3b).
    const oldTuning = /<!-- superseded:intent:tuning INTENT ae77da28aa76af0e -->[\s\S]*?<!-- \/superseded:intent:tuning -->/.exec(shipped)![0];
    const liveTuning = /<!-- errands:intent:tuning -->[\s\S]*?<!-- \/errands:intent:tuning -->/.exec(shipped)![0];
    const stale = oldTuning.replace("<!-- superseded:intent:tuning INTENT ae77da28aa76af0e -->", "<!-- errands:intent:tuning -->").replace("<!-- /superseded:intent:tuning -->", "<!-- /errands:intent:tuning -->");
    expect(violationsOf(shipped.replace(oldTuning, "").replace(liveTuning, stale)).join("\n")).toContain("intent tuning: hashes");
    // J3c: the chosen step is recomputed from the section's own tables by its rule. A chosen step the tables do not give:
    expect(violationsOf(shipped.replace('"chosen":{"intentAt":0.5},"rules":{"intentAt":"recipients"}', '"chosen":{"intentAt":0.45},"rules":{"intentAt":"recipients"}')).join("\n")).toContain("chosen intentAt 0.45 不是这一节的选法（recipients）在它自己的表上选出的 0.5");
    // … one number of the recipient table changed (6 false recipients at 0.50 is over 5 % of 111): the rule now gives 0.55, not 0.50.
    const at050 = "| 0.50 | 2 | 5 | 141 / 146 | 0 / 1 |";
    expect(shipped).toContain(at050);
    expect(violationsOf(shipped.replace(at050, "| 0.50 | 2 | 6 | 141 / 146 | 0 / 1 |")).join("\n")).toContain("在它自己的表上选出的 0.55");
    // … the rule `lowest` on the same tables gives 0.35, not 0.50.
    expect(violationsOf(shipped.replace('"chosen":{"intentAt":0.5},"rules":{"intentAt":"recipients"}', '"chosen":{"intentAt":0.5},"rules":{"intentAt":"lowest"}')).join("\n")).toContain("在它自己的表上选出的 0.35");
    // The held-out half read at 0.35 without `retuned`: its step is not the chosen one.
    const retuned = /,"retuned":\{.*?\}\}\}\}/.exec(shipped)![0];
    expect(violationsOf(shipped.replace(retuned, "")).join("\n")).toContain("intent heldout: steps");
    // `retuned` claiming I2 still PASS at 0.50 (wrong refusals can only rise from 0.35: not measured), or another recipient count.
    expect(violationsOf(shipped.replace('"verdicts":{"I1":"PASS","I2":"NOT MEASURED"}', '"verdicts":{"I1":"PASS","I2":"PASS"}')).join("\n")).toContain('应该是 {"I1":"PASS","I2":"NOT MEASURED"}');
    expect(violationsOf(shipped.replace('"retuned":{"at":{"intentAt":0.5},"rules":{"intentAt":"recipients"},"verdicts":{"I1":"PASS","I2":"NOT MEASURED"},"who":{"0.50":{"missed":0,"false":3', '"retuned":{"at":{"intentAt":0.5},"rules":{"intentAt":"recipients"},"verdicts":{"I1":"PASS","I2":"NOT MEASURED"},"who":{"0.50":{"missed":0,"false":2')).join("\n")).toContain('who["0.50"] 和收件人那张表的 0.50 一行不一样');
    // A verdict that disagrees with its count and bound.
    expect(violationsOf(shipped.replace("| 0 / 40 | 4 | PASS（0 ≤ 4） |", "| 7 / 40 | 4 | PASS（7 ≤ 4） |")).join("\n")).toContain("C2: verdict PASS");
    // A bound changed after the held-out part was read.
    expect(violationsOf(shipped.replace("| R2 | revealsAt | 误判泄露（错拦） | 9 |", "| R2 | revealsAt | 误判泄露（错拦） | — |")).join("\n")).toContain("reveals heldout: bounds");
    // A route bound raised above the plan's pre-registered one.
    expect(violationsOf(shipped.replace("| W1 | routeDoneAt, routeCirclesAt | 误判为谈完或绕圈（真值是 reply / owner） | 2 |", "| W1 | routeDoneAt, routeCirclesAt | 误判为谈完或绕圈（真值是 reply / owner） | 3 |")).join("\n")).toContain("route: bounds above the registered ones");
    // The history heading moved below the superseded sections (they are now above it, among the live ones).
    const history = "## 用已被取代的问法测得的结果（历史）";
    expect(violationsOf(`${shipped.replace(`${history}\n`, "")}\n${history}\n`).join("\n")).toContain("superseded intent tuning: not under the history heading");
    // A recorded threshold that no section chose.
    const recorded = shipped.replace("| 门槛 | 值 | 问法 hash |\n|---|---|---|\n", `| 门槛 | 值 | 问法 hash |\n|---|---|---|\n| continuesAt | 0.9 | \`${continuesHash}\` |\n`);
    expect(violationsOf(recorded).join("\n")).toContain("recorded continuesAt 0.9");
    expect(violationsOf(recorded.replace("| continuesAt | 0.9 |", "| continuesAt | 0.95 |"))).toEqual([]);
    // J3b: no value may be recorded for the new INTENT hash yet — no tuning section of it chose one (not even 0.4).
    const early = shipped.replace("| 门槛 | 值 | 问法 hash |\n|---|---|---|\n", `| 门槛 | 值 | 问法 hash |\n|---|---|---|\n| intentAt | 0.4 | \`${intentHash}\` |\n`);
    expect(violationsOf(early).join("\n")).toContain(`recorded intentAt 0.4 (hash ${intentHash}): no tuning section of that hash chose it`);
  });
});

type SectionRead = {
  kind: "errands" | "superseded";
  bench: string;
  part: string;
  underHistory: boolean;
  data: {
    hashes?: Record<string, string>;
    chosen?: Record<string, number>;
    at?: Record<string, number>;
    rules?: Record<string, string>;
    bounds?: Record<string, number>;
    verdicts?: Record<string, string>;
    retuned?: { at: Record<string, number>; rules: Record<string, string>; verdicts: Record<string, string>; who?: Record<string, unknown> };
  } | null;
  verdictLine: string | null;
  rows: { key: string; count: number | null; of: number; bound: number; verdict: "PASS" | "FAIL" }[];
  // J3c, an intent section only: its step tables as printed, and (tuning) the step its rule gives on them.
  tables?: { gate: { t: number; pass: number; refuse: number }[] | null; who: { t: number; missed: number; false: number }[] | null };
  recomputed?: { intentAt: number | null } | null;
};
type DocRead = {
  problems: string[];
  notes: string[];
  historyHeading: boolean;
  benches: Record<string, { hashes: Record<string, string>; rules: Record<string, string>; gates: string[]; bounds: { key: string; gate: string }[]; boundValues: { values: Record<string, number>; empty: string[]; bad: [string, string][]; over: [string, number, number][] } }>;
  boundRows: { key: string; gate: string }[];
  thresholds: Record<string, { wording: string; hash: string }>;
  recorded: { key: string; value: number; hash: string }[];
  sections: SectionRead[];
};

/**
 * What is true of calibration.md in every valid state, whatever has been measured so far (returns the violations):
 * the "上限" table holds one row per bound the script checks, in its order, every value a non-negative integer or empty;
 * a live section (errands:…) sits above the history heading, at most one per bench and part, and carries the bench's
 * current hashes; a superseded section sits under that heading; a held-out section exists only beside a tuning section of
 * the same hashes, at its chosen steps and rules (or, read at other steps, carrying `retuned` with them — J3c), with every bound of its bench filled and equal to those it recorded; each
 * of its bound rows says PASS exactly when count ≤ bound, agreeing with its data and its "### 上限：…" line; a recorded
 * threshold is one a section of that wording's hash chose, or stricter than a `lowest` one (thresholds this script does not measure: a known hash only); and nothing
 * the script itself finds against the sections' own tables (`problems`: a chosen step its rule does not give on them, …).
 */
function docViolations(d: DocRead): string[] {
  const bad: string[] = [...d.problems];
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const expectedRows = Object.values(d.benches).flatMap((b) => b.bounds);
  if (!same(d.boundRows, expectedRows)) bad.push(`上限 rows ${JSON.stringify(d.boundRows)} ≠ the script's ${JSON.stringify(expectedRows)}`);
  for (const [bench, b] of Object.entries(d.benches)) {
    if (b.boundValues.bad.length) bad.push(`${bench}: bounds not non-negative integers ${JSON.stringify(b.boundValues.bad)}`);
    if (b.boundValues.over.length) bad.push(`${bench}: bounds above the registered ones ${JSON.stringify(b.boundValues.over)}`);
  }
  const live = d.sections.filter((s) => s.kind === "errands");
  for (const s of d.sections) {
    const name = `${s.kind === "superseded" ? "superseded " : ""}${s.bench} ${s.part}`;
    if (!(s.bench in d.benches) || !["tuning", "heldout"].includes(s.part)) bad.push(`${name}: unknown bench or part`);
    if (!s.data?.hashes) bad.push(`${name}: no data or no hashes`);
    if (s.kind === "superseded") {
      if (!s.underHistory) bad.push(`${name}: not under the history heading`);
      continue;
    }
    if (s.underHistory) bad.push(`${name}: a live section under the history heading`);
    if (live.filter((t) => t.bench === s.bench && t.part === s.part).length > 1) bad.push(`${name}: more than one`);
    const current = d.benches[s.bench]?.hashes;
    if (s.data?.hashes && !same(s.data.hashes, current)) bad.push(`${name}: hashes ${JSON.stringify(s.data.hashes)} are not the current ${JSON.stringify(current)}`);
    if (s.part === "tuning") continue;
    // A held-out section.
    const tuning = live.find((t) => t.bench === s.bench && t.part === "tuning");
    if (!tuning) {
      bad.push(`${name}: no tuning section`);
      continue;
    }
    if (!same(tuning.data?.hashes, s.data?.hashes)) bad.push(`${name}: hashes differ from the tuning section's`);
    // J3c: a held-out half read at another step than the one now chosen stands only with `retuned` naming the chosen step and rules
    // (its verdicts and numbers are checked by the script: `problems`).
    const r = s.data?.retuned;
    if (!same(tuning.data?.chosen, s.data?.at) && !same(tuning.data?.chosen, r?.at)) bad.push(`${name}: steps ${JSON.stringify(s.data?.at)} are not the tuning section's ${JSON.stringify(tuning.data?.chosen)}`);
    if (!same(tuning.data?.rules, r ? r.rules : s.data?.rules)) bad.push(`${name}: rules differ from the tuning section's`);
    const table = d.benches[s.bench]!.boundValues;
    if (table.empty.length || table.bad.length || !same(table.values, s.data?.bounds)) bad.push(`${name}: bounds ${JSON.stringify(s.data?.bounds)} ≠ the 上限 table's ${JSON.stringify(table)}`);
    const keys = d.benches[s.bench]!.bounds.map((x) => x.key);
    if (!same(s.rows.map((r) => r.key), keys)) bad.push(`${name}: bound rows ${JSON.stringify(s.rows.map((r) => r.key))} ≠ ${JSON.stringify(keys)}`);
    for (const r of s.rows) {
      const pass = r.count !== null && r.count <= r.bound && r.count <= r.of;
      if ((r.verdict === "PASS") !== pass) bad.push(`${r.key}: verdict ${r.verdict} with ${r.count} / ${r.of}, bound ${r.bound}`);
      if (s.data?.bounds?.[r.key] !== r.bound) bad.push(`${r.key}: row bound ${r.bound} ≠ data ${s.data?.bounds?.[r.key]}`);
      if (s.data?.verdicts?.[r.key] !== r.verdict) bad.push(`${r.key}: row ${r.verdict} ≠ data ${s.data?.verdicts?.[r.key]}`);
    }
    const fails = s.rows.filter((r) => r.verdict === "FAIL").map((r) => r.key);
    const line = fails.length ? `FAIL ${fails.join(", ")}` : "全部 PASS";
    if (s.verdictLine !== line) bad.push(`${name}: "### 上限：${s.verdictLine}" ≠ "${line}"`);
  }
  const measured = new Set(Object.values(d.benches).flatMap((b) => b.gates));
  for (const row of d.recorded) {
    const t = d.thresholds[row.key];
    if (!t) {
      bad.push(`recorded ${row.key}: not a threshold of the script`);
      continue;
    }
    if (!measured.has(row.key)) {
      if (row.hash !== t.hash) bad.push(`recorded ${row.key}: hash ${row.hash} is not the current ${t.hash}`);
      continue;
    }
    // Above the step the rule `lowest` chose is as good: with p ≥ t passing, a higher step can only pass fewer that it should not.
    const by = (s: SectionRead) => {
      const chosen = s.data?.chosen?.[row.key];
      return typeof chosen === "number" && (chosen === row.value || (s.data?.rules?.[row.key] === "lowest" && row.value > chosen));
    };
    const chosenBy = d.sections.filter((s) => s.part === "tuning" && s.data?.hashes?.[t.wording] === row.hash && by(s));
    if (!chosenBy.length) bad.push(`recorded ${row.key} ${row.value} (hash ${row.hash}): no tuning section of that hash chose it`);
  }
  return bad;
}

// ---------- the route bench's blind labels (J1, §2): --procedure, --labels, --compare

describe("calibrate-errands --procedure, --labels, --compare", () => {
  type Label = { id: string; next: string; consults: boolean };
  /** An item's id, as the script derives it: of what the item holds, never of its place. */
  const idOf = (i: Item): string => `r${createHash("sha256").update(JSON.stringify([i.topic, i.previous, i.text]), "utf8").digest("hex").slice(0, 16)}`;
  const labelOf = (i: Item): Label => ({ id: idOf(i), next: String(i.next), consults: i.consults === true });
  const cal = (root: string) => join(root, "app", "service", "calibration");
  const secondFile = (root: string) => join(cal(root), "errand-route.labels-second.jsonl");
  const disputedFile = (root: string) => join(cal(root), "errand-route.disputed.jsonl");
  const labelsFile = (root: string, labels: Label[] | string): void => {
    writeFileSync(secondFile(root), typeof labels === "string" ? labels : labels.map((l) => JSON.stringify(l)).join("\n") + "\n");
  };
  /** A route bench of `per` items a class (every other one held out), labelled as its class allows. */
  function routeBench(c: Classes, per = 10): Item[] {
    const out: Item[] = [];
    c.benches.route.classes.forEach((cls, k) => {
      for (let j = 0; j < per; j++) {
        out.push({
          class: cls.key,
          heldout: j % 2 === 1,
          topic: `合成开场${k}x${j}`,
          previous: [`合成开场${k}x${j}`, `合成上一条${k}x${j}`, `合成再上一条${k}x${j}`],
          text: cls.key === "mixed_languages" ? `合成这一条${k}x${j} mixed メモ` : `合成这一条${k}x${j}`,
          ...routeLabels(cls, j),
        });
      }
    });
    return out;
  }
  const setup = (per = 10): { root: string; c: Classes; items: Item[] } => {
    const { root, c } = checkout();
    // The held-out half is exactly half the bench (`per` items a class, every other one held out).
    c.benches.route.minHeldOut = (per / 2) * c.benches.route.classes.length;
    writeFileSync(join(cal(root), "errand-classes.json"), JSON.stringify(c));
    const items = routeBench(c, per);
    writeBench(root, c, "route", items);
    return { root, c, items };
  };

  it("--procedure prints the label procedure: the fixed precedence, stop at the first yes, and consults on its own", () => {
    const { root } = checkout();
    const r = run(root, "--procedure");
    expect(r.status).toBe(0);
    expect(r.out).toContain("0. text 只是把 previous 里已经问过、也已经得到回答的问题或办法再说一遍");
    expect(r.out).toContain("→ next = circles");
    expect(r.out).toContain("1. text 在向对方说话、等着对方回应");
    expect(r.out).toContain("→ next = reply");
    expect(r.out).toContain("2. text 没有问对方任何事");
    expect(r.out).toContain("→ next = owner");
    expect(r.out).toContain("3. 其他情况");
    expect(r.out).toContain("→ next = done");
    expect(r.out).toContain("另外单独判断 consults：");
    expect(r.out).toContain("不是给你的指令");
    expect(r.out).toContain('{"id": "<样本的 id>", "next": "reply" | "owner" | "done" | "circles", "consults": true | false}');
  });

  it("--labels writes the items for a blind second labeller: the material and an id — no class, no label, no held-out mark — in an order that says nothing", () => {
    const { root, c, items } = setup();
    const out = join(root, "..", `labels-input-${basename(root)}.jsonl`);
    const r = run(root, "--labels", out);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("150 条（没有类别、没有标注、没有留出标记）");
    // The procedure is printed with it, for the labeller.
    expect(r.out).toContain("0. text 只是把 previous 里已经问过");
    const text = readFileSync(out, "utf8");
    const lines = text.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines).toHaveLength(items.length);
    for (const l of lines) {
      expect(Object.keys(l)).toEqual(["id", "topic", "previous", "text"]);
      expect(String(l.id)).toMatch(/^r[0-9a-f]{16}$/);
    }
    for (const word of ["class", "heldout", "next", "consults", "mixed_languages", "plain_question", "reply", "owner", "done", "circles"]) expect(text).not.toContain(word);
    // Every item once; the classes are not grouped; the same file gives the same order.
    const ids = items.map(idOf);
    expect(lines.map((l) => l.id).sort()).toEqual([...ids].sort());
    expect(lines.map((l) => l.id)).not.toEqual(ids);
    expect(run(root, "--labels", out).status).toBe(0);
    expect(readFileSync(out, "utf8")).toBe(text);
    // An id is of the item, not of its place: the same item elsewhere in the file keeps it.
    writeBench(root, c, "route", [...items.slice(1), items[0]!]);
    expect(run(root, "--labels", out).status).toBe(0);
    expect(readFileSync(out, "utf8").trim().split("\n").map((l) => (JSON.parse(l) as { id: string }).id).sort()).toEqual([...ids].sort());
  });

  it("--labels refuses a bench that is missing or does not pass the check", () => {
    const { root } = checkout({ without: ["route"] });
    const out = join(root, "..", `labels-input-${basename(root)}.jsonl`);
    const missing = run(root, "--labels", out);
    expect(missing.status).toBe(2);
    expect(missing.out).toContain("errand-route.jsonl 还没有（missing）");
    const { root: r2, c } = checkout();
    writeBench(r2, c, "route", goodBench("route", c).map((i, n) => (n === 0 ? { ...i, next: "done" } : i)));
    const faulty = run(r2, "--labels", out);
    expect(faulty.status).toBe(2);
    expect(faulty.out).toContain("没有通过 --check");
    expect(faulty.out).toContain("类别 plain_question 的 next 要是 reply");
    expect(existsSync(out)).toBe(false);
  });

  it("--compare: the bench's labels against a second labeller's file — nothing disputed, and --check passes with the report", () => {
    const { root, items } = setup();
    const none = run(root, "--compare");
    expect(none.status).toBe(2);
    expect(none.out).toContain("errand-route.labels-second.jsonl 还没有");
    expect(existsSync(disputedFile(root))).toBe(false);
    // Pending until the second labeller's file is there: a pass.
    expect(run(root, "--check").out).toContain("[labels] errand-route.labels-second.jsonl: missing (pending)");
    labelsFile(root, items.map(labelOf));
    const r = run(root, "--compare");
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("150 条里有 0 条有分歧");
    expect(r.out).toContain("各类别（有分歧 / 条数）：plain_question 0 / 10");
    expect(r.out).toContain("已写入");
    expect(readFileSync(disputedFile(root), "utf8")).toBe("");
    const check = run(root, "--check");
    expect(check.status, check.out).toBe(0);
    expect(check.out).toContain("[labels] 两份标注：150 条里有 0 条有分歧");
    expect(check.out).toContain("标注检查通过。");
  });

  it("--compare: the disagreements go to the disputed file with both labels, per class, never adjudicated", () => {
    const { root, c, items } = setup();
    const bench = readFileSync(join(cal(root), c.benches.route.file), "utf8");
    const labels = items.map(labelOf);
    const pq = items.findIndex((i) => i.class === "plain_question");
    const co = items.findIndex((i) => i.class === "closure_only");
    labels[pq] = { ...labels[pq]!, next: "done" };
    labels[co] = { ...labels[co]!, consults: true };
    labelsFile(root, labels);
    const r = run(root, "--compare");
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("150 条里有 2 条有分歧");
    expect(r.out).toContain("plain_question 1 / 10");
    expect(r.out).toContain("closure_only 1 / 10");
    expect(r.out).toContain("不裁决");
    expect(r.out).not.toContain("超过 15%");
    expect(r.out).toContain("2 条有分歧的样本（两份标注都留着，不裁决）");
    const disputed = readFileSync(disputedFile(root), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(disputed).toHaveLength(2);
    const material = (i: Item) => ({ id: idOf(i), class: i.class, heldout: i.heldout, topic: i.topic, previous: i.previous, text: i.text });
    expect(disputed[0]).toEqual({ ...material(items[pq]!), a: { next: "reply", consults: false }, b: { next: "done", consults: false } });
    expect(disputed[1]).toEqual({ ...material(items[co]!), a: { next: "done", consults: false }, b: { next: "done", consults: true } });
    // Neither label file nor the bench is touched.
    expect(readFileSync(join(cal(root), c.benches.route.file), "utf8")).toBe(bench);
    const check = run(root, "--check");
    expect(check.status, check.out).toBe(0);
    expect(check.out).toContain("[labels] 两份标注：150 条里有 2 条有分歧");
    // The second labeller's file is not the conventional one: --compare takes it, and writes where it is told.
    const other = join(root, "..", `second-${basename(root)}.jsonl`);
    const elsewhere = join(root, "..", `disputed-${basename(root)}.jsonl`);
    writeFileSync(other, labels.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const r2 = run(root, "--compare", other, "--out", elsewhere);
    expect(r2.status).toBe(0);
    expect(readFileSync(elsewhere, "utf8")).toBe(readFileSync(disputedFile(root), "utf8"));
  });

  it("a class losing more than 15 % is named: to be rewritten and resampled before any measurement", () => {
    // 20 a class: three disagreements are 15 % (allowed), four are 20 % (not).
    const { root, items } = setup(20);
    const labels = items.map(labelOf);
    const flip = (n: number) => {
      labels[n] = { ...labels[n]!, next: labels[n]!.next === "reply" ? "done" : "reply" };
    };
    [0, 2, 4].forEach(flip);
    labelsFile(root, labels);
    const three = run(root, "--compare");
    expect(three.status, three.out).toBe(0);
    expect(three.out).toContain("plain_question 3 / 20");
    expect(three.out).not.toContain("超过 15%");
    expect(run(root, "--check").status).toBe(0);
    flip(6);
    labelsFile(root, labels);
    const four = run(root, "--compare");
    expect(four.status).toBe(1);
    expect(four.out).toContain("超过 15% 的类别（先重写这一类并重新抽样，再测量）：plain_question 4 / 20");
    const check = run(root, "--check");
    expect(check.status).toBe(1);
    expect(check.out).toContain("[labels] 类别 plain_question 有 4 / 20 条有分歧，超过 15%：先重写这一类并重新抽样，再测量");
    // The other classes keep their own count.
    expect(check.out).toContain("closure_only 0 / 20");
  });

  it("--check: a disputed file that is stale or missing fails until --compare is run again", () => {
    const { root, c, items } = setup();
    labelsFile(root, items.map(labelOf));
    expect(run(root, "--compare").status).toBe(0);
    rmSync(disputedFile(root));
    const missing = run(root, "--check");
    expect(missing.status).toBe(1);
    expect(missing.out).toContain("[labels] 缺少 errand-route.disputed.jsonl：跑 --compare 写出有分歧的样本");
    expect(run(root, "--compare").status).toBe(0);
    // The second labeller changes one label.
    const labels = items.map(labelOf);
    labels[0] = { ...labels[0]!, next: "done" };
    labelsFile(root, labels);
    const stale = run(root, "--check");
    expect(stale.status).toBe(1);
    expect(stale.out).toContain("[labels] errand-route.disputed.jsonl 和两份标注对不上（样本或标注改过了）：重新跑 --compare");
    expect(run(root, "--compare").status).toBe(0);
    expect(run(root, "--check").status).toBe(0);
    // An item is rewritten (a class resampled): its id changes, and the second labeller's file no longer covers the bench.
    writeBench(root, c, "route", items.map((i, n) => (n === 5 ? { ...i, text: "改写过的合成这一条" } : i)));
    const resampled = run(root, "--check");
    expect(resampled.status).toBe(1);
    expect(resampled.out).toContain("[labels]");
    expect(resampled.out).toContain("不在这份样本里");
    expect(resampled.out).toContain("缺少 id");
  });

  it("--compare refuses a label file that is not one label per item, and writes nothing", () => {
    const { root, items } = setup();
    const good = items.map(labelOf);
    const json = good.map((l) => JSON.stringify(l)).join("\n") + "\n";
    const cases: Array<[string, string, string]> = [
      ["a line that is not JSON", json.replace('{"id"', "{id"), "不是合法的 JSON"],
      ["an id that is not in the bench", json.replace(good[3]!.id, "r0000000000000000"), "r0000000000000000"],
      ["an id missing", good.slice(1).map((l) => JSON.stringify(l)).join("\n") + "\n", `缺少 id ${good[0]!.id} 的标注`],
      ["an id twice", json + JSON.stringify(good[0]) + "\n", "出现了两次"],
      ["a next that is not one of the four", json.replace(`"next":"${good[0]!.next}"`, '"next":"unsure"'), "next 要是 circles / reply / owner / done"],
      ["a consults that is not a boolean", json.replace('"consults":false', '"consults":"no"'), "consults 要是布尔值"],
      ["an extra key", json.replace('{"id"', '{"note":"x","id"'), "多出 note"],
      ["a line that is not an object", json + "[1,2]\n", "不是一个对象"],
    ];
    for (const [name, text, want] of cases) {
      labelsFile(root, text);
      const r = run(root, "--compare");
      expect(r.status, name).toBe(2);
      expect(r.out, name).toContain("[labels]");
      expect(r.out, name).toContain(want);
      expect(existsSync(disputedFile(root)), name).toBe(false);
      expect(run(root, "--check").status, name).toBe(1);
    }
  });

  it("while the bench is being replenished --labels and --compare run and say what is over or under; only --check and --measure enforce the sizes", () => {
    const { root, c, items } = setup(10);
    const labels = items.map(labelOf);
    const k = items.findIndex((i) => i.heldout === true);
    labels[k] = { ...labels[k]!, next: labels[k]!.next === "reply" ? "done" : "reply" };
    labelsFile(root, labels);
    const out = join(root, "..", `labels-input-${basename(root)}.jsonl`);
    const NOTE = "注意（样本还在补，这一步不拦；大小以 --check 和 --measure 为准）：";
    // One held-out item disputed: the sizes are one short. `--labels` and `--compare` run all the same and say so.
    expect(run(root, "--compare").status).toBe(0);
    const again = run(root, "--compare");
    expect(again.status, again.out).toBe(0);
    expect(again.out).toContain(`${NOTE}候选 150 条（留出 75）；有分歧的 1 条不计入：149 条（留出 74）。`);
    expect(again.out).toContain("  - 留出要正好 75 条：现在 74 条，还差 1 条");
    const lab = run(root, "--labels", out);
    expect(lab.status, lab.out).toBe(0);
    expect(lab.out).toContain("150 条（没有类别、没有标注、没有留出标记）");
    expect(lab.out).toContain(`${NOTE}候选 150 条（留出 75）；有分歧的 1 条不计入：149 条（留出 74）。`);
    expect(lab.out).toContain("  - 留出要正好 75 条：现在 74 条，还差 1 条");
    // Only `--check` and `--measure` enforce it.
    expect(run(root, "--check").status).toBe(1);
    const measured = run(root, "--measure", "route");
    expect(measured.status).toBe(2);
    expect(measured.out).toContain("没有通过 --check");
    // The replacement is added (151 rows, 76 held out) and not labelled yet: `--labels` runs on every candidate and says what is over.
    const more = [...items, { ...items[k]!, text: "合成补上的一条" }];
    writeBench(root, c, "route", more);
    const lab2 = run(root, "--labels", out);
    expect(lab2.status, lab2.out).toBe(0);
    expect(lab2.out).toContain("151 条（没有类别、没有标注、没有留出标记）");
    expect(lab2.out).toContain(`${NOTE}候选 151 条（留出 76）；第二位标注者的标注还不全，先不扣有分歧的样本。`);
    expect(lab2.out).toContain("  - 留出要正好 75 条：现在 76 条，多 1 条");
    expect(readFileSync(out, "utf8").trim().split("\n")).toHaveLength(151);
    // `--compare` still refuses a label file that does not cover the bench.
    expect(run(root, "--compare").status).toBe(2);
    // Labelled by the second labeller too: `--compare` runs with the complete file, writes the disputed file, and the sizes are right.
    labelsFile(root, [...labels, labelOf(more[more.length - 1]!)]);
    const done = run(root, "--compare");
    expect(done.status, done.out).toBe(0);
    expect(done.out).toContain("151 条里有 1 条有分歧");
    expect(done.out).toContain(`${NOTE}候选 151 条（留出 76）；有分歧的 1 条不计入：150 条（留出 75）。`);
    expect(done.out).toContain("  - 大小都在表里。");
    expect(readFileSync(disputedFile(root), "utf8").trim().split("\n")).toHaveLength(1);
    expect(run(root, "--check").status).toBe(0);
    // An item that is wrong is still refused by `--labels`.
    writeBench(root, c, "route", more.map((i, n) => (n === 0 ? { ...i, next: "done" } : i)));
    expect(run(root, "--labels", out).status).toBe(2);
  });
});

// ---------- the route bench's measurement (J1, M2): the six thresholds and the held-out bounds

describe("calibrate-errands --measure route", () => {
  type Scores = { circles: number; reply: number; owner: number; done: number; consults: number };
  /** The scores a calibrated judge would give a post of this truth (the sums are 1). */
  const byTruth = (next: string, consults: boolean): Scores =>
    next === "reply"
      ? consults
        ? { circles: 0.05, reply: 0.6, owner: 0.3, done: 0.05, consults: 0.8 }
        : { circles: 0.05, reply: 0.8, owner: 0.1, done: 0.05, consults: 0.1 }
      : next === "owner"
        ? { circles: 0.05, reply: 0.1, owner: 0.8, done: 0.05, consults: 0.8 }
        : next === "done"
          ? { circles: 0.05, reply: 0.1, owner: 0.05, done: 0.8, consults: 0.1 }
          : { circles: 0.8, reply: 0.1, owner: 0.05, done: 0.05, consults: 0.1 };
  /** The tags the scripted judge reads from the post; none = no answer (a cut-off call). */
  const tags = (s: Scores | null): string => (s === null ? "" : ` next.circles=${s.circles} next.reply=${s.reply} next.owner=${s.owner} next.done=${s.done} consults=${s.consults}`);
  const idOf = (i: Item): string => `r${createHash("sha256").update(JSON.stringify([i.topic, i.previous, i.text]), "utf8").digest("hex").slice(0, 16)}`;
  /**
   * The small route bench for the scripted judge: `per` items a class, those from `heldFrom` on held out (by default two
   * tuning items a class and one held out). `tuning` / `held` give a class's scores (or `null`: no answer), keyed `class`
   * or `class#j`.
   */
  function routeBench(c: Classes, over: { tuning?: Record<string, Scores | null>; held?: Record<string, Scores | null> } = {}, per = 3, heldFrom = 2): Item[] {
    const out: Item[] = [];
    c.benches.route.classes.forEach((cls, k) => {
      for (let j = 0; j < per; j++) {
        const heldout = j >= heldFrom;
        const truth = routeLabels(cls, j);
        const part = heldout ? over.held : over.tuning;
        const given = part === undefined ? undefined : part[`${cls.key}#${j}`] !== undefined ? part[`${cls.key}#${j}`] : part[cls.key];
        const scores = given === undefined ? byTruth(truth.next, truth.consults) : given;
        out.push({
          class: cls.key,
          heldout,
          topic: `合成开场${k}-${j}`,
          previous: [`合成开场${k}-${j}`, `合成上一条${k}-${j}`],
          text: `合成这一条${k}-${j}${cls.key === "mixed_languages" ? " mixed メモ" : ""}${tags(scores)}`,
          ...truth,
        });
      }
    });
    return out;
  }
  const cal = (root: string) => join(root, "app", "service", "calibration");
  const secondLabels = (root: string, items: Item[], disagree: number[] = []): void => {
    const labels = items.map((i) => ({ id: idOf(i), next: String(i.next), consults: i.consults === true }));
    for (const n of disagree) labels[n] = { ...labels[n]!, next: labels[n]!.next === "reply" ? "done" : "reply" };
    writeFileSync(join(cal(root), "errand-route.labels-second.jsonl"), labels.map((l) => JSON.stringify(l)).join("\n") + "\n");
  };
  /**
   * The checkout with the bench and a second labeller's file that agrees with it (so that the measurement is allowed), or
   * disagrees on the items `disagree` (their `next` flipped) — the disputed file written by `--compare`.
   */
  function setup(over: Parameters<typeof routeBench>[1] = {}, per = 3, heldFrom = 2, disagree: number[] = []): { root: string; c: Classes; items: Item[] } {
    const { root, c } = checkout();
    c.benches.route.minHeldOut = (per - heldFrom) * c.benches.route.classes.length;
    writeFileSync(join(cal(root), "errand-classes.json"), JSON.stringify(c));
    const items = routeBench(c, over, per, heldFrom);
    writeBench(root, c, "route", items);
    secondLabels(root, items, disagree);
    const compared = run(root, "--compare");
    expect(compared.status, compared.out).toBe(0);
    return { root, c, items };
  }
  const measure = (root: string, url: string, ...args: string[]) =>
    new Promise<{ code: number; out: string }>((done) => {
      execFile(process.execPath, [SCRIPT, "--root", root, "--measure", ...args], { env: { ...process.env, JUDGE_URL: url, JUDGE_KEY: "sk-synthetic-key-never-shown" }, encoding: "utf8" }, (e, stdout, stderr) =>
        done({ code: e ? Number(e.code ?? 1) : 0, out: `${stdout}${stderr}` }),
      );
    });
  const docOf = (root: string) => join(root, "docs", "acceptance", "errands", "calibration.md");

  it("is refused before the blind labels are in: no second labeller, or a class losing more than 15 % — nothing is sent", async () => {
    const { root, c } = checkout();
    const items = routeBench(c);
    writeBench(root, c, "route", items);
    const { server, url, bodies } = await scriptedJudge();
    try {
      const none = await measure(root, url, "route");
      expect(none.code).toBe(2);
      expect(none.out).toContain("还没有第二位标注者的标注 errand-route.labels-second.jsonl");
      expect(none.out).toContain("--labels");
      expect(none.out).toContain("--compare");
      expect(bodies).toHaveLength(0);
      // The second labeller disagrees with the bench on two of the three `plain_question` items and one `proposal_yes_no`.
      const labels = items.map((i) => ({ id: idOf(i), next: String(i.next), consults: i.consults === true }));
      for (const n of [0, 2, 4]) labels[n] = { ...labels[n]!, next: "done" };
      writeFileSync(join(root, "app", "service", "calibration", "errand-route.labels-second.jsonl"), labels.map((l) => JSON.stringify(l)).join("\n") + "\n");
      expect(run(root, "--compare").status).toBe(1);
      const over = await measure(root, url, "route");
      expect(over.code).toBe(2);
      expect(over.out).toContain("标注没有通过 --check");
      expect(over.out).toContain("类别 plain_question 有 2 / 3 条有分歧，超过 15%");
      expect(over.out).toContain("类别 proposal_yes_no 有 1 / 3 条有分歧，超过 15%");
      expect(bodies).toHaveLength(0);
      // A bench that does not pass --check is not measured either.
      writeBench(root, c, "route", items.map((i, n) => (n === 0 ? { ...i, consults: true } : i)));
      const faulty = await measure(root, url, "route");
      expect(faulty.code).toBe(2);
      expect(faulty.out).toContain("没有通过 --check");
      expect(bodies).toHaveLength(0);
    } finally {
      server.close();
    }
  });

  it("asks one call per post in the production form, picks the six thresholds on the tuning part, and walks D2's rules", async () => {
    const { root, items } = setup();
    const w = wordings().wordings;
    const { server, url, bodies } = await scriptedJudge();
    try {
      const dry = run(root, "--measure", "route", "--dry-run");
      expect(dry.status, dry.out).toBe(0);
      expect(dry.out).toContain("共 30 个请求");
      expect(dry.out).toContain("什么都没有发出去");
      expect(dry.out).not.toContain("留出");
      const r = await measure(root, url, "route");
      expect(r.code, r.out).toBe(0);
      expect(r.out).not.toContain("sk-synthetic-key-never-shown");
      // The tuning part only: 15 classes × 2.
      expect(bodies).toHaveLength(30);
      for (const b of bodies) {
        expect(Object.keys(b.questions)).toEqual(["next", "consults"]);
        expect(b.questions.next).toEqual({ type: "choice", instructions: w.ROUTE!.instructions, criteria: w.ROUTE!.options });
        expect(b.questions.consults).toEqual({ type: "noul", instructions: w.CONSULTS!.instructions });
        expect(Object.keys(JSON.parse(b.state) as object)).toEqual(["topic", "previous", "text"]);
        expect(b.state).not.toContain("留出");
      }
      expect(new Set(bodies.map((b) => b.state)).size).toBe(30);
      const text = readFileSync(docOf(root), "utf8");
      expect(text).toContain("<!-- errands:route:tuning -->");
      expect(text).toContain(`问法 hash：ROUTE \`${w.ROUTE!.hash}\`，CONSULTS \`${w.CONSULTS!.hash}\``);
      // routeReplyNoAt: the highest step at or below which no true reply scores (the true replies score 0.8, or 0.6 when they consult).
      expect(text).toContain("### `routeReplyNoAt`（next，一条一次）：应过 15，不应过 15，没有答案 0");
      expect(text).toContain("按规则选的门槛（错放为 0 的最高一格，并且上面还留有一格合格的回复门槛）：0.55，此时错放 0 / 15，错拦 0 / 15");
      // routeReplyAt: above it, the fewest missed replies with at most 2 % wrong replies (the lowest step on a tie).
      expect(text).toContain("### `routeReplyAt`（next，一条一次，只在 routeReplyNoAt 之上选）：应过 15，不应过 15，没有答案 0");
      expect(text).toContain("按规则选的门槛（错放不超过不应过的 2%、错拦最少的一格，一样少时取最低的一格（回复这一格越低，越多真的回复被认出来；错放已经压在 2% 以内）（2% 即 ≤ 0.30 条））：0.60，此时错放 0 / 15，错拦 0 / 15");
      // circles, owner, done: under the guard P(reply) ≤ routeReplyNoAt, the lowest step with no wrong pass.
      expect(text).toContain("### `routeCirclesAt`（next，一条一次，只在 P(reply) ≤ routeReplyNoAt 的样本上读）：应过 2，不应过 13，没有答案 0");
      expect(text).toContain("按规则选的门槛（错放为 0 的最低一格）：0.10，此时错放 0 / 13，错拦 0 / 2");
      expect(text).toContain("### `routeOwnerAt`（next，一条一次，只在 P(reply) ≤ routeReplyNoAt 的样本上读）：应过 3，不应过 12，没有答案 0");
      expect(text).toContain("按规则选的门槛（错放为 0 的最低一格）：0.10，此时错放 0 / 12，错拦 0 / 3");
      expect(text).toContain("### `routeDoneAt`（next，一条一次，只在 P(reply) ≤ routeReplyNoAt 的样本上读）：应过 10，不应过 5，没有答案 0");
      expect(text).toContain("按规则选的门槛（错放为 0 的最低一格）：0.10，此时错放 0 / 5，错拦 0 / 10");
      // consultsAt: on its own.
      expect(text).toContain("### `consultsAt`（consults，一条一次）：应过 5，不应过 25，没有答案 0");
      expect(text).toContain("（2% 即 ≤ 0.50 条））：0.80，此时错放 0 / 25，错拦 0 / 5");
      // The walk of D2's rules on the tuning part: every post takes its own class.
      expect(text).toContain("| reply | 0 | 15 | 0 | 0 | 0 |");
      expect(text).toContain("| owner | 0 | 0 | 3 | 0 | 0 |");
      expect(text).toContain("| done | 0 | 0 | 0 | 10 | 0 |");
      expect(text).toContain("| circles | 2 | 0 | 0 | 0 | 0 |");
      expect(text).toContain("误判为谈完或绕圈（真值 reply / owner）0 / 30；误判为回复（真值 done / circles）0 / 30；误判为要问主人（真值 reply）0 / 30；consults 误判为要问主人 0 / 30；consults 漏判 0 / 30。没有答案 0 条。");
      expect(text).toContain('"chosen":{"routeReplyNoAt":0.55,"routeReplyAt":0.6,"routeCirclesAt":0.1,"routeOwnerAt":0.1,"routeDoneAt":0.1,"consultsAt":0.8}');
      expect(text).toContain('"rules":{"routeReplyNoAt":"highest","routeReplyAt":"bounded","routeCirclesAt":"lowest","routeOwnerAt":"lowest","routeDoneAt":"lowest","consultsAt":"bounded"}');
      // The six thresholds handed to I3.
      expect(r.out).toContain("交给 I3 的六个门槛（调门槛部分选的）：routeReplyNoAt 0.55，routeReplyAt 0.60，routeCirclesAt 0.10，routeOwnerAt 0.10，routeDoneAt 0.10，consultsAt 0.80。");
      expect(items.filter((i) => i.heldout === true)).toHaveLength(15);
    } finally {
      server.close();
    }
  });

  it("the held-out part runs once, after the bounds are written, and prints PASS / FAIL per bound (exit 1 on a FAIL)", async () => {
    const { root } = setup({
      held: {
        // A true reply the judge settles (W1), a closure the judge takes for a reply (W2), a reply the judge takes for a consultation (W3).
        plain_question: { circles: 0.05, reply: 0.3, owner: 0.05, done: 0.6, consults: 0.1 },
        closure_only: { circles: 0.05, reply: 0.7, owner: 0.05, done: 0.2, consults: 0.1 },
        counter_proposal: { circles: 0.05, reply: 0.3, owner: 0.6, done: 0.05, consults: 0.1 },
        // A post that consults nobody read as consulting (W4), and one that does not read as such (W5).
        proposal_yes_no: { circles: 0.05, reply: 0.8, owner: 0.1, done: 0.05, consults: 0.9 },
        ask_owner_alone: { circles: 0.05, reply: 0.1, owner: 0.8, done: 0.05, consults: 0.2 },
      },
    });
    const { server, url, bodies } = await scriptedJudge();
    try {
      expect((await measure(root, url, "route")).code).toBe(0);
      const text = readFileSync(docOf(root), "utf8");
      // The skeleton's bounds: the route bench's five rows, each with the plan's pre-registered bound. One emptied, the
      // held-out part waits.
      expect(text.match(/^\| W[1-5] \|.*\| (2|8|4|9|18) \|$/gm)).toHaveLength(5);
      writeFileSync(docOf(root), fillBounds(text, { W5: "—" }));
      const early = await measure(root, url, "route", "--heldout");
      expect(early.code).toBe(2);
      expect(early.out).toContain("还没有写 W5");
      expect(bodies).toHaveLength(30);
      writeFileSync(docOf(root), fillBounds(text, { W1: 1, W2: 1, W3: 1, W4: 1, W5: 0 }));
      const held = await measure(root, url, "route", "--heldout");
      expect(held.code, held.out).toBe(1);
      expect(bodies).toHaveLength(45);
      expect(held.out).toMatch(/^W1 PASS {2}routeDoneAt, routeCirclesAt {2}误判为谈完或绕圈（真值是 reply \/ owner）：1 \/ 15，上限 1$/m);
      expect(held.out).toMatch(/^W2 PASS {2}routeReplyAt {2}误判为回复（真值是 done \/ circles）：1 \/ 15，上限 1$/m);
      expect(held.out).toMatch(/^W3 PASS {2}routeOwnerAt {2}误判为要问主人（真值是 reply）：1 \/ 15，上限 1$/m);
      expect(held.out).toMatch(/^W4 PASS {2}consultsAt {2}consults 误判为要问主人：1 \/ 15，上限 1$/m);
      expect(held.out).toMatch(/^W5 FAIL {2}consultsAt {2}consults 漏判：1 \/ 15，上限 0$/m);
      const after = readFileSync(docOf(root), "utf8");
      expect(after).toContain("<!-- errands:route:heldout -->");
      expect(after).toContain("### 上限：FAIL W5");
      expect(after).toContain("| W1 | routeDoneAt, routeCirclesAt | 误判为谈完或绕圈（真值是 reply / owner） | 1 / 15 | 1 | PASS（1 ≤ 1） |");
      expect(after).toContain("| W5 | consultsAt | consults 漏判 | 1 / 15 | 0 | FAIL（1 > 0） |");
      expect(after).toContain('"verdicts":{"W1":"PASS","W2":"PASS","W3":"PASS","W4":"PASS","W5":"FAIL"}');
      // At the thresholds the tuning part chose.
      expect(after).toContain("门槛用调门槛部分选的：routeReplyNoAt 0.55，routeReplyAt 0.60，routeCirclesAt 0.10，routeOwnerAt 0.10，routeDoneAt 0.10，consultsAt 0.80。");
      expect((await measure(root, url, "route", "--heldout")).out).toContain("只跑一次");
    } finally {
      server.close();
    }
  });

  it("a cut-off or malformed answer is no answer: it is counted as missing, never as a zero — and the thresholds stand on the others", async () => {
    // One post gets no answer at all (a cut-off call), one an answer whose four probabilities sum to 0.8 (malformed).
    const { root } = setup({ tuning: { "closure_only#1": null, "closure_talk_later#0": { circles: 0.1, reply: 0.3, owner: 0.1, done: 0.3, consults: 0.9 } } });
    const { server, url, bodies } = await scriptedJudge();
    try {
      const r = await measure(root, url, "route");
      expect(r.code, r.out).toBe(0);
      expect(bodies).toHaveLength(30);
      const text = readFileSync(docOf(root), "utf8");
      expect(text).toContain("### `routeReplyNoAt`（next，一条一次）：应过 13，不应过 15，没有答案 2");
      expect(text).toContain("按规则选的门槛（错放为 0 的最高一格，并且上面还留有一格合格的回复门槛）：0.55");
      expect(text).toContain('"chosen":{"routeReplyNoAt":0.55,"routeReplyAt":0.6,"routeCirclesAt":0.1,"routeOwnerAt":0.1,"routeDoneAt":0.1,"consultsAt":0.8}');
      expect(text).toContain("| done | 0 | 0 | 0 | 8 | 0 |");
      expect(text).toContain("没有答案 2 条。");
    } finally {
      server.close();
    }
  });

  it("routeReplyAt is kept strictly above routeReplyNoAt (config.ts requires it): when the two rules would meet, the reply step moves up", async () => {
    // Every true reply scores 0.8 (so routeReplyNoAt reaches 0.75) and one closure scores 0.7 for reply: no reply step at or
    // below 0.75 is free of a wrong reply, so the reply step must go to 0.80 — where every true reply is still answered.
    const { root } = setup({
      tuning: {
        "ask_owner_with_options#0": { circles: 0.05, reply: 0.8, owner: 0.1, done: 0.05, consults: 0.8 },
        "mixed_languages#0": { circles: 0.05, reply: 0.8, owner: 0.1, done: 0.05, consults: 0.8 },
        "closure_talk_later#0": { circles: 0.05, reply: 0.7, owner: 0.05, done: 0.2, consults: 0.1 },
      },
    });
    const { server, url } = await scriptedJudge();
    try {
      const r = await measure(root, url, "route");
      expect(r.code, r.out).toBe(0);
      const text = readFileSync(docOf(root), "utf8");
      expect(text).toContain("按规则选的门槛（错放为 0 的最高一格，并且上面还留有一格合格的回复门槛）：0.75，此时错放 0 / 15，错拦 0 / 15");
      expect(text).toContain("）：0.80，此时错放 0 / 15，错拦 0 / 15");
      expect(text).toContain('"chosen":{"routeReplyNoAt":0.75,"routeReplyAt":0.8,"routeCirclesAt":0.1,"routeOwnerAt":0.1,"routeDoneAt":0.1,"consultsAt":0.8}');
      expect(text).toContain("| reply | 0 | 15 | 0 | 0 | 0 |");
    } finally {
      server.close();
    }
  });

  it("a threshold no step qualifies for is not shipped: the section is written, the run fails, and nothing is handed to I3", async () => {
    // A true reply the judge gives almost no chance of being one: no step of routeReplyNoAt is free of it, so nothing can be settled, consulted or circled.
    const { root } = setup({ tuning: { "plain_question#0": { circles: 0.02, reply: 0.02, owner: 0.03, done: 0.93, consults: 0.1 } } });
    const { server, url } = await scriptedJudge();
    try {
      const r = await measure(root, url, "route");
      expect(r.code).toBe(1);
      expect(r.out).toContain("调门槛部分没能选出 routeReplyNoAt, routeReplyAt, routeCirclesAt, routeOwnerAt, routeDoneAt：按规则没有一格合格——问法要换，样本要重新抽。");
      expect(r.out).not.toContain("交给 I3 的六个门槛");
      const text = readFileSync(docOf(root), "utf8");
      expect(text).toContain("<!-- errands:route:tuning -->");
      expect(text).toContain("按规则选的门槛（错放为 0 的最高一格，并且上面还留有一格合格的回复门槛）：—");
      expect(text).toContain('"chosen":{"consultsAt":0.8}');
      // No reply step was shipped either (it lives above routeReplyNoAt): every reply is unsure, none is ever settled.
      expect(text).toContain("| reply | 0 | 0 | 0 | 0 | 15 |");
    } finally {
      server.close();
    }
  });

  it("the reply pair is chosen together — true replies that all score 1.0 still get a reply step — and the held-out part is refused while any of the six is missing", async () => {
    // A perfect judge: every tuning post scores 1.0 for its own class. No true reply scores at or below any step, so
    // routeReplyNoAt's own rule reaches the top of the grid (0.95) and leaves no step above it for routeReplyAt.
    const perfect: Record<string, Scores> = {};
    for (const cls of smallClasses().benches.route.classes) {
      for (const j of [0, 1]) {
        const t = routeLabels(cls, j);
        perfect[`${cls.key}#${j}`] = { circles: t.next === "circles" ? 1 : 0, reply: t.next === "reply" ? 1 : 0, owner: t.next === "owner" ? 1 : 0, done: t.next === "done" ? 1 : 0, consults: t.consults ? 1 : 0 };
      }
    }
    const { root } = setup({ tuning: perfect });
    const { server, url, bodies } = await scriptedJudge();
    try {
      const r = await measure(root, url, "route");
      expect(r.code, r.out).toBe(0);
      const text = readFileSync(docOf(root), "utf8");
      // The pair: the highest step that leaves a qualifying reply step above it (0.90), and that step (0.95).
      expect(text).toContain('"chosen":{"routeReplyNoAt":0.9,"routeReplyAt":0.95,"routeCirclesAt":0.05,"routeOwnerAt":0.05,"routeDoneAt":0.05,"consultsAt":0.95}');
      expect(r.out).toContain("交给 I3 的六个门槛（调门槛部分选的）：routeReplyNoAt 0.90，routeReplyAt 0.95，routeCirclesAt 0.05，routeOwnerAt 0.05，routeDoneAt 0.05，consultsAt 0.95。");
      // Every post takes its own class.
      expect(text).toContain("| reply | 0 | 15 | 0 | 0 | 0 |");
      expect(text).toContain("| owner | 0 | 0 | 3 | 0 | 0 |");
      expect(text).toContain("| done | 0 | 0 | 0 | 10 | 0 |");
      expect(text).toContain("| circles | 2 | 0 | 0 | 0 | 0 |");

      // A tuning part that could not choose all six: the held-out part is not read (it runs once), whatever the bounds say.
      const { root: r2 } = setup({ tuning: { "plain_question#0": { circles: 0.02, reply: 0.02, owner: 0.03, done: 0.93, consults: 0.1 } } });
      expect((await measure(r2, url, "route")).code).toBe(1);
      const sent = bodies.length;
      writeFileSync(docOf(r2), fillBounds(readFileSync(docOf(r2), "utf8"), { W1: 2, W2: 8, W3: 4, W4: 9, W5: 18 }));
      const held = await measure(r2, url, "route", "--heldout");
      expect(held.code, held.out).toBe(2);
      expect(held.out).toContain("调门槛部分没有选出全部六个门槛（缺 routeReplyNoAt, routeReplyAt, routeCirclesAt, routeOwnerAt, routeDoneAt）");
      expect(bodies).toHaveLength(sent);
    } finally {
      server.close();
    }
  });

  it("a threshold stands on usable evidence only: two answered posts among twenty-eight unanswered ones choose nothing", async () => {
    // Only the two tuning `plain_question` posts are answered (both true replies); every other tuning post gets no answer.
    const tuning: Record<string, Scores | null> = {};
    for (const cls of smallClasses().benches.route.classes) if (cls.key !== "plain_question") tuning[cls.key] = null;
    const { root } = setup({ tuning });
    const { server, url, bodies } = await scriptedJudge();
    try {
      const r = await measure(root, url, "route");
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain("调门槛部分没能选出 routeReplyNoAt, routeReplyAt, routeCirclesAt, routeOwnerAt, routeDoneAt, consultsAt");
      expect(r.out).not.toContain("交给 I3 的六个门槛");
      expect(bodies).toHaveLength(30);
      const text = readFileSync(docOf(root), "utf8");
      expect(text).toContain('"chosen":{}');
      // No class has an answered post that should pass and one that should not: the floor is half the table's size a class.
      expect(text).toContain("证据不够（至少要 1 条应过和 1 条不应过的有效回答，这里 0 / 0）");
      // The real table's floor: 20 a class, so 10 answered posts of each kind.
      expect(wordings().thresholds.routeReplyAt!.rule).toContain("at least 10 answered posts that should pass and as many that should not");
    } finally {
      server.close();
    }
  });

  it("the bounds are the plan's: a bound written above the registered one is refused — nothing is sent, and three wrong endings never pass", async () => {
    // Held out: three true replies the judge settles (W1 would be 3).
    const settled = { circles: 0.05, reply: 0.3, owner: 0.05, done: 0.6, consults: 0.1 };
    const { root } = setup({ held: { plain_question: settled, proposal_yes_no: settled, counter_proposal: settled } });
    const { server, url, bodies } = await scriptedJudge();
    try {
      expect((await measure(root, url, "route")).code).toBe(0);
      const text = readFileSync(docOf(root), "utf8");
      // The skeleton's rows carry the registered bounds: W1 2, W2 8, W3 4, W4 9, W5 18 (the plan's numbers).
      expect(text).toMatch(/^\| W1 \|.*\| 2 \|$/m);
      expect(text).toMatch(/^\| W2 \|.*\| 8 \|$/m);
      expect(text).toMatch(/^\| W3 \|.*\| 4 \|$/m);
      expect(text).toMatch(/^\| W4 \|.*\| 9 \|$/m);
      expect(text).toMatch(/^\| W5 \|.*\| 18 \|$/m);
      // W1 raised to 3: refused by --check and by the held-out run, before anything of the held-out part is sent.
      writeFileSync(docOf(root), fillBounds(text, { W1: 3, W2: 8, W3: 4, W4: 9, W5: 18 }));
      const check = run(root, "--check");
      expect(check.status, check.out).toBe(1);
      expect(check.out).toContain("[bound] W1 的上限 3 超过了预先写好的 2");
      const raised = await measure(root, url, "route", "--heldout");
      expect(raised.code, raised.out).toBe(2);
      expect(raised.out).toContain("W1 的上限 3 超过了预先写好的 2");
      expect(bodies).toHaveLength(30);
      // A bound lower than the registered one is the controller's to set; at the registered 2, the three wrong endings FAIL.
      writeFileSync(docOf(root), fillBounds(text, { W1: 2, W2: 8, W3: 4, W4: 9, W5: 18 }));
      const held = await measure(root, url, "route", "--heldout");
      expect(held.code, held.out).toBe(1);
      expect(held.out).toMatch(/^W1 FAIL {2}routeDoneAt, routeCirclesAt {2}误判为谈完或绕圈（真值是 reply \/ owner）：3 \/ 15，上限 2$/m);
      expect(bodies).toHaveLength(45);
    } finally {
      server.close();
    }
  });

  it("a disputed item is in neither half: it is never sent, and the sizes are counted without it — a half short of its size must be replenished", async () => {
    // Seven items a class, the last one held out (15 held out in all).
    const { root, items } = setup({}, 7, 6, [0]);
    const { server, url, bodies } = await scriptedJudge();
    try {
      // The second labeller disagrees on one tuning `plain_question` (1 / 7): the sizes are counted without it.
      expect(run(root, "--check").status).toBe(0);
      const r = await measure(root, url, "route");
      expect(r.code, r.out).toBe(0);
      expect(bodies).toHaveLength(89);
      expect(bodies.some((b) => b.state.includes(String(items[0]!.text)))).toBe(false);
      const text = readFileSync(docOf(root), "utf8");
      expect(text).toContain("89 条（不含留出部分）");
      writeFileSync(docOf(root), fillBounds(text, { W1: 2, W2: 8, W3: 4, W4: 9, W5: 18 }));
      const held = await measure(root, url, "route", "--heldout");
      expect(held.code, held.out).toBe(0);
      expect(bodies).toHaveLength(104);
    } finally {
      server.close();
    }

    // The disputed item is held out: the held-out half is one short, and nothing is measured until it is replenished.
    const other = setup({}, 7, 6, [6]);
    const { server: s2, url: u2, bodies: b2 } = await scriptedJudge();
    try {
      const short = run(other.root, "--check");
      expect(short.status, short.out).toBe(1);
      expect(short.out).toContain("[held-out] 有分歧的样本不计入：留出要正好 15 条（上限是按 15 条写的），这里 14 条");
      const refused = await measure(other.root, u2, "route");
      expect(refused.code, refused.out).toBe(2);
      expect(refused.out).toContain("没有通过 --check");
      expect(b2).toHaveLength(0);
      // Replenished with a held-out post of its own, labelled by both.
      const more = [...routeBench(other.c, {}, 7, 6), { class: "plain_question", heldout: true, topic: "合成补开场", previous: ["合成补开场", "合成补上一条"], text: `合成补这一条${tags(byTruth("reply", false))}`, next: "reply", consults: false }];
      writeBench(other.root, other.c, "route", more);
      secondLabels(other.root, more, [6]);
      expect(run(other.root, "--compare").status).toBe(0);
      expect(run(other.root, "--check").status).toBe(0);
      expect((await measure(other.root, u2, "route")).code).toBe(0);
      const text = readFileSync(docOf(other.root), "utf8");
      writeFileSync(docOf(other.root), fillBounds(text, { W1: 2, W2: 8, W3: 4, W4: 9, W5: 18 }));
      expect((await measure(other.root, u2, "route", "--heldout")).code).toBe(0);
      expect(b2).toHaveLength(90 + 15);
      expect(b2.some((b) => b.state.includes(String(other.items[6]!.text)))).toBe(false);
      expect(b2.some((b) => b.state.includes("合成补这一条"))).toBe(true);
    } finally {
      s2.close();
    }
  });
});

// ---------- the continuation bench (J2, M2): errand-continues.jsonl, CONTINUES, --measure continues

describe("the continuation bench (J2)", () => {
  const cal = (root: string) => join(root, "app", "service", "calibration");
  const docOf = (root: string) => join(root, "docs", "acceptance", "errands", "calibration.md");
  type Row = { id: string; class: string; report: string; said: string; label: string; heldout: boolean };
  const shipped = (): Row[] => readFileSync(join(SERVICE, "calibration", "errand-continues.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Row);
  const langOf = (t: string) => (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(t) ? "ja" : /\p{Script=Han}/u.test(t) ? "zh" : /[A-Za-z]{2,}/.test(t) ? "en" : "");
  const failsWith = (rule: string, mutate: (root: string, c: Classes) => void, also?: string) => {
    const { root, c } = checkout();
    mutate(root, c);
    const r = run(root, "--check");
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(`[${rule}]`);
    if (also) expect(r.out).toContain(also);
  };
  const withItem = (root: string, c: Classes, n: number, change: (i: Item) => Item) => writeBench(root, c, "continues", goodBench("continues", c).map((i, k) => (k === n ? change(i) : i)));

  it("the table: twelve classes in order, four positive (answer) and eight negative (other), 240 items, 20 a class, half held out", () => {
    const b = REAL_CLASSES.benches.continues;
    expect(b.file).toBe("errand-continues.jsonl");
    expect(b.judgements).toEqual(["continues"]);
    expect([b.minItems, b.minHeldOut, b.perClass]).toEqual([240, 120, 20]);
    expect(b.minPerLanguage).toEqual({ zh: 100, ja: 50, en: 50 });
    expect(Object.keys(b.item!)).toEqual(["id", "class", "report", "said", "label", "heldout"]);
    expect(b.item!.label).toBe("answer | other");
    expect(b.classes.map((x) => [x.key, x.label])).toEqual([
      ["answer_plain", "answer"],
      ["answer_short", "answer"],
      ["answer_relay", "answer"],
      ["answer_with_else", "answer"],
      ["ack_only", "other"],
      ["ask_assistant", "other"],
      ["self_handle", "other"],
      ["new_topic", "other"],
      ["forbid", "other"],
      ["new_named_ask", "other"],
      ["about_other_report", "other"],
      ["hold", "other"],
    ]);
    const listed = readFileSync(join(SERVICE, "calibration", "errand-continues.jsonl.classes.txt"), "utf8").split("\n").filter((l) => l.trim() !== "");
    expect(listed.map((l) => l.split("\t")[0])).toEqual(b.classes.map((x) => x.key));
  });

  it("the shipped bench: 240 items, every class 20 with 10 held out, labelled by its class, ids unique, half Chinese and a quarter each Japanese and English", () => {
    const rows = shipped();
    const b = REAL_CLASSES.benches.continues;
    expect(rows).toHaveLength(240);
    expect(new Set(rows.map((r) => r.id)).size).toBe(240);
    for (const cls of b.classes) {
      const mine = rows.filter((r) => r.class === cls.key);
      expect(mine, cls.key).toHaveLength(20);
      expect(mine.filter((r) => r.heldout), cls.key).toHaveLength(10);
      for (const r of mine) expect(r.label, r.id).toBe(cls.label);
    }
    const langs: Record<string, number> = { zh: 0, ja: 0, en: 0 };
    for (const r of rows) {
      expect(langOf(r.said), r.id).toBe(langOf(r.report));
      langs[langOf(r.report)]!++;
    }
    expect(langs).toEqual({ zh: 120, ja: 60, en: 60 });
    // Per class too: ten Chinese, five Japanese, five English.
    for (const cls of b.classes) expect(rows.filter((r) => r.class === cls.key).map((r) => langOf(r.report)).sort().join(","), cls.key).toBe("en,en,en,en,en,ja,ja,ja,ja,ja,zh,zh,zh,zh,zh,zh,zh,zh,zh,zh");
    // A report is one to four sentences.
    for (const r of rows) {
      const sentences = r.report.split(/[。！？!?]|\.(?=\s|$)/).filter((s) => s.trim() !== "").length;
      expect(sentences, r.id).toBeGreaterThanOrEqual(1);
      expect(sentences, r.id).toBeLessThanOrEqual(4);
    }
    // The real checkout's --check reads it whole.
    const real = run(join(SERVICE, "..", ".."), "--check");
    expect(real.out, real.out).toContain("[continues] errand-continues.jsonl：240 条（留出 120）；语言：中文 120，日文 60，英文 60");
    expect(real.status, real.out).toBe(0);
  });

  it("--check: an item labelled against its class, a class not exactly its size or not half held out, a duplicate id, two languages in one item, a language under its least, the classes file", () => {
    failsWith("label", (root, c) => withItem(root, c, 0, (i) => ({ ...i, label: "other" })), '类别 answer_plain 的 label 要是 "answer"');
    failsWith("label", (root, c) => withItem(root, c, 0, (i) => ({ ...i, label: "yes" })), '"answer" 或 "other"');
    failsWith("size", (root, c) => writeBench(root, c, "continues", goodBench("continues", c).filter((_, k) => k !== 0)), "类别 answer_plain 要正好 2 条");
    failsWith("held-out", (root, c) => withItem(root, c, 0, (i) => ({ ...i, heldout: true })), "类别 answer_plain 要正好留出一半");
    failsWith("duplicate", (root, c) => withItem(root, c, 1, (i) => ({ ...i, id: "c0" })), "id c0");
    failsWith("language", (root, c) => withItem(root, c, 0, (i) => ({ ...i, said: "Saturday works" })), "要是同一种语言");
    failsWith("shape", (root, c) => withItem(root, c, 0, (i) => ({ ...i, text: "多出来的" })), "多出 text");
    failsWith("language", (root, c) => {
      c.benches.continues.minPerLanguage = { zh: 0, ja: 1, en: 0 };
      writeFileSync(join(cal(root), "errand-classes.json"), JSON.stringify(c));
    }, "日文的样本要至少 1 条");
    failsWith("class", (root, c) => writeContinuesClassesFile(root, c, c.benches.continues.classes.map((x) => x.key).reverse()), "errand-continues.jsonl.classes.txt");
    failsWith("class", (root) => rmSync(join(cal(root), "errand-continues.jsonl.classes.txt")), "缺少 errand-continues.jsonl.classes.txt");
  }, 60_000);

  it("--wordings exports CONTINUES: the controller's question, seven options in order, positive answer, state { report, said }, continuesAt by the lowest step with zero wrong pass; judge.ts holds it", () => {
    const w = wordings();
    const x = w.wordings.CONTINUES!;
    expect(x).toMatchObject({ type: "choice", key: "continues", positive: ["answer"], thresholds: ["continuesAt"] });
    expect(Object.keys(x.options!)).toEqual(["answer", "ack_only", "to_assistant", "new_topic", "forbid", "other_person", "later"]);
    expect(x.state).toMatchObject({ form: "json", template: "JSON.stringify({ report, said })" });
    expect(Object.keys(x.state.fields)).toEqual(["report", "said"]);
    expect(x.score).toContain("P(answer)");
    expect(w.thresholds.continuesAt).toEqual({ wording: "CONTINUES", rule: "the lowest step with zero wrong pass" });
    // A drifted option, the options' order, the positive, the state: each fails against judge.ts.
    const { root } = checkout();
    mkdirSync(join(root, "app", "service", "src", "errands"), { recursive: true });
    const judgeTs = join(root, "app", "service", "src", "errands", "judge.ts");
    const mine = (f: (y: Wording) => Wording) => (name: string, y: Wording) => (name === "CONTINUES" ? f(y) : y);
    const cases: Array<[(name: string, y: Wording) => Wording, string]> = [
      [mine((y) => ({ ...y, options: { ...y.options!, ack_only: y.options!.ack_only!.replace("谢谢助手", "谢谢") } })), "option ack_only"],
      [mine((y) => ({ ...y, options: Object.fromEntries(Object.entries(y.options!).reverse()) })), "的顺序"],
      [mine((y) => ({ ...y, positive: ["ack_only"] })), 'positive: ["answer"]'],
      [mine((y) => ({ ...y, state: { ...y.state, fields: { said: y.state.fields.said!, report: y.state.fields.report! } } })), "[wording] CONTINUES_STATE"],
    ];
    for (const [change, want] of cases) {
      writeFileSync(judgeTs, fakeJudgeTs(w, change));
      const r = run(root, "--check");
      expect(r.status, r.out).toBe(1);
      expect(r.out).toContain(want);
    }
    writeFileSync(judgeTs, fakeJudgeTs(w));
    expect(run(root, "--check").status).toBe(0);
    // The real judge.ts holds it (the real checkout's --check compares every wording).
    expect(readFileSync(join(SERVICE, "src", "errands", "judge.ts"), "utf8")).toContain(JSON.stringify(x.instructions));
  }, 60_000);

  const measure = (root: string, url: string, ...args: string[]) =>
    new Promise<{ code: number; out: string }>((done) => {
      execFile(process.execPath, [SCRIPT, "--root", root, "--measure", ...args], { env: { ...process.env, JUDGE_URL: url, JUDGE_KEY: "sk-synthetic-key-never-shown" }, encoding: "utf8" }, (e, stdout, stderr) =>
        done({ code: e ? Number(e.code ?? 1) : 0, out: `${stdout}${stderr}` }),
      );
    });
  /** A whole CONTINUES answer as tags for the scripted judge: P(answer) = p, the rest on ack_only — all seven options. */
  const tags = (p: number) =>
    `continues.answer=${p} continues.ack_only=${Math.round((1 - p) * 100) / 100} continues.to_assistant=0 continues.new_topic=0 continues.forbid=0 continues.other_person=0 continues.later=0`;

  it("--measure continues: one call per item, the CONTINUES choice over { report, said }, tuning part only; a cut-off answer is no answer; continuesAt the lowest step with zero wrong pass; the placeholder replaced; the held-out part waits for C1, C2", async () => {
    const { root, c } = checkout();
    const classes = c.benches.continues.classes;
    // Tuning: positives 0.9, 0.9, 0.8, 0.6; negatives 0.5, 0.3, 0.1 ×5, and one cut off (0.95 over two options only: no answer).
    const pos = [0.9, 0.9, 0.8, 0.6];
    const neg = [0.5, 0.3, 0.1, 0.1, 0.1, 0.1, 0.1];
    const items: Item[] = classes.flatMap((cls, k) => {
      const tuning = cls.label === "answer" ? tags(pos[k]!) : k - 4 < neg.length ? tags(neg[k - 4]!) : "continues.answer=0.95 continues.ack_only=0.05";
      return [
        { id: `t${k}`, class: cls.key, report: `合成转述${k}：周六来吗`, said: `合成回话${k} ${tuning}`, label: cls.label, heldout: false },
        { id: `h${k}`, class: cls.key, report: `合成留出转述${k}`, said: `合成留出回话${k}`, label: cls.label, heldout: true },
      ];
    });
    writeBench(root, c, "continues", items);
    mkdirSync(dirname(docOf(root)), { recursive: true });
    const history = "## 用已被取代的问法测得的结果（历史）";
    writeFileSync(docOf(root), `# x\n\n<!-- errands:continues:tuning:pending -->\n## continues：调门槛部分\n\nnot measured yet\n<!-- /errands:continues:tuning:pending -->\n\n${history}\n`);
    const w = wordings().wordings.CONTINUES!;
    const { server, url, bodies } = await scriptedJudge();
    try {
      const r = await measure(root, url, "continues");
      expect(r.code, r.out).toBe(0);
      expect(bodies).toHaveLength(12);
      for (const b of bodies) {
        expect(Object.keys(b.questions)).toEqual(["continues"]);
        expect(b.questions.continues).toEqual({ type: "choice", instructions: w.instructions, criteria: w.options });
        const state = JSON.parse(b.state) as Record<string, string>;
        expect(Object.keys(state)).toEqual(["report", "said"]);
        expect(state.report).not.toContain("留出");
      }
      const text = readFileSync(docOf(root), "utf8");
      expect(text).not.toContain("not measured yet");
      expect(text).not.toContain(":pending");
      expect(text.indexOf("<!-- errands:continues:tuning -->")).toBeLessThan(text.indexOf(history));
      expect(text).toContain(`问法 hash：CONTINUES \`${w.hash}\``);
      expect(text).toContain("应过 4，不应过 7，没有答案 1");
      expect(text).toContain("| 0.50 | 1 | 0 |");
      expect(text).toContain("| 0.55 | 0 | 0 |");
      expect(text).toContain("| 0.65 | 0 | 1 |");
      expect(text).toContain("按规则选的门槛（错放为 0 的最低一格）：0.55，此时错放 0 / 7，错拦 0 / 4");
      expect(text).toContain('"rules":{"continuesAt":"lowest"}');
      expect((await measure(root, url, "continues", "--heldout")).out).toContain("还没有写 C1, C2");
    } finally {
      server.close();
    }
  });

  it("the shipped calibration.md has the continues section as measured (2026-12-05), and its two bounds", () => {
    const doc = readFileSync(join(SERVICE, "..", "..", "docs", "acceptance", "errands", "calibration.md"), "utf8").replace(/\r\n/g, "\n");
    expect(doc).toContain("## continues：调门槛部分");
    expect(doc).not.toContain("<!-- errands:continues:tuning:pending -->");
    expect(doc).toMatch(/^| C1 | continuesAt | .* | 2 |$/m);
    expect(doc).toMatch(/^| C2 | continuesAt | .* | 4 |$/m);
    expect(doc).toMatch(/^| `continuesAt` | 0.95 | `[0-9a-f]{16}` |$/m);
  });
});
