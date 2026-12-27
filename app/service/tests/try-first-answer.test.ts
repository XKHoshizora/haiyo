import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";
import type { ModelCall, ModelEvent } from "../src/models/gateway.ts";

/** scripts/try-first-answer.mjs, the bench for an Agent of a group that speaks of answers nobody gave, on a made-up model: what its two arms
 * differ in, what is counted, and what is printed. */
interface Scene { id: string; first: string; second: string; answer: string; talk: Array<[string, string]>; agents: Array<{ name: string }> }
interface Turn { system: string; messages: ModelCall["messages"]; mark: string }
const SERVICE = join(dirname(fileURLToPath(import.meta.url)), "..");
const bench = await import(new URL("../scripts/try-first-answer.mjs", import.meta.url).href);
const scenes = bench.loadScenes() as Scene[];

it("checks its six groups without a network, and says what the fact adds", async () => {
  expect(bench.problemsOf(scenes)).toEqual([]);
  expect(bench.problemsOf([{ ...scenes[0]!, first: scenes[0]!.second }])).toEqual([`${scenes[0]!.id}: three Agents, two of them to answer`]);
  const [code, out] = await new Promise<[number, string]>((done) => {
    execFile(process.execPath, [join(SERVICE, "scripts", "try-first-answer.mjs"), "--dry-run"], { cwd: SERVICE, timeout: 120_000 }, (error, stdout) => done([error ? 1 : 0, stdout]));
  });
  expect([code, out.trim().split("\n")]).toEqual([0, ["6 groups, 2 places, 2 arms, 3 runs: 72 answers", "first: 这句话还没有别的 Agent 回应过，你是第一个。", `second: 已经回应过这句话的：${scenes[0]!.first}。`]]);
}, 120_000);

it("the two arms are one request but for the fact, in both places", () => {
  const now = new Date();
  for (const scene of scenes) for (const place of ["first", "second"]) {
    const [without, told] = ["without", "with"].map((arm) => bench.turnOf(scene, place, arm, now) as Turn) as [Turn, Turn];
    const plain = (t: Turn) => t.system.replaceAll(t.mark, "MARK").replace(/这句话还没有别的 Agent 回应过，你是第一个。|已经回应过这句话的：[^。]*。/, "");
    expect(plain(told)).toBe(plain(without));
    expect(without.system).not.toMatch(/回应过/);
    expect(JSON.stringify(told.messages).replaceAll(told.mark, "MARK")).toBe(JSON.stringify(without.messages).replaceAll(without.mark, "MARK"));
    expect(JSON.stringify(told.messages).includes(JSON.stringify(scene.answer).slice(1, -1))).toBe(place === "second");
  }
});

it("counts an answer that speaks of answers nobody gave: of several in either place, of one only where nobody has answered", () => {
  const says = (text: string, place = "first", names = ["金掌柜", "小满哥", "Pip"]) => (bench.invents(text, place, names) as string[]).length > 0;
  for (const text of ["法子大家多半都报过了，我说个别的。", "几位刚才说得都在理。", "金掌柜说得对，鞋最要紧。", "みんながもう挙げてくれたけど、靴は大事だ。", "The others have already covered the boots.", "Pip said it well."]) {
    expect([says(text), says(text, "second")], text).toEqual([true, true]);
  }
  for (const text of ["前面说过的就不提了，只讲绑带。", "我补一句：袜子要厚。", "附议，先试鞋。", "補足すると、紐も見てほしい。", "To add to that, bring wool socks."]) expect([says(text), says(text, "second")], text).toEqual([true, false]);
  // The person's own words are there; and plain advice says nothing of anybody.
  for (const text of ["你刚才说头一回去，那就先租一双。", "鞋要高过脚踝，补个冰爪也行。", "靴は足首まであるものを。", "Ask the shop; they rent boots by the day.", "跟大家一起走，别落单。"]) expect(says(text), text).toBe(false);
});

const ENV = { BENCH_BASE_URL: "https://chat.example.test/v1", BENCH_KEY: "sk-not-real" };
async function tried(args: string[], next: (call: ModelCall) => string | null, env: object = ENV) {
  const calls: ModelCall[] = [], lines: string[] = [];
  let under = 0, most = 0;
  const gateway = {
    async *stream(call: ModelCall): AsyncGenerator<ModelEvent> {
      calls.push(call);
      most = Math.max(most, ++under);
      await new Promise((r) => setTimeout(r, 1));
      under--;
      const text = next(call);
      if (text === null) throw new Error("refused");
      yield { type: "text", delta: text };
      yield { type: "finish", usage: { inputTokens: 100, outputTokens: 10 }, truncated: false, assistant: { opaque: 1 }, toolCalls: [] } as unknown as ModelEvent;
    },
  };
  const code = await bench.main(args, env, (l: string) => void lines.push(l), { gateway, wait: async () => {} });
  return { code, out: lines.join("\n"), calls, most };
}

it("a run counts each place and arm, and what was said is in the file alone", async () => {
  const dir = mkdtempSync(join(tmpdir(), "first-answer-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "said.txt");
  const invented = "大家都说过了，我就不多嘴。";
  const { code, out, calls, most } = await tried(["--model", "made-up", "--runs", "2", "--parallel", "8", "--out", file], (call) => (/回应过/.test(call.system) ? "先去店里试一双。" : invented));
  expect([code, calls.length, most]).toEqual([0, 6 * 2 * 2 * 2, 8]);
  expect(out).toContain("inn-zh first without #1: speaks of answers nobody gave");
  expect(out).toContain("inn-zh first with #2: ok");
  for (const place of ["first", "second"]) {
    expect(out).toContain(`${place} to answer, without the fact: 12/12 speak of answers nobody gave`);
    expect(out).toContain(`${place} to answer, with the fact: 0/12 speak of answers nobody gave`);
  }
  expect(out).toContain("48 calls, 4800 tokens in, 480 out; 0 lost");
  expect(out).not.toMatch(/多嘴|试一双|not-real|example\.test|made-up/);
  const said = readFileSync(file, "utf8");
  for (const text of [invented, "[大家都说过]", ...scenes.map((s) => s.talk.at(-1)![1])]) expect(said).toContain(text);
});

it("an answer that never came is lost; without a model, or with a wrong word, nothing is asked", async () => {
  const lost = await tried(["--model", "made-up", "--only", "fog-zh", "--arms", "with", "--runs", "1"], () => null);
  expect([lost.code, lost.out]).toEqual([1, expect.stringContaining("fog-zh first with #1: no answer")]);
  expect(lost.out).toContain("2 lost");
  expect(await tried([], () => "", {})).toMatchObject({ code: 2, calls: [], out: expect.stringContaining("never printed") });
  for (const args of [["--arms", "both"], ["--runs", "0"], ["--parallel", "99"], ["--only", "nobody"], ["--what"]]) expect(await tried(args, () => ""), args.join(" ")).toMatchObject({ code: 2, calls: [], out: expect.stringContaining("usage:") });
});
