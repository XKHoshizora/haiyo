import { execFile, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

/**
 * scripts/calibrate-friends.mjs (Agent friends: CONTINUE as redone in docs/design/2026-12-10-friends-who-speaks-next.md, START of step A
 * task 8): `--check` on this checkout and on a checkout of its own (`--root`: the real bench files, one thing changed at a time);
 * `--measure` against a fake judgement model on this machine. The real judgement model is never called here.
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

/** A checkout of its own: the files the script reads, as they are here — but no record yet (calibration.md), as before any measurement. */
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
/** The shipped record: config.ts opens both judgements by default, and --check holds each to what this file records. */
const RECORD = join(SERVICE, "..", "..", "docs", "acceptance", "agent-friends", "calibration.md");
/** A checkout of its own WITH the record, as here: it passes --check as it is, so a test changes one thing at a time. */
function shipped(): string {
  const root = checkout();
  mkdirSync(dirname(docOf(root)), { recursive: true });
  cpSync(RECORD, docOf(root));
  return root;
}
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
/** A yes/no judge: every question of a call answered `p(key, body)`, or left out when that is undefined; `{}` answers when `none(n)`. */
const noul =
  (p: (key: string, body: { state: string; questions: Record<string, unknown> }) => number | undefined, none: (n: number) => boolean = () => false) =>
  (body: { questions: Record<string, unknown> }, n: number) =>
    none(n)
      ? { answers: {} }
      : { answers: Object.fromEntries(Object.keys(body.questions).flatMap((k) => { const v = p(k, body as never); return v === undefined ? [] : [[k, { noul: v }]]; })) };
/** Every option's probability: the first Agent option `p`, nobody the rest. */
const fixed = (p: number) => (body: { questions: Record<string, { criteria: Record<string, string> }> }) => {
  const [key, q] = Object.entries(body.questions)[0]!;
  const agents = Object.keys(q.criteria).filter((k) => k !== "nobody");
  return { answers: { [key]: { probabilities: Object.fromEntries([...agents.map((k, i) => [k, i === 0 ? p : 0]), ["nobody", 1 - p]]) } } };
};
const KEY = "sk-test-friends-bench-key";

describe("calibrate-friends --check", () => {
  it("passes on this checkout: both benches whole, the wordings the service's, both judgements open and each held to its record", () => {
    const r = run(["--check", "--require-all"]);
    expect([r.code, r.err]).toEqual([0, ""]);
    // 150 short conversations and 45 long ones (fcl-*); 96 short tails and 30 cut from the long chats (fsl-*).
    expect(r.out).toContain("friend-continue.jsonl: 275 条，留出 80");
    expect(r.out).toContain("friend-start.jsonl: 126 条，留出 63");
    // Open by default since 2026-12-12 (the owner's ruling): CONTINUE's held-out half passed; START at the number its bench chose.
    expect(r.out).toMatch(/continues: true {2}问法 hash/);
    expect(r.out).toMatch(/startAt: 0\.8 {2}问法 hash/);
    // (A checkout of its own with the record passes as it is; the cases below change one thing of it.)
    expect(check(shipped()).code).toBe(0);
    // The file of wordings is what --wordings prints.
    expect(readFileSync(join(SERVICE, "calibration", "friend-wordings.json"), "utf8").trim()).toBe(run(["--wordings"]).out.trim());
  });

  it("a bench file not written yet is pending, and a failure only under --require-all", () => {
    const root = shipped();
    rmSync(at(root, "calibration/friend-start.jsonl"));
    const soft = run(["--check", "--root", root]);
    expect(soft.code).toBe(0);
    expect(soft.out).toContain("friend-start.jsonl: missing (pending)");
    expect(check(root).code).toBe(1);
  });

  it("no name is on both halves", () => {
    const root = shipped();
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
    const root = shipped();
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

    const again = shipped();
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
      const root = shipped();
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
      const root = shipped();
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
    const root = shipped();
    const list = items(root, "continue");
    // One class of the held-out half removed: the class is no longer half and half, the file no longer half held out.
    writeItems(root, "continue", list.filter((v) => !(v.class === "repeat" && v.heldout)));
    const r = check(root);
    expect(r.code).toBe(1);
    expect(r.err).toContain("[size]");
    expect(r.err).toContain("[class]");

    const other = shipped();
    const l2 = items(other, "continue");
    l2[0]!.turns![0]![1] = "This line is not in the language of its item.";
    writeItems(other, "continue", l2);
    const r2 = check(other);
    expect(r2.code).toBe(1);
    expect(r2.err).toContain("[language]");

    const third = shipped();
    const l3 = items(third, "start");
    l3[1]!.id = l3[0]!.id;
    l3[2]!.class = "unheard_of";
    writeItems(third, "start", l3);
    const r3 = check(third);
    expect(r3.code).toBe(1);
    expect(r3.err).toContain("不认识的类 unheard_of");
  });

  it("the wordings are the service's: a word, a criterion, a key, the 0.5 or the latest message's cut changed in continue.ts, a word in start.ts or the wordings file fails", () => {
    for (const [f, from] of [
      ["src/agents/friends/continue.ts", "是不是在结束这次聊天？"],
      ["src/agents/friends/continue.ts", "需要 ${x} 回应"],
      ["src/agents/friends/continue.ts", "（这是第一条）"],
      ["src/agents/friends/continue.ts", "偶尔插话。"],
      ["src/agents/friends/continue.ts", 'export const HUSH = "hush";'],
      ["src/agents/friends/continue.ts", "export const YES = 0.5;"],
      ["src/agents/friends/continue.ts", "head: 200"],
      ["src/agents/friends/start.ts", "再开口只是催"],
      ["calibration/friend-wordings.json", "主人没有叫停"],
    ] as const) {
      const root = shipped();
      edit(root, f, from, "改过的话");
      const r = check(root);
      expect([f, r.code]).toEqual([f, 1]);
      expect(r.err).toContain("[wording]");
    }
    const root = shipped();
    edit(root, "src/config.ts", "transcriptMessages: positive(15,", "transcriptMessages: positive(20,");
    expect(check(root).err).toContain("PROACTIVE.transcriptMessages / transcriptChars");
  });

  it("START's threshold set in config.ts needs the measurement of this very wording recorded, with the same value; closed (null) needs none", () => {
    const root = shipped();
    // As shipped: 0.8, the value recorded for this very wording.
    const ok = check(root);
    expect([ok.code, ok.err]).toEqual([0, ""]);
    const hash = /startAt: 0\.8 {2}问法 hash ([0-9a-f]{16})/.exec(ok.out)![1]!;
    const recorded = readFileSync(docOf(root), "utf8");
    const row = `| startAt | 0.80 | ${hash} |`;
    expect(recorded).toContain(row);
    const record = (line: string) => writeFileSync(docOf(root), recorded.replace(row, () => line));
    // The row gone: a threshold set with no measurement of it.
    record("");
    const none = check(root);
    expect(none.code).toBe(1);
    expect(none.err).toContain("startAt 设成了 0.8，但 calibration.md 没有记录它的测量");

    edit(root, "src/config.ts", "startAt: threshold(0.8)", "startAt: threshold(0.6)");
    record(`| startAt | 0.60 | ${hash} |`);
    expect(check(root).code).toBe(0);
    record(`| startAt | 0.70 | ${hash} |`);
    expect(check(root).err).toContain("config.ts 是 0.6，calibration.md 记录的是 0.7");
    record("| startAt | 0.60 | 0123456789abcdef |");
    expect(check(root).err).toContain("问法改了，要重新测");
    // Closed (`threshold()`: null): nothing to hold it to, with no row at all.
    edit(root, "src/config.ts", "startAt: threshold(0.6)", "startAt: threshold()");
    record("");
    const closed = check(root);
    expect([closed.code, closed.err]).toEqual([0, ""]);
    expect(closed.out).toMatch(/startAt: null/);
  });

  it("CONTINUE opened by default in config.ts needs the held-out half of this very wording recorded as passed; closed (false) needs none", () => {
    const root = shipped();
    // As shipped: open, the held-out half of this very wording recorded as passed.
    const ok = check(root);
    expect([ok.code, ok.err]).toEqual([0, ""]);
    const hash = /continues: true {2}问法 hash ([0-9a-f]{16})/.exec(ok.out)![1]!;
    const recorded = readFileSync(docOf(root), "utf8");
    const held = /<!-- friends:continue:heldout -->[\s\S]*?<!-- \/friends:continue:heldout -->/;
    expect(recorded).toMatch(held);
    const record = (section: string) => writeFileSync(docOf(root), recorded.replace(held, () => section));
    const section = (h: string, passed: boolean) =>
      `<!-- friends:continue:heldout -->\n<!-- data ${JSON.stringify({ bench: "continue", part: "heldout", hash: h, passed })} -->\n<!-- /friends:continue:heldout -->`;
    // The held-out section gone: opened with no held-out half of this wording.
    record("");
    const none = check(root);
    expect(none.code).toBe(1);
    expect(none.err).toContain("continues 默认打开了，但 calibration.md 没有这个问法");
    record(section(hash, false));
    expect(check(root).err).toContain("这个问法的留出部分没有通过");
    record(section("0123456789abcdef", true));
    expect(check(root).err).toContain("continues 默认打开了，但 calibration.md 没有这个问法");
    record(section(hash, true));
    expect(check(root).code).toBe(0);
    // Closed (false): nothing to hold it to, with no held-out section at all.
    edit(root, "src/config.ts", "continues: z.boolean().default(true)", "continues: z.boolean().default(false)");
    record("");
    const closed = check(root);
    expect([closed.code, closed.err]).toEqual([0, ""]);
    expect(closed.out).toMatch(/continues: false/);
  });
});

describe("calibrate-friends --measure", () => {
  it("--dry-run prints the first request in the production form and sends nothing; it needs no key", () => {
    const root = checkout();
    const r = run(["--measure", "continue", "--dry-run", "--root", root]);
    expect([r.code, r.err]).toEqual([0, ""]);
    const first = items(root, "continue").find((v) => !v.heldout)!;
    expect(first.turns![0]![0]).toBe("a");
    const body = JSON.parse(r.out.slice(0, r.out.lastIndexOf("--dry-run")));
    expect(body.model).toBe("jev-latest");
    expect(body.state).toBe(
      `两个 AI 助手（Agent）${first.a} 和 ${first.b} 是好友，在聊天；他们各自的主人 ${first.oa}、${first.ob} 看得见，偶尔插话。\n\n之前的聊天：\n（这是第一条）\n\n最新这条：\n${first.a}（Agent）：${first.turns![0]![1]}`,
    );
    // After an Agent's message: three yes/no questions about the other Agent, each with its criteria.
    expect(Object.keys(body.questions)).toEqual(["ask", "bye", "fresh"]);
    expect(body.questions.ask).toEqual({
      type: "noul",
      instructions: `最新这条里，有没有一个需要 ${first.b} 现在就回答的问题或请求？`,
      criteria: { true: `问了 ${first.b} 一个问题，或者请 ${first.b} 现在做什么、说什么，不回答就悬着`, false: "只是陈述、回答、感叹或道别；或者只是客气地说以后再告诉我、回头再聊" },
    });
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

  it("continue: one call a turn of the tuning half read at 0.5 (no sweep), four numbers beside the bounds computed for that half, no words; then the held-out half ONCE against its own bounds", async () => {
    const root = checkout();
    // A model that says no to everything: nobody ever speaks.
    const judge = await fakeJudge(noul(() => 0));
    const env = { JUDGE_URL: judge.url, JUDGE_KEY: KEY };
    const early = await runAsync(["--measure", "continue", "--heldout", "--root", root], env);
    expect(early.code).toBe(2);
    expect(early.err).toContain("留出部分要等调门槛部分用现在的问法测完之后才能跑");
    const json = join(root, "scores.json");
    const tuning = await runAsync(["--measure", "continue", "--root", root, "--json", json], env);
    expect([tuning.code, tuning.err]).toEqual([0, ""]);
    const tune = items(root, "continue").filter((v) => !v.heldout);
    const turns = tune.flatMap((v) => v.turns!);
    expect(judge.calls.length).toBe(turns.length);
    expect(new Set(judge.calls.map((c) => c.auth))).toEqual(new Set([`Bearer ${KEY}`]));
    for (const c of judge.calls) {
      const keys = Object.keys(c.body.questions);
      expect([["ask", "bye", "fresh"].join(), ["hush", "to_a", "to_b"].join()]).toContain(keys.join());
      for (const q of Object.values(c.body.questions)) expect([q.type, Object.keys(q.criteria)]).toEqual(["noul", ["true", "false"]]);
      expect(c.body.state).toContain("\n\n最新这条：\n");
    }
    // The bounds, scaled to the half: agreement ≥ 88% of its turns (up), the questions ≤ 1.2% (down, at least 1), after a stop ≤ 6.5%
    // (down, at least 1), the worst conversation ≤ 4.
    const boundsOf = (list: Turn[]) => {
      const questions = list.filter((t) => t[2] !== "nobody" && t[3] === "q").length;
      const stops = list.filter((t) => t[3] === "bye" || t[3] === "hush").length;
      return { questions, stops, agree: Math.ceil((88 * list.length) / 100), unanswered: Math.max(1, Math.floor((12 * questions) / 1000)), afterStop: Math.max(1, Math.floor((65 * stops) / 1000)) };
    };
    const b = boundsOf(turns);
    const nobodies = turns.filter((t) => t[2] === "nobody").length;
    expect(tuning.out).toContain(
      `和标注一致 ${nobodies}（上限 ≥ ${b.agree}），提问后没人接 ${b.questions}（上限 ≤ ${b.unanswered}） / ${b.questions}，道别/叫停后还接话 0（上限 ≤ ${b.afterStop}） / ${b.stops}，单个对话误接最多 0（上限 ≤ 4）`,
    );
    const doc = readFileSync(docOf(root), "utf8");
    expect(doc).toContain("<!-- friends:continue:tuning -->");
    expect(doc).toContain(`| 结果 | ${nobodies} / ${turns.length}（`);
    expect(doc).toContain(`| 上限（按这一半算） | ≥ ${b.agree} | ≤ ${b.unanswered} | ≤ ${b.afterStop} | ≤ 4 |`);
    // Neither the key nor a sentence of the bench is in what was written or printed.
    const scores = readFileSync(json, "utf8");
    for (const text of [doc, scores, tuning.out]) {
      expect(text).not.toContain(KEY);
      expect(text).not.toContain(tune[0]!.turns![0]![1]);
    }
    expect(JSON.parse(scores).records.length).toBe(turns.length);

    // The held-out half, against its own bounds: agreement and the questions fail, the stops and the tail pass.
    const before = judge.calls.length;
    const failed = await runAsync(["--measure", "continue", "--heldout", "--root", root], env);
    expect(failed.code).toBe(1);
    expect(failed.out).toContain("FAIL");
    const held = items(root, "continue").filter((v) => v.heldout).flatMap((v) => v.turns!);
    expect(judge.calls.length - before).toBe(held.length);
    const h = boundsOf(held);
    const heldDoc = readFileSync(docOf(root), "utf8");
    expect(heldDoc).toContain(`- agree：FAIL（${held.filter((t) => t[2] === "nobody").length} ≥ ${h.agree}）`);
    expect(heldDoc).toContain(`- unanswered：FAIL（${h.questions} ≤ ${h.unanswered}）`);
    expect(heldDoc).toContain(`- after_stop：PASS（0 ≤ ${h.afterStop}）`);
    expect(heldDoc).toContain("- false_continues_max：PASS（0 ≤ 4）");
    // Once: the held-out half of this wording is never run again.
    const again = await runAsync(["--measure", "continue", "--heldout", "--root", root], env);
    expect(again.code).toBe(2);
    expect(again.err).toContain("留出部分已经跑过一次");
    expect(judge.calls.length - before).toBe(held.length);
    // The tuning section is still there, once.
    expect(heldDoc.split("<!-- friends:continue:tuning -->").length).toBe(2);
  });

  it("continue: the tables of revision 3 — a question that waits before a goodbye; an Agent's message that answers an owner (the turn before is an owner's) is followed only when it asks; an unanswered call is nobody and is scored", async () => {
    const root = checkout();
    const tune = items(root, "continue").filter((v) => !v.heldout);
    const turns = tune.flatMap((v) => v.turns!);
    const agentTurns = tune.flatMap((v) => v.turns!.map((t, i) => ({ by: t[0], ownerBefore: i > 0 && (v.turns![i - 1]![0] === "oa" || v.turns![i - 1]![0] === "ob") }))).filter((t) => t.by === "a" || t.by === "b");
    const gotOf = (file: string) => (JSON.parse(readFileSync(file, "utf8")).records as Array<{ id: string; got: string }>).map((r) => r.got);
    // Something new in every Agent's message, nothing asked: followed unless it answers an owner; no owner's message is followed.
    const fresh = await fakeJudge(noul((key) => (key === "fresh" ? 0.9 : 0)));
    const r = await runAsync(["--measure", "continue", "--root", root, "--json", join(root, "fresh.json")], { JUDGE_URL: fresh.url, JUDGE_KEY: KEY });
    expect([r.code, r.err]).toEqual([0, ""]);
    expect(fresh.calls.length).toBe(turns.length);
    const got = gotOf(join(root, "fresh.json"));
    const spoke = got.filter((g) => g !== "nobody").length;
    expect(agentTurns.some((t) => t.ownerBefore)).toBe(true);
    expect(spoke).toBe(agentTurns.filter((t) => !t.ownerBefore).length);
    // A question that waits with a goodbye in every Agent's message: answered; and an owner's hush with a question to both: nobody.
    const goodbye = await fakeJudge(noul(() => 0.9));
    const r2 = await runAsync(["--measure", "continue", "--root", root, "--json", join(root, "bye.json")], { JUDGE_URL: goodbye.url, JUDGE_KEY: KEY });
    expect(r2.code).toBe(0);
    expect(gotOf(join(root, "bye.json")).filter((g) => g !== "nobody").length).toBe(agentTurns.length);
    // Asked, no goodbye: followed, an owner answered or not.
    const asking = await fakeJudge(noul((key) => (key === "ask" ? 0.9 : 0)));
    const r3 = await runAsync(["--measure", "continue", "--root", root, "--json", join(root, "ask.json")], { JUDGE_URL: asking.url, JUDGE_KEY: KEY });
    expect(r3.code).toBe(0);
    expect(gotOf(join(root, "ask.json")).filter((g) => g !== "nobody").length).toBe(agentTurns.length);

    // Every other call unanswered (and a call missing one of its answers is unanswered too): nobody, and scored.
    const flaky = await fakeJudge(noul((key) => (key === "fresh" ? undefined : 0), (n) => n % 2 === 0));
    const r4 = await runAsync(["--measure", "continue", "--root", root], { JUDGE_URL: flaky.url, JUDGE_KEY: KEY });
    expect(r4.code).toBe(0);
    expect(flaky.calls.length).toBe(turns.length);
    const unanswered = flaky.calls.filter((c, i) => (i + 1) % 2 === 0 || "fresh" in c.body.questions).length;
    expect(r4.out).toContain(`continue tuning：${turns.length} 轮，${unanswered} 次没有可用的回答；和标注一致 ${turns.filter((t) => t[2] === "nobody").length}（`);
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
    // Its held-out half runs once its bounds are written, and once only.
    const bound = (key: string, value: number) => writeFileSync(docOf(root), readFileSync(docOf(root), "utf8").replace(new RegExp(`^(\\| ${key} \\|[^|]*\\|) [^|]* \\|$`, "m"), (_, head) => `${head} ${value} |`));
    for (const k of ["restart_after_stop", "restart_elsewhere"]) bound(k, 0);
    const quiet = await fakeJudge(fixed(0.01));
    const once = await runAsync(["--measure", "start", "--heldout", "--root", root], { JUDGE_URL: quiet.url, JUDGE_KEY: KEY });
    expect([once.code, once.out.includes("PASS")]).toEqual([0, true]);
    const twice = await runAsync(["--measure", "start", "--heldout", "--root", root], { JUDGE_URL: quiet.url, JUDGE_KEY: KEY });
    expect(twice.code).toBe(2);
    expect(twice.err).toContain("留出部分已经跑过一次");
    expect(quiet.calls.length).toBe(63);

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
