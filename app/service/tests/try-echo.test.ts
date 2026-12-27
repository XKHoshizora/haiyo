import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { labelledEntry } from "../src/agents/context.ts";
import { yourTurn } from "../src/agents/friends/said-before.ts";
import type { ModelCall, ModelEvent } from "../src/models/gateway.ts";
import { scriptedJudge } from "./helpers/judge.ts";

/**
 * scripts/try-echo.mjs, the bench for one Agent of a group saying again what another has just said, on made-up models: what its two arms
 * differ in, how an answer is counted, and what is printed. That its requests are the service's: try-echo-service.test.ts.
 */
interface Scene { id: string; lang: string; room: "agents" | "people"; ask?: "discuss" | "each"; speaker: string; matter: string; wanted?: true; talk: Array<[string, string]>; again: string; fresh: string }
interface Turn { system: string; withoutTools?: string; messages: ModelCall["messages"]; mark: string }
const SERVICE = join(dirname(fileURLToPath(import.meta.url)), "..");
const bench = await import(new URL("../scripts/try-echo.mjs", import.meta.url).href);
const halves = ["tuning", "heldout"].map((h) => bench.loadScenes(h) as Scene[]);
const all = halves.flat();
const together = ["discuss", "discuss-heldout"].map((h) => bench.loadScenes(h) as Scene[]);

const folders: string[] = [];
afterEach(() => {
  for (const f of folders.splice(0)) rmSync(f, { recursive: true, force: true });
});

describe("the talks", () => {
  it("are twelve and twelve, each of its own, and pass the bench's own check", async () => {
    expect(halves.map((h) => [h.length, h.filter((s) => s.room === "agents").length, h.filter((s) => s.wanted).length])).toEqual([[12, 8, 2], [12, 8, 2]]);
    for (const key of ["id", "again", "fresh"] as const) expect(new Set(all.map((s) => s[key])).size).toBe(24);
    expect(all.flatMap((s) => bench.problemsOf([s]))).toEqual([]);
    const [code, out] = await new Promise<[number, string]>((done) => {
      execFile(process.execPath, [join(SERVICE, "scripts", "try-echo.mjs"), "--check"], { cwd: SERVICE, timeout: 120_000 }, (error, stdout) => done([error ? 1 : 0, stdout]));
    });
    expect([code, out]).toEqual([0, expect.stringContaining("heldout: 12 talks, 8 in a group of Agents, 2 asked to say it again")]);
  }, 120_000);

  it("in eight more the person says what an answer has to look like, and it can be told whether one does", () => {
    const form = bench.loadScenes("form") as Scene[];
    expect([form.length, form.every((s) => s.ask === "each" && s.room === "agents"), form.flatMap((s) => bench.problemsOf([s]))]).toEqual([8, true, []]);
    expect(form.map((s) => [bench.inForm(s, s.fresh), bench.inForm(s, s.again)])).toEqual(form.map(() => [true, false]));
    expect(bench.problemsOf([{ ...form[0]!, form: "nothing like it" }])).toEqual([expect.stringMatching(/: form$/)]);
  });

  it("twelve more and twelve held back ask for more than one voice, a discussion or one from each", () => {
    expect(together.map((h) => [h.length, h.filter((s) => s.room === "agents" && s.ask === "discuss").length, h.filter((s) => s.room === "agents" && s.ask === "each").length])).toEqual([[12, 7, 5], [12, 7, 5]]);
    const every = [...all, ...together.flat()];
    for (const key of ["id", "again", "fresh"] as const) expect(new Set(every.map((s) => s[key])).size).toBe(48);
    expect(together.flat().flatMap((s) => bench.problemsOf([s]))).toEqual([]);
    expect(bench.problemsOf([{ ...all.find((s) => s.room === "people")!, ask: "discuss" }])).toEqual([expect.stringMatching(/: ask$/)]);
  });

  it("one that could not show what is asked of it is named with its fault", () => {
    const [agents, people] = [all.find((s) => s.room === "agents")!, all.find((s) => s.room === "people")!];
    expect(bench.problemsOf([{ ...agents, matter: "没有人说过的事" }])).toEqual([`${agents.id}: the older matter is not there, or is what is asked about`]);
    expect(bench.problemsOf([{ ...agents, speaker: agents.talk.at(-1)![0] }])).toEqual([`${agents.id}: the one who speaks is not there, or has just spoken`]);
    // In a group of people nobody is shown what an Agent called in the same line answers.
    expect(bench.problemsOf([{ ...people, talk: [...people.talk, people.talk[3]!] }])).toEqual([`${people.id}: the last line is not the call`]);
  });
});

describe("the arms", () => {
  const plain = (t: Turn, text = t.system) => text.replaceAll(t.mark, "MARK");
  const said = (t: Turn) => t.messages.flatMap((m) => ("parts" in m ? m.parts : [])).map((p) => plain(t, (p as { text: string }).text));

  it("differ in the service's line on who has just spoken, and in nothing else", () => {
    for (const scene of all) {
      const [today, turn] = ["today", "turn"].map((arm) => bench.turnOf(scene, arm) as Turn) as [Turn, Turn];
      expect(plain(turn)).toBe(plain(today));
      expect(said(turn).slice(0, -1)).toEqual(said(today));
      expect(said(turn).at(-1)).toMatch(/^〔\w+ 系统〕轮到你说了/);
      expect(said(turn).at(-1)).not.toContain(scene.speaker);
      if (scene.room === "agents") expect(plain(turn, turn.withoutTools)).toBe(plain(today, today.withoutTools));
    }
    // Asked for more than one voice, the line asks for one's own view; `one` is that line without knowing it, and nothing else differs.
    for (const scene of together.flat()) {
      const [one, turn] = ["one", "turn"].map((arm) => bench.turnOf(scene, arm) as Turn) as [Turn, Turn];
      expect([plain(turn), said(turn).slice(0, -1)]).toEqual([plain(one), said(one).slice(0, -1)]);
      expect([said(one).at(-1)!.includes("一句话带过"), said(turn).at(-1)!.includes(scene.ask === "each" ? "你自己的那一份" : "说你自己想到的"), said(turn).at(-1)!.includes("一句话带过")]).toEqual([true, true, false]);
    }
    // It names those who have just spoken, each once: neither the person nor who spoke before the person's last line but one.
    for (const [id, ...names] of [["wake-zh", "青禾", "南星"], ["bike-zh", "海盐"]]) expect(said(bench.turnOf(all.find((s) => s.id === id), "turn")).at(-1)).toBe(labelledEntry(yourTurn(names)[0]!, null, "MARK").text);
  });
});

const ENV = { BENCH_BASE_URL: "https://chat.example.test/v1", BENCH_KEY: "sk-not-real", BENCH_MODEL: "made-up", JUDGE_URL: "https://judge.example.test/ask", JUDGE_KEY: "jk-not-real", JUDGE_MODEL: "made-up-too" };
/** A run on made-up models: each request is answered by `next`, and an answer is called repeating when it is a talk's `again`. */
async function tried(args: string[], next: (call: ModelCall) => string | null) {
  const calls: ModelCall[] = [];
  const judge = scriptedJudge().answer((state) => {
    const { latest } = JSON.parse(state) as { latest: { text: string } };
    const repeating = all.some((s) => latest.text === s.again);
    return { repeats: repeating ? 0.6 : 0.1, brings: repeating ? 0.2 : 0.9 };
  });
  const gateway = {
    async *stream(call: ModelCall): AsyncGenerator<ModelEvent> {
      calls.push(call);
      const text = next(call);
      if (text === null) throw new Error("refused");
      yield { type: "text", delta: text };
      yield { type: "finish", usage: { inputTokens: 100, outputTokens: 10 }, truncated: false, assistant: { opaque: 1 }, toolCalls: [] } as unknown as ModelEvent;
    },
  };
  const dir = mkdtempSync(join(tmpdir(), "try-echo-"));
  folders.push(dir);
  const file = join(dir, "said.txt");
  const lines: string[] = [];
  const code = await bench.main([...args, "--dump", file], ENV, (l: string) => void lines.push(l), { judge, gateway, wait: async () => {} });
  return { code, out: lines.join("\n"), calls, judge, dumped: readFileSync(file, "utf8") };
}
const scene = (id: string) => all.find((s) => s.id === id)!;

describe("a run", () => {
  it("tries the questions on the authored answers, then counts each arm's by where they were said; what was said is in the file alone", async () => {
    // A request without the line is answered with a repetition and the older matter, one with it with something new.
    const { code, out, calls, judge, dumped } = await tried(["--only", "wake-zh,fan-zh,loan-zh", "--runs", "2", "--at", "0.5,0.7"], (call) => {
      const s = [scene("wake-zh"), scene("fan-zh"), scene("loan-zh")].find((x) => call.system.startsWith(`你是「${x.speaker}」`))!;
      return JSON.stringify(call.messages).includes(" 系统〕轮到你说了") && !s.wanted ? s.fresh : s.again;
    });
    expect(code, out).toBe(0);
    expect(calls).toHaveLength(2 * 3 * 2);
    // Six authored answers first, then one request an answer, each with both questions about the round and the answer.
    expect(judge.calls).toHaveLength(6 + 12);
    expect(judge.calls[0]!.questions.map((q) => q.key)).toEqual(["repeats", "brings"]);
    const wake = JSON.parse(judge.calls.find((c) => c.state.includes("青禾"))!.state) as { earlier: Array<{ who: string; kind: string }> };
    expect(wake.earlier.map((l) => [l.who, l.kind])).toEqual([["阿橙", "person"], ["青禾", "Agent"], ["南星", "Agent"]]);
    expect(out).toContain("authored answers, at 0.5, 0.7: the repeating ones called repeating 3/3, 0/3; the new ones called repeating 0/3, 0/3; the new ones called new 3/3, 3/3");
    expect(out).toContain("wake-zh today #1: repeats 0.60, brings something 0.20, the older matter");
    expect(out).toMatch(/in groups of Agents, today: repeats 2\/2, 0\/2; brings something 0\/2, 0\/2; the older matter 2\/2; \d+ characters each/);
    expect(out).toMatch(/in groups of Agents, turn: repeats 0\/2, 0\/2; brings something 2\/2, 2\/2; the older matter 0\/2;/);
    expect(out).toMatch(/in groups of people, turn: repeats 0\/2, 0\/2;/);
    expect(out).toMatch(/asked to say it again, turn: repeats 2\/2, 0\/2;/);
    expect(out).toContain("12 chat calls, 1200 tokens in, 120 out; 18 decision calls; 0 lost");
    // An Agent called in a group of people is offered nothing here, as its text says; one of a group of Agents who answers a person
    // has the clock, the files people send there and the app's guide.
    expect(new Set(calls.map((c) => `${c.system.includes("这里是 Agent 群")} ${c.tools?.length ?? 0}`))).toEqual(new Set(["true 3", "false 0"]));
    for (const s of ["wake-zh", "fan-zh", "loan-zh"].map(scene)) expect(dumped).toContain(s.again);
    expect(out).not.toMatch(/起床|处理器|打个比方|not-real|example\.test/);
  });

  it("an answer that never came is lost, and says so", async () => {
    const { code, out } = await tried(["--only", "slugs-en", "--arms", "today", "--runs", "1"], () => null);
    expect([code, out]).toEqual([1, expect.stringContaining("slugs-en today: no answer")]);
    expect(out).toContain("1 lost");
  });

  it("what was said is never written into a repository; without its models, or with a wrong word, nothing is asked", async () => {
    const said: string[] = [];
    const run = (args: string[], env: object = ENV) => bench.main(args, env, (l: string) => void said.push(l), { judge: scriptedJudge(), gateway: { stream: () => { throw new Error("asked"); } } });
    const inside = join(SERVICE, "calibration", "echo-said.txt");
    expect([await run(["--dump", inside]), said.pop()]).toEqual([2, expect.stringContaining("inside a repository")]);
    expect(() => readFileSync(inside)).toThrow();
    expect([await run([], {}), said.pop()]).toEqual([2, expect.stringContaining("are needed")]);
    for (const args of [["--arms", "today,other"], ["--half", "both"], ["--runs", "0"], ["--at", "2"], ["--what"]]) expect([await run(args), said.pop()], args.join(" ")).toEqual([2, expect.stringContaining("usage:")]);
    expect([await run(["--only", "nobody"]), said.pop()]).toEqual([2, expect.stringContaining("There are: wake-zh")]);
  });
});
