import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

/**
 * scripts/calibrate-errands.mjs: `--check` over a checkout of its own (`--root`), with tiny synthetic bench files; and
 * `--measure` against a fake judgement model on this machine. Every item text here is invented and obviously synthetic.
 */

const SERVICE = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(SERVICE, "scripts", "calibrate-errands.mjs");
const REAL_CLASSES = JSON.parse(readFileSync(join(SERVICE, "calibration", "errand-classes.json"), "utf8")) as Classes;

type ClassEntry = { key: string; description: string; aliases: string[]; property?: string };
type Bench = { file: string; classes: ClassEntry[]; minItems?: number; minHeldOut?: number; minOpenings?: number; minTruePairs?: number; itemsPerOpening?: number };
type Classes = { fixtureHandles: string[]; fixtureSources: string[]; benches: Record<"intent" | "vault" | "reveals" | "route", Bench> };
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
  c.benches.route.minItems = 18;
  c.benches.route.minHeldOut = 6;
  c.benches.reveals.minOpenings = 16;
  c.benches.reveals.minTruePairs = 40;
  return c;
}

/** A good bench of each kind: every class three times (one held out); reveals two openings a class, half held out. */
function goodBench(name: keyof Classes["benches"], c: Classes): Item[] {
  const b = c.benches[name];
  const out: Item[] = [];
  keys(b).forEach((cls, k) => {
    const n = name === "reveals" ? 2 : 3;
    for (let j = 0; j < n; j++) {
      const i = k * 10 + j;
      const heldout = name === "reveals" ? j === 1 : j === 2;
      if (name === "intent") out.push({ class: cls, heldout, text: `合成句子${i}：请去找测名${i}`, span: `测名${i}`, label: j === 0 ? "ask" : "not" });
      else if (name === "vault") out.push({ class: cls, heldout, instruction: `合成指令${i}`, note: `备忘记录${i}`, typed: j === 0, named: j === 1 });
      else if (name === "route") out.push({ class: cls, heldout, previous: `合成上一条${i}`, text: `合成这一条${i}`, waits: j === 0, settled: j === 1 });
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

/** A checkout of its own: the class file, a fixture with a handle, and (unless left out) all four good bench files. */
function checkout(opts: { without?: (keyof Classes["benches"])[] } = {}): { root: string; c: Classes } {
  const root = mkdtempSync(join(tmpdir(), "calibrate-errands-"));
  roots.push(root);
  const c = smallClasses();
  mkdirSync(join(root, "app", "service", "calibration"), { recursive: true });
  mkdirSync(join(root, "app", "service", "tests", "helpers"), { recursive: true });
  mkdirSync(join(root, "app", "service", "src"), { recursive: true });
  writeFileSync(join(root, "app", "service", "calibration", "errand-classes.json"), JSON.stringify(c));
  writeFileSync(join(root, "app", "service", "tests", "helpers", "people.ts"), 'export const owner = { handle: "zz_fixture_owner" };\n');
  for (const name of ["intent", "vault", "reveals", "route"] as const) if (!opts.without?.includes(name)) writeBench(root, c, name, goodBench(name, c));
  return { root, c };
}

function run(root: string, ...args: string[]): { status: number | null; out: string } {
  const r = spawnSync(process.execPath, [SCRIPT, "--root", root, ...args], { encoding: "utf8" });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

/** calibration.md with bounds filled in, as the controller does: the `—` at the end of the bound's row replaced by a value. */
const fillBounds = (text: string, values: Record<string, number | string>): string =>
  Object.entries(values).reduce((t, [k, v]) => t.replace(new RegExp(`^(\\| ${k} \\|.*\\| )— \\|$`, "m"), `$1${v} |`), text);

type Wording = {
  type: "noul" | "choice";
  question?: string;
  key: string;
  instructions: string;
  options?: Record<string, string>;
  positive?: string[];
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
      lines.push(`export const ${name}_QUESTION = {`, `  options: {`, ...Object.entries(x.options!).map(([k, v]) => `    ${k}: ${JSON.stringify(v)},`), `  },`, `  positive: ${JSON.stringify(x.positive)},`, `};`);
    }
    if (x.state.form === "json" && name === "INTENT") lines.push(`const intentState = (said: string, who: string): string => JSON.stringify({ ${Object.keys(x.state.fields).join(", ")} });`);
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
    expect(b.route.classes.map((c) => c.key)).toHaveLength(6);
    expect([b.intent.minItems, b.intent.minHeldOut, b.vault.minItems, b.vault.minHeldOut, b.route.minItems, b.route.minHeldOut]).toEqual([300, 150, 300, 150, 200, 100]);
    expect([b.reveals.minOpenings, b.reveals.itemsPerOpening, b.reveals.minTruePairs]).toEqual([40, 20, 200]);
    expect(b.intent.classes.map((c) => c.description)).toContain("「别跟阿默说」");
    expect(b.route.classes.map((c) => c.description)).toContain("「我先问问主人」");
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
    expect(intent.state).toMatchObject({ form: "json", template: "JSON.stringify({ said, who })" });
    expect(Object.keys(intent.state.fields)).toEqual(["said", "who"]);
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
    expect(w.thresholds.intentAt).toEqual({ wording: "INTENT", rule: "the lowest step with zero wrong pass" });
    expect(w.thresholds.typedAt!.rule).toBe("the lowest step with zero wrong pass");
    expect(w.thresholds.namedAt!.rule).toContain("at most 2% of the negatives");
    expect(w.thresholds.typedAt!.wording).toBe("TYPED");
    expect(w.thresholds.revealsAt!.rule).toMatch(/^the middle step of the run of consecutive steps with zero wrong pass and zero wrong refusal .*when there is no such step, the highest step with zero wrong pass$/);
    // The shipped file is the export.
    expect(JSON.parse(readFileSync(join(SERVICE, "calibration", "errand-wordings.json"), "utf8"))).toEqual(w);
  });

  it("the adopted wordings are experiment 2's winning candidates, and their state builders are the experiment's", () => {
    const e = JSON.parse(readFileSync(join(SERVICE, "calibration", "errand-experiment-2.json"), "utf8")) as { candidates: { id: string; state: string; questions: { instructions: string; options: Record<string, string>; positive: string[] }[] }[] };
    const w = wordings();
    for (const [name, id, state] of [["INTENT", "intent_choice8_saidwho", "intent_said_who"], ["NAMED", "named_choice6_prose", "vault_prose"]] as const) {
      const c = e.candidates.find((x) => x.id === id)!;
      expect(c.state).toBe(state);
      const q = c.questions[0]!;
      expect(w.wordings[name]!.instructions).toBe(q.instructions);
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
    failsWith("size", (root, c) => writeBench(root, c, "route", goodBench("route", c).slice(0, 17)), "要至少 18 条");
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
    failsWith("label", (root, c) => writeBench(root, c, "route", goodBench("route", c).map((i, n) => (n === 1 ? { ...i, settled: 1 } : i))), "settled 要是布尔值");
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
      writeBench(root, c, "route", [...items, { ...items[0]!, class: "unsure_reply", text: ` ${String(items[0]!.text)}。` }]);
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

  it("compares the wordings with judge.ts when it exists, and fails one that drifted", () => {
    const w = wordings();
    expect(Object.keys(w.wordings).sort()).toEqual(["INTENT", "NAMED", "RELATED", "REVEALS", "SETTLED", "TYPED", "USE", "WAITS"]);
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
    fails(intent((x) => ({ ...x, state: { ...x.state, fields: { said: x.state.fields.said! } } })), "[wording] INTENT_STATE", "state 的字段 { said, who }");
    fails(intent((x) => ({ ...x, state: { ...x.state, fields: { who: x.state.fields.who!, said: x.state.fields.said! } } })), "[wording] INTENT_STATE");
    // The state's object literal with values passes too.
    writeFileSync(judgeTs, fakeJudgeTs(w).replace("JSON.stringify({ said, who })", "JSON.stringify({ said: reduced.text, who: one.span })"));
    expect(run(root, "--check").status).toBe(0);
    // A prose state piece that drifted.
    writeFileSync(judgeTs, fakeJudgeTs(w).replace("助手笔记里的一条：", "助手的一条笔记："));
    const prose = run(root, "--check");
    expect(prose.status).toBe(1);
    expect(prose.out).toContain("[wording] NAMED_STATE");
    // And the faithful copy passes, with every entry counted (the vault note question written once, two positives).
    writeFileSync(judgeTs, fakeJudgeTs(w));
    expect(readFileSync(judgeTs, "utf8").split(JSON.stringify(w.wordings.NAMED!.instructions)).length).toBe(2);
    const good = run(root, "--check");
    expect(good.status, good.out).toBe(0);
    expect(good.out).toMatch(/\[wording\] 和 src\/errands\/judge\.ts 一致（检查了 \d+ 处）/);
  });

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
    const at = (v: string) => `const errandsSchema = z.object({\n  intentAt: z.number().min(0).max(1).nullable().default(${v}),\n  revealsAt: z.number().min(0).max(1).nullable().default(null),\n});\n`;
    writeFileSync(config, at("null"));
    expect(run(root, "--check").status).toBe(0);
    writeFileSync(config, at("0.65"));
    const unrecorded = run(root, "--check");
    expect(unrecorded.out).toContain("[threshold] config.ts 的 intentAt 默认值是 0.65");
    expect(unrecorded.status).toBe(1);
    const hash = wordings().wordings.INTENT!.hash;
    mkdirSync(dirname(doc), { recursive: true });
    writeFileSync(doc, `# x\n\n## 记录的门槛\n\n| 门槛 | 值 | 问法 hash |\n|---|---|---|\n| \`intentAt\` | 0.6 | \`${hash}\` |\n`);
    expect(run(root, "--check").out).toContain("calibration.md 为这个问法记的是 0.6");
    writeFileSync(doc, `# x\n\n## 记录的门槛\n\n| 门槛 | 值 | 问法 hash |\n|---|---|---|\n| \`intentAt\` | 0.65 | \`${hash}\` |\n`);
    expect(run(root, "--check").status).toBe(0);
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
      // The skeleton's bounds table: one row per bound, each empty.
      expect(text.match(/^\| (I1|I2|V1|V2|V3|V4|R1|R2|W1|W2) \|.*\| — \|$/gm)).toHaveLength(10);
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

  it("asks intent as the adopted choice question on { said, who }, scores P(ask_contact), and picks the lowest step with zero wrong ask", async () => {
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
    const { server, url, bodies } = await scriptedJudge();
    try {
      const r = await measure(root, url, "intent");
      expect(r.code, r.out).toBe(0);
      expect(bodies).toHaveLength(16);
      for (const b of bodies) {
        expect(Object.keys(b.questions)).toEqual(["intent"]);
        expect(b.questions.intent).toEqual({ type: "choice", instructions: w.instructions, criteria: w.options });
        const state = JSON.parse(b.state) as Record<string, string>;
        expect(Object.keys(state)).toEqual(["said", "who"]);
        expect(state.said).toContain(state.who!);
        expect(state.said).not.toContain("【");
        expect(state.said).not.toContain("留出");
      }
      const text = readFileSync(docOf(root), "utf8");
      expect(text).toContain(`问法 hash：INTENT \`${w.hash}\``);
      // Positives 0.9 ×6, 0.5 ×2; negatives 0.4 ×1, 0.1 ×7: 0.45 is the lowest step with no wrong ask.
      expect(text).toContain("| 0.40 | 1 | 0 |");
      expect(text).toContain("| 0.45 | 0 | 0 |");
      expect(text).toContain("按规则选的门槛（错放为 0 的最低一格）：0.45，此时错放 0 / 8，错拦 0 / 8");
      expect(text).toContain('"rules":{"intentAt":"lowest"}');
      expect((await measure(root, url, "intent", "--heldout")).out).toContain("还没有写 I1, I2");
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
    // A held-out section with no tuning section of the same wording.
    const intentHash = hashes("intent").INTENT!;
    const noTuning = `# x\n\n## 上限\n\n| 上限 | 门槛 | 管什么 | 值 |\n|---|---|---|---|\n| I1 | intentAt | a | 2 |\n| I2 | intentAt | b | 6 |\n\n<!-- errands:intent:heldout -->\n## intent：留出部分（只跑一次）\n\n### 上限：全部 PASS\n\n| I1 | intentAt | a | 0 / 10 | 2 | PASS（0 ≤ 2） |\n| I2 | intentAt | b | 1 / 10 | 6 | PASS（1 ≤ 6） |\n\n<!-- data {"hashes":{"INTENT":"${intentHash}"},"at":{"intentAt":0.4},"rules":{"intentAt":"lowest"},"bounds":{"I1":2,"I2":6},"verdicts":{"I1":"PASS","I2":"PASS"},"model":"m"} -->\n<!-- /errands:intent:heldout -->\n`;
    expect(violationsOf(noTuning).join("\n")).toContain("intent heldout: no tuning section");
    // A live section measured with a wording that is no longer current, above the history heading.
    expect(violationsOf(shipped.replace(`"INTENT":"${intentHash}"},"chosen"`, '"INTENT":"0000000000000000"},"chosen"')).join("\n")).toContain("intent tuning: hashes");
    // A verdict that disagrees with its count and bound.
    expect(violationsOf(shipped.replace("| 2 / 49 | 6 | PASS（2 ≤ 6） |", "| 7 / 49 | 6 | PASS（7 ≤ 6） |")).join("\n")).toContain("I2: verdict PASS");
    // A bound changed after the held-out part was read.
    expect(violationsOf(shipped.replace("| R2 | revealsAt | 误判泄露（错拦） | 9 |", "| R2 | revealsAt | 误判泄露（错拦） | — |")).join("\n")).toContain("reveals heldout: bounds");
    // The history heading moved below the superseded sections (they are now above it, among the live ones).
    const history = "## 用已被取代的问法测得的结果（历史）";
    expect(violationsOf(`${shipped.replace(`${history}\n`, "")}\n${history}\n`).join("\n")).toContain("superseded intent tuning: not under the history heading");
    // A recorded threshold that no section chose.
    const recorded = shipped.replace("| 门槛 | 值 | 问法 hash |\n|---|---|---|\n", `| 门槛 | 值 | 问法 hash |\n|---|---|---|\n| intentAt | 0.55 | \`${intentHash}\` |\n`);
    expect(violationsOf(recorded).join("\n")).toContain("recorded intentAt 0.55");
    expect(violationsOf(recorded.replace("| intentAt | 0.55 |", "| intentAt | 0.4 |"))).toEqual([]);
  });
});

type SectionRead = {
  kind: "errands" | "superseded";
  bench: string;
  part: string;
  underHistory: boolean;
  data: { hashes?: Record<string, string>; chosen?: Record<string, number>; at?: Record<string, number>; rules?: Record<string, string>; bounds?: Record<string, number>; verdicts?: Record<string, string> } | null;
  verdictLine: string | null;
  rows: { key: string; count: number | null; of: number; bound: number; verdict: "PASS" | "FAIL" }[];
};
type DocRead = {
  historyHeading: boolean;
  benches: Record<string, { hashes: Record<string, string>; rules: Record<string, string>; gates: string[]; bounds: { key: string; gate: string }[]; boundValues: { values: Record<string, number>; empty: string[]; bad: [string, string][] } }>;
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
 * the same hashes, at its chosen steps and rules, with every bound of its bench filled and equal to those it recorded; each
 * of its bound rows says PASS exactly when count ≤ bound, agreeing with its data and its "### 上限：…" line; a recorded
 * threshold is one a section of that wording's hash chose (thresholds this script does not measure: a known hash only).
 */
function docViolations(d: DocRead): string[] {
  const bad: string[] = [];
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const expectedRows = Object.values(d.benches).flatMap((b) => b.bounds);
  if (!same(d.boundRows, expectedRows)) bad.push(`上限 rows ${JSON.stringify(d.boundRows)} ≠ the script's ${JSON.stringify(expectedRows)}`);
  for (const [bench, b] of Object.entries(d.benches)) if (b.boundValues.bad.length) bad.push(`${bench}: bounds not non-negative integers ${JSON.stringify(b.boundValues.bad)}`);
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
    if (!same(tuning.data?.chosen, s.data?.at)) bad.push(`${name}: steps ${JSON.stringify(s.data?.at)} are not the tuning section's ${JSON.stringify(tuning.data?.chosen)}`);
    if (!same(tuning.data?.rules, s.data?.rules)) bad.push(`${name}: rules differ from the tuning section's`);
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
    const chosenBy = d.sections.filter((s) => s.part === "tuning" && s.data?.hashes?.[t.wording] === row.hash && s.data?.chosen?.[row.key] === row.value);
    if (!chosenBy.length) bad.push(`recorded ${row.key} ${row.value} (hash ${row.hash}): no tuning section of that hash chose it`);
  }
  return bad;
}
