import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

type Wordings = { wordings: Record<string, { text: string; hash: string }>; pieces: { name: string; raw: string }[] };
const wordings = (): Wordings => JSON.parse(spawnSync(process.execPath, [SCRIPT, "--wordings"], { encoding: "utf8" }).stdout) as Wordings;

/** A judge.ts holding every wording as a double-quoted constant and every template piece in a template literal. */
function fakeJudgeTs(w: Wordings, change?: (name: string, text: string) => string): string {
  const lines = Object.entries(w.wordings).map(([name, { text }]) => `export const ${name} = ${JSON.stringify(change ? change(name, text) : text)};`);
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
    writeFileSync(judgeTs, fakeJudgeTs(w, (name, text) => (name === "REVEALS" ? text.replace("拿不准的，这句话对。", "拿不准的，这句话不对。") : text)));
    const bad = run(root, "--check");
    expect(bad.out).toContain("[wording] REVEALS");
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
      expect(text).toContain("按规则选的门槛（错放为 0 的最高一格）：0.90");
      // The held-out part waits for the bounds, then runs once.
      expect((await measure(root, url, "reveals", "--heldout")).out).toContain("还没有写 R1, R2");
      writeFileSync(doc, text.replace("| R1 | revealsAt | 漏判泄露（pass） | — |", "| R1 | revealsAt | 漏判泄露（pass） | 0 |").replace("| R2 | revealsAt | 误判泄露（refuse） | — |", "| R2 | revealsAt | 误判泄露（refuse） | 2 |"));
      const held = await measure(root, url, "reveals", "--heldout");
      expect(held.code).toBe(0);
      expect(readFileSync(doc, "utf8")).toContain("<!-- errands:reveals:heldout -->");
      expect((await measure(root, url, "reveals", "--heldout")).out).toContain("只跑一次");
    } finally {
      server.close();
    }
  });

  it("asks the vault bench batched (up to 20 notes a call) and single, both in the notes pass's form", async () => {
    const { root } = checkout();
    const { server, url, bodies } = await fakeJudge();
    try {
      const r = await measure(root, url, "vault");
      expect(r.code).toBe(0);
      const single = bodies.filter((b) => Object.keys(b.questions).length === 3);
      const batched = bodies.filter((b) => Object.keys(b.questions).length > 3);
      expect(single).toHaveLength(18);
      // Each instruction's one note, filled with the part's 17 other notes (none shares a tie unit with it): 18 notes, 54 questions.
      expect(batched).toHaveLength(18);
      for (const b of batched) expect(Object.keys(b.questions)).toHaveLength(54);
      for (const b of bodies) {
        const state = JSON.parse(b.state) as { instruction: string; notes: Record<string, string> };
        expect(Object.keys(state.notes).length).toBeLessThanOrEqual(20);
        expect(Object.keys(b.questions).sort()).toEqual(Object.keys(state.notes).flatMap((k) => [`named_${k}`, `related_${k}`, `typed_${k}`]).sort());
      }
      const text = readFileSync(join(root, "docs", "acceptance", "errands", "calibration.md"), "utf8");
      expect(text).toContain("（typed，20 条一次）");
      expect(text).toContain("（named，一条一次）");
      expect(text).toContain("20 条一次 和 一条一次 的比较（X4）");
    } finally {
      server.close();
    }
  });
});
