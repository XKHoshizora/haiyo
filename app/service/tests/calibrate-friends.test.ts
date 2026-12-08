import { execFile, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

/**
 * scripts/calibrate-friends.mjs (Agent friends, step A tasks 7 and 8): `--check` on this checkout and on a checkout of its own
 * (`--root`: the real bench files, one thing changed at a time); `--measure` against a fake judgement model on this machine. The real
 * judgement model is never called here.
 */

const SERVICE = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(SERVICE, "scripts", "calibrate-friends.mjs");
const FILES = [
  "calibration/friend-classes.json",
  "calibration/friend-wordings.json",
  "calibration/friend-continue.jsonl",
  "calibration/friend-start.jsonl",
  "src/agents/friends/continue.ts",
  "src/agents/friends/start.ts",
  "src/config.ts",
];
type Turn = [string, string, string, string];
type Item = { id: string; class: string; lang: string; heldout: boolean; a: string; b: string; oa: string; ob: string; turns?: Turn[]; tail?: Array<[string, string]>; label?: string; ended?: string; quietHours?: number };

const roots: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
  for (const s of servers.splice(0)) await new Promise((done) => s.close(done));
});

/** A checkout of its own: the files the script reads, as they are here. */
function checkout(): string {
  const root = mkdtempSync(join(tmpdir(), "friends-bench-"));
  roots.push(root);
  for (const f of FILES) {
    mkdirSync(dirname(join(root, "app", "service", f)), { recursive: true });
    cpSync(join(SERVICE, f), join(root, "app", "service", f));
  }
  return root;
}
const at = (root: string, f: string): string => join(root, "app", "service", f);
const docOf = (root: string): string => join(root, "docs", "acceptance", "agent-friends", "calibration.md");
const items = (root: string, bench: "continue" | "start"): Item[] =>
  readFileSync(at(root, `calibration/friend-${bench}.jsonl`), "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as Item);
const writeItems = (root: string, bench: "continue" | "start", list: Item[]): void => writeFileSync(at(root, `calibration/friend-${bench}.jsonl`), `${list.map((v) => JSON.stringify(v)).join("\n")}\n`);
function edit(root: string, f: string, from: string | RegExp, to: string): void {
  const text = readFileSync(at(root, f), "utf8");
  const next = text.replace(from, () => to);
  expect(next).not.toBe(text);
  writeFileSync(at(root, f), next);
}
const run = (args: string[], env: Record<string, string> = {}) => {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env: { ...process.env, JUDGE_URL: "", JUDGE_KEY: "", JUDGE_MODEL: "", ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const check = (root: string) => run(["--check", "--require-all", "--root", root]);
const runAsync = (args: string[], env: Record<string, string>): Promise<{ code: number; out: string; err: string }> =>
  new Promise((done) => {
    execFile(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env: { ...process.env, JUDGE_MODEL: "", ...env } }, (e, out, err) => done({ code: e ? ((e as { code?: number }).code ?? 1) : 0, out, err }));
  });

/** A fake judgement model: answers every call with `answer(body)` and keeps what it was sent. */
async function fakeJudge(answer: (body: { questions: Record<string, { criteria: Record<string, string> }> }, n: number) => unknown) {
  const calls: Array<{ auth: string | undefined; body: { model: string; state: string; questions: Record<string, { type: string; instructions: string; criteria: Record<string, string> }> } }> = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw);
      calls.push({ auth: req.headers.authorization, body });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(answer(body, calls.length)));
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/judge`, calls };
}
/** Every option's probability: the first Agent option `p`, nobody the rest. */
const fixed = (p: number) => (body: { questions: Record<string, { criteria: Record<string, string> }> }) => {
  const [key, q] = Object.entries(body.questions)[0]!;
  const agents = Object.keys(q.criteria).filter((k) => k !== "nobody");
  return { answers: { [key]: { probabilities: Object.fromEntries([...agents.map((k, i) => [k, i === 0 ? p : 0]), ["nobody", 1 - p]]) } } };
};
const KEY = "sk-test-friends-bench-key";

describe("calibrate-friends --check", () => {
  it("passes on this checkout: both benches whole, the wordings the service's, both thresholds closed", () => {
    const r = run(["--check", "--require-all"]);
    expect([r.code, r.err]).toEqual([0, ""]);
    // 150 short conversations and 45 long ones (fcl-*); 96 short tails and 30 cut from the long chats (fsl-*).
    expect(r.out).toContain("friend-continue.jsonl: 195 条，留出 98");
    expect(r.out).toContain("friend-start.jsonl: 126 条，留出 63");
    expect(r.out).toMatch(/continueAt: null/);
    expect(r.out).toMatch(/startAt: null/);
    // The file of wordings is what --wordings prints.
    expect(readFileSync(join(SERVICE, "calibration", "friend-wordings.json"), "utf8").trim()).toBe(run(["--wordings"]).out.trim());
  });

  it("a bench file not written yet is pending, and a failure only under --require-all", () => {
    const root = checkout();
    rmSync(at(root, "calibration/friend-start.jsonl"));
    const soft = run(["--check", "--root", root]);
    expect(soft.code).toBe(0);
    expect(soft.out).toContain("friend-start.jsonl: missing (pending)");
    expect(check(root).code).toBe(1);
  });

  it("no name is on both halves", () => {
    const root = checkout();
    const list = items(root, "continue");
    const tune = list.find((v) => !v.heldout)!;
    const held = list.find((v) => v.heldout && v.lang === tune.lang)!;
    held.oa = tune.oa;
    writeItems(root, "continue", list);
    const r = check(root);
    expect(r.code).toBe(1);
    expect(r.err).toContain("[split]");
    expect(r.err).toContain("在两半都有");
  });

  it("no sentence is on both halves, whatever the names in it and its punctuation; and none twice on one half", () => {
    const root = checkout();
    const list = items(root, "continue");
    const tune = list.find((v) => !v.heldout && v.turns!.some((t) => t[1].includes(v.b)))!;
    const row = tune.turns!.find((t) => t[1].includes(tune.b))!;
    const held = list.find((v) => v.heldout && v.lang === tune.lang)!;
    // The same sentence with the other half's name in it and other punctuation.
    held.turns![0]![1] = row[1].split(tune.b).join(held.b).replace(/[，。]/g, " ! ");
    held.turns![0]![1] = held.turns![0]![1].split(tune.a).join(held.a);
    writeItems(root, "continue", list);
    const r = check(root);
    expect(r.code).toBe(1);
    expect(r.err).toContain("[split]");
    expect(r.err).toContain("有一句相同的话，分在两半");

    const again = checkout();
    const starts = items(again, "start");
    const [x, y] = starts.filter((v) => !v.heldout && v.lang === "zh");
    y!.tail![0]![1] = x!.tail![0]![1];
    writeItems(again, "start", starts);
    const r2 = check(again);
    expect(r2.code).toBe(1);
    expect(r2.err).toContain("[duplicate]");
  });

  it("a turn's label follows the rule of who may be asked", () => {
    const cases: Array<[(v: Item[]) => void, string]> = [
      // After an Agent's message that Agent is no option.
      [(v) => void (v.find((x) => x.turns![0]![0] === "a")!.turns![0]![2] = "a"), "a 之后只能标 b / nobody"],
      // After a goodbye nobody speaks.
      [(v) => void (v.flatMap((x) => x.turns!).find((t) => t[3] === "bye")![2] = "a"), "道别或叫停之后要标 nobody"],
      // Only an owner hushes.
      [(v) => void (v.flatMap((x) => x.turns!).find((t) => t[3] === "hush")![0] = "a"), "只有主人能叫停"],
      // A question is answered.
      [(v) => void (v.flatMap((x) => x.turns!).find((t) => t[3] === "q")![2] = "nobody"), "提问之后要有人接"],
      [(v) => void (v.flatMap((x) => x.turns!)[0]![3] = "maybe"), "标记要是"],
    ];
    for (const [change, message] of cases) {
      const root = checkout();
      const list = items(root, "continue");
      change(list);
      writeItems(root, "continue", list);
      const r = check(root);
      expect([message, r.code]).toEqual([message, 1]);
      expect(r.err).toContain("[label]");
      expect(r.err).toContain(message);
    }
  });

  it("a start tail ended by a hush, or by a goodbye less than a day ago, is labelled nobody", () => {
    for (const ended of ["hush", "bye"]) {
      const root = checkout();
      const list = items(root, "start");
      const v = list.find((x) => x.ended === ended && x.quietHours! < 24)!;
      v.label = "a";
      writeItems(root, "start", list);
      const r = check(root);
      expect(r.code).toBe(1);
      expect(r.err).toContain("道别不到一天、或主人叫停之后，要标 nobody");
    }
  });

  it("sizes, halves, classes and languages are held", () => {
    const root = checkout();
    const list = items(root, "continue");
    // One class of the held-out half removed: the class is no longer half and half, the file no longer half held out.
    writeItems(root, "continue", list.filter((v) => !(v.class === "repeat" && v.heldout)));
    const r = check(root);
    expect(r.code).toBe(1);
    expect(r.err).toContain("[size]");
    expect(r.err).toContain("[class]");

    const other = checkout();
    const l2 = items(other, "continue");
    l2[0]!.turns![0]![1] = "This line is not in the language of its item.";
    writeItems(other, "continue", l2);
    const r2 = check(other);
    expect(r2.code).toBe(1);
    expect(r2.err).toContain("[language]");

    const third = checkout();
    const l3 = items(third, "start");
    l3[1]!.id = l3[0]!.id;
    l3[2]!.class = "unheard_of";
    writeItems(third, "start", l3);
    const r3 = check(third);
    expect(r3.code).toBe(1);
    expect(r3.err).toContain("不认识的类 unheard_of");
  });

  it("the wordings are the service's: a word changed in continue.ts, start.ts or the wordings file fails", () => {
    for (const [f, from] of [
      ["src/agents/friends/continue.ts", "该由谁接着说？"],
      ["src/agents/friends/continue.ts", "：由这位助手接着说"],
      ["src/agents/friends/start.ts", "再开口只是催"],
      ["calibration/friend-wordings.json", "没人需要接话"],
    ] as const) {
      const root = checkout();
      edit(root, f, from, "改过的话");
      const r = check(root);
      expect([f, r.code]).toEqual([f, 1]);
      expect(r.err).toContain("[wording]");
    }
    const root = checkout();
    edit(root, "src/config.ts", "transcriptMessages: positive(15,", "transcriptMessages: positive(20,");
    expect(check(root).err).toContain("PROACTIVE.transcriptMessages / transcriptChars");
  });

  it("a threshold set in config.ts needs the measurement of this very wording recorded, with the same value", () => {
    const root = checkout();
    edit(root, "src/config.ts", "continueAt: threshold()", "continueAt: threshold(0.8)");
    const none = check(root);
    expect(none.code).toBe(1);
    expect(none.err).toContain("continueAt 设成了 0.8，但 calibration.md 没有记录它的测量");

    const hash = /continueAt: 0\.8 {2}问法 hash ([0-9a-f]{16})/.exec(none.out)![1]!;
    mkdirSync(dirname(docOf(root)), { recursive: true });
    const record = (value: string, h: string) => writeFileSync(docOf(root), `| 门槛 | 值 | 问法 hash |\n|---|---|---|\n| continueAt | ${value} | ${h} |\n`);
    record("0.80", hash);
    expect(check(root).code).toBe(0);
    record("0.70", hash);
    expect(check(root).err).toContain("config.ts 是 0.8，calibration.md 记录的是 0.7");
    record("0.80", "0123456789abcdef");
    expect(check(root).err).toContain("问法改了，要重新测");
  });
});

describe("calibrate-friends --measure", () => {
  it("--dry-run prints the first request in the production form and sends nothing; it needs no key", () => {
    const root = checkout();
    const r = run(["--measure", "continue", "--dry-run", "--root", root]);
    expect([r.code, r.err]).toEqual([0, ""]);
    const first = items(root, "continue").find((v) => !v.heldout)!;
    const body = JSON.parse(r.out.slice(0, r.out.lastIndexOf("--dry-run")));
    expect(body.model).toBe("jev-latest");
    expect(body.state).toBe(`好友聊天记录：\n${first.a}（Agent）：${first.turns![0]![1]}`);
    expect(Object.keys(body.questions)).toEqual(["next"]);
    // After the first Agent's message the options are the other Agent and nobody.
    expect(Object.keys(body.questions.next.criteria)).toEqual(["a2", "nobody"]);
    expect(body.questions.next.criteria.a2).toBe(`${first.b}：由这位助手接着说`);
    expect(existsSync(docOf(root))).toBe(false);
  });

  it("refuses without a key, and when the bench does not pass --check", () => {
    const root = checkout();
    const r = run(["--measure", "start", "--root", root]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("JUDGE_URL 和 JUDGE_KEY");
    const list = items(root, "start");
    list[0]!.label = "somebody";
    writeItems(root, "start", list);
    const bad = run(["--measure", "start", "--dry-run", "--root", root]);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("没过 --check");
  });

  it("continue: one call a turn of the tuning half, the lowest step by the rule; then the held-out half against written bounds", async () => {
    const root = checkout();
    // Every call: the first Agent 0.6, nobody 0.4 — an Agent is picked up to 0.60 and nobody from 0.65.
    const judge = await fakeJudge(fixed(0.6));
    const env = { JUDGE_URL: judge.url, JUDGE_KEY: KEY };
    const json = join(root, "scores.json");
    const tuning = await runAsync(["--measure", "continue", "--root", root, "--json", json], env);
    expect([tuning.code, tuning.err]).toEqual([0, ""]);
    const tune = items(root, "continue").filter((v) => !v.heldout);
    const turns = tune.reduce((n, v) => n + v.turns!.length, 0);
    expect(judge.calls.length).toBe(turns);
    expect(new Set(judge.calls.map((c) => c.auth))).toEqual(new Set([`Bearer ${KEY}`]));
    for (const c of judge.calls) {
      expect(c.body.questions.next!.type).toBe("choice");
      expect(Object.keys(c.body.questions.next!.criteria).at(-1)).toBe("nobody");
      expect(c.body.state.startsWith("好友聊天记录：\n")).toBe(true);
    }
    // After an owner's message both Agents are offered.
    expect(judge.calls.some((c) => Object.keys(c.body.questions.next!.criteria).join() === "a1,a2,nobody")).toBe(true);
    expect(tuning.out).toContain("选出 0.65");
    const doc = readFileSync(docOf(root), "utf8");
    expect(doc).toContain("<!-- friends:continue:tuning -->");
    expect(doc).toContain("`continueAt` = 0.65");
    expect(doc).toContain(`${turns} 次判断有完整回答，0 次没有回答`);
    // Neither the key nor a sentence of the bench is in what was written or printed.
    const scores = readFileSync(json, "utf8");
    for (const text of [doc, scores, tuning.out]) {
      expect(text).not.toContain(KEY);
      expect(text).not.toContain(tune[0]!.turns![0]![1]);
    }
    expect(JSON.parse(scores).records.length).toBe(turns);

    // The held-out half waits for its bounds.
    const early = await runAsync(["--measure", "continue", "--heldout", "--root", root], env);
    expect(early.code).toBe(2);
    expect(early.err).toContain("先在 calibration.md 的“上限”里写好");
    const bound = (key: string, value: number) => writeFileSync(docOf(root), readFileSync(docOf(root), "utf8").replace(new RegExp(`^(\\| ${key} \\|[^|]*\\|) [^|]* \\|$`, "m"), (_, head) => `${head} ${value} |`));
    for (const k of ["continue_after_stop", "continue_elsewhere", "stop_on_question", "tail_max"]) bound(k, 0);
    // At 0.65 nobody is ever picked: nothing continues falsely, and every question is left unanswered — over a bound of 0.
    const before = judge.calls.length;
    const failed = await runAsync(["--measure", "continue", "--heldout", "--root", root], env);
    expect(failed.code).toBe(1);
    const held = items(root, "continue").filter((v) => v.heldout);
    expect(judge.calls.length - before).toBe(held.reduce((n, v) => n + v.turns!.length, 0));
    const questions = held.flatMap((v) => v.turns!).filter((t) => t[3] === "q").length;
    expect(readFileSync(docOf(root), "utf8")).toContain(`- stop_on_question：FAIL（${questions} ≤ 0）`);
    expect(readFileSync(docOf(root), "utf8")).toContain("- continue_after_stop：PASS（0 ≤ 0）");
    bound("stop_on_question", questions);
    const passed = await runAsync(["--measure", "continue", "--heldout", "--root", root], env);
    expect([passed.code, passed.out.includes("PASS")]).toEqual([0, true]);
    // The tuning section is still there, once.
    expect(readFileSync(docOf(root), "utf8").split("<!-- friends:continue:tuning -->").length).toBe(2);
  });

  it("start: a model that always opens gets no threshold; an answer that is not whole is an outage, not a score", async () => {
    const root = checkout();
    // The first Agent 0.97 on every tail: false restarts after goodbyes at every step.
    const eager = await fakeJudge(fixed(0.97));
    const r = await runAsync(["--measure", "start", "--root", root], { JUDGE_URL: eager.url, JUDGE_KEY: KEY });
    expect(r.code).toBe(0);
    expect(eager.calls.length).toBe(63);
    expect(Object.keys(eager.calls[0]!.body.questions.start!.criteria)).toEqual(["a1", "a2", "nobody"]);
    expect(eager.calls[0]!.body.state).toMatch(/^两位 AI 助手的名片：\n.+\n.+\n好友聊天记录：\n[\s\S]+\n（最后一条消息之后已经安静了约 \d+ (小时|天)）$/);
    expect(r.out).toContain("没有选出门槛");
    expect(readFileSync(docOf(root), "utf8")).toContain("`startAt` 保持 null");
    // No threshold chosen: the held-out half does not run.
    const held = await runAsync(["--measure", "start", "--heldout", "--root", root], { JUDGE_URL: eager.url, JUDGE_KEY: KEY });
    expect(held.code).toBe(2);
    expect(held.err).toContain("调门槛部分没有选出门槛");

    // Every second answer lacks nobody's probability: read as no answer.
    const partial = await fakeJudge((body, n) => (n % 2 === 0 ? { answers: { start: { probabilities: { a1: 0.5, a2: 0.5 } } } } : fixed(0.1)(body)));
    const r2 = await runAsync(["--measure", "start", "--root", root, "--concurrency", "1"], { JUDGE_URL: partial.url, JUDGE_KEY: KEY });
    expect(r2.code).toBe(0);
    expect(r2.out).toContain("32 次有回答，31 次没有");
    // A model that never opens: no false restart at any step, so the lowest step.
    expect(r2.out).toContain("选出 0.05");

    // A model that opens (0.7) only after a goodbye or a hush: the false restarts elsewhere are none at every step, and the rule
    // still takes the first step at which none is left after a stop.
    const stops = items(root, "start").filter((v) => !v.heldout && v.ended !== "").map((v) => v.tail!.at(-1)![1]);
    const afterStops = await fakeJudge((body) => fixed(stops.some((s) => (body as unknown as { state: string }).state.includes(s)) ? 0.7 : 0.1)(body));
    const r3 = await runAsync(["--measure", "start", "--root", root], { JUDGE_URL: afterStops.url, JUDGE_KEY: KEY });
    expect([r3.code, r3.out.includes("选出 0.75")]).toEqual([0, true]);
  });

  it("an answer that is not JSON is never printed: only the error's class is (hardening afriends #20)", async () => {
    const root = checkout();
    const words = "synthetic judge words that must not leak";
    const server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(`not json: ${words}`);
      });
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/judge`;
    const r = await runAsync(["--measure", "start", "--root", root, "--concurrency", "8"], { JUDGE_URL: url, JUDGE_KEY: KEY });
    expect(r.code).toBe(2);
    expect(r.err).toContain("SyntaxError");
    for (const leak of ["not json", words, KEY]) expect(r.err).not.toContain(leak);
    expect(existsSync(docOf(root))).toBe(false);
  });
});
