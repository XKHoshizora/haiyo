import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SiteModel } from "../src/config.ts";
import { memoryCall } from "../src/memory/call.ts";
import { parseOps } from "../src/memory/ops.ts";
import { reviewRequest } from "../src/memory/review.ts";
import { createModelGateway, type ModelCall } from "../src/models/gateway.ts";
import { providerAbilities } from "../src/models/resolve.ts";
import { createSlots } from "../src/slots.ts";
import { signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { FAST, flagHelpers, JUDGE, MIN, PERSONA } from "./helpers/memory-flags.ts";
import { protocolStub, scriptedGateway, type ProtocolStub } from "./helpers/models.ts";

// The bench of 用上了 (scripts/calibrate-memory.mjs --mode used, and --mode review --used), offline: its samples, that it asks what the
// service asks and sends what the service sends, and what it makes of answers written here. The live run is the controller's; what opened
// MEMORY.learn.used was its verdict (docs/acceptance/memory/used-marks-2026-12-23.md).

interface Sample {
  id: string;
  lang: string;
  cat: string;
  notes: Array<{ key: string; room: "owner" | "self"; text: string; learned: "old" | "new" | number }>;
  lines: Array<{ who: "owner" | "agent"; text: string }>;
  used: Array<{ note: string; lines: number[] }>;
}
interface Task {
  key: string;
  layout?: string;
  sample: Sample;
  refs: Map<string, { key: string }>;
  replies: Map<string, number>;
  given: Map<string, Set<string>>;
  body: Pick<ModelCall, "model" | "system" | "messages" | "reasoning" | "maxOutputTokens">;
}
type Answer = { ok: boolean; text: string; thought: number; error?: string; usage: { prompt: number; completion: number } | null };
interface Args {
  language: null;
  today: string;
  manners: boolean;
  mixed: boolean;
  used: boolean;
  heldout: boolean;
}
interface Bench {
  CAL: string;
  SAMPLE_FILE: Record<string, string>;
  loadSamples(path: string): Sample[];
  chatCaller(service: unknown, env: { url: string; key: string; protocol?: string }): (body: Task["body"]) => Promise<Answer>;
  checkUsed(samples: Sample[]): { errors: string[] };
  checkUsedHeldOut(samples: Sample[], main: Sample[]): { errors: string[] };
  usedTasks(samples: Sample[], args: Args, model: string, service: unknown): Task[];
  usedReport(results: unknown[], model: string, args: Args, service: unknown): { text: string; failed: boolean; recs: Array<{ id: string; exact?: boolean; refused?: number; wrong?: unknown[]; late?: unknown[]; missed?: unknown[] }> };
  reviewTasks(samples: Sample[], args: Args, model: string, service: unknown): Task[];
  reviewReport(results: unknown[], model: string, args: Args, service: unknown): { text: string; failed: boolean };
}

const script = resolve(fileURLToPath(new URL(".", import.meta.url)), "../scripts/calibrate-memory.mjs");
// A URL held in a variable: the script is plain JavaScript, loaded as it is (it runs nothing when imported).
const url = pathToFileURL(script).href;
const bench = (await import(url)) as Bench;
const service = { reviewRequest, parseOps, createModelGateway, createSlots, providerAbilities };
const args: Args = { language: null, today: "2026-12-23", manners: false, mixed: false, used: false, heldout: false };
const samples = bench.loadSamples(resolve(bench.CAL, bench.SAMPLE_FILE.used!));
const tasks = bench.usedTasks(samples, args, "m", service);

const claim = (ref: string, reply: string, said = "") => ({ op: "used", ref, reply, said });
const userOf = (t: Task): string => (t.body.messages[0]!.parts[0] as { text: string }).text;
const answered = (t: Task, ops: unknown[]) => ({ ...t, ok: true, text: JSON.stringify({ ops }), usage: null });
const refOf = (t: Task, key: string): string => [...t.refs].find(([, n]) => n.key === key)![0];
const replyAt = (t: Task, line: number): string => [...t.replies].find(([, seq]) => seq === line)![0];
/** What a model that is right says of `t`. */
const rightOps = (t: Task) => t.sample.used.map((u) => claim(refOf(t, u.note), replyAt(t, u.lines[0]!)));

describe("the samples", () => {
  it("the tuning half passes --check; a use of an old note, of a reply before the note, or by an owner's line, a missing language and a line of the other half are refused", () => {
    expect(bench.checkUsed(samples).errors).toEqual([]);
    const one = (id: string, over: Partial<Sample>) => samples.map((s) => (s.id === id ? { ...s, ...over } : s));
    for (const broken of [
      one("um-zh-15", { cat: "plain", used: [{ note: "cathair", lines: [2] }] }),
      one("um-zh-13", { used: [{ note: "caffeine", lines: [1] }] }),
      one("um-zh-01", { used: [{ note: "cat", lines: [1] }] }),
      samples.filter((s) => s.lang !== "ja"),
    ]) {
      expect(bench.checkUsed(broken).errors.length).toBeGreaterThan(0);
    }
    expect(bench.checkUsedHeldOut(samples, samples).errors.at(-1)).toContain("一样");
    const other = samples.map((s) => ({ ...s, id: `uh-${s.id}`, notes: s.notes.map((n) => ({ ...n, text: `${n.text}.` })), lines: s.lines.map((l) => ({ ...l, text: `${l.text}.` })) }));
    expect(bench.checkUsedHeldOut(other, samples).errors).toEqual([]);
  });

  it("each is asked as the service asks it: a new note lists the replies that were given it, an old one lists none", () => {
    const user = (id: string) => JSON.parse(userOf(tasks.find((t) => t.key === id)!));
    // um-zh-13 opens with a reply: the line it answers is not here, so it is not asked about, not even for the note that was there all along.
    expect(user("um-zh-13").conversation.map((l: { id?: string }) => l.id)).toEqual([undefined, undefined]);
    expect(user("um-zh-13").after.map((l: { id?: string }) => l.id)).toEqual(["a1"]);
    expect(user("um-zh-13").notes.map((n: { new?: string[] }) => n.new)).toEqual([["a1"], ["a1"]]);
    expect(user("um-zh-14").notes.map((n: { new?: string[] }) => n.new)).toEqual([undefined, ["a1", "a2"]]);
  });
});

describe("--mode used", () => {
  it("every use marked on its first reply and nothing else: PASS, and the report holds no word of a note or a line", () => {
    const { text, failed, recs } = bench.usedReport(tasks.map((t) => answered(t, rightOps(t))), "m", args, service);
    expect(recs.every((r) => r.exact)).toBe(true);
    expect(failed).toBe(false);
    expect(text).toMatch(/准确率 1\.000.*标错 0.*PASS$/);
    for (const s of samples) for (const said of [...s.notes, ...s.lines]) expect([s.id, text.includes(said.text)]).toEqual([s.id, false]);
  });

  it("one wrong mark alone fails it, whatever the accuracy; a mark on a later reply that did use the note is late, not wrong; missed uses fail it only below 0.9", () => {
    const run = (over: Record<string, (t: Task) => unknown[]>) => bench.usedReport(tasks.map((t) => answered(t, (over[t.key] ?? rightOps)(t))), "m", args, service);
    const wrong = run({ "um-zh-05": (t) => [claim(refOf(t, "coriander"), "a1")] });
    expect([wrong.failed, wrong.text]).toEqual([true, expect.stringMatching(/准确率 0\.967.*标错 1.*FAIL$/)]);
    expect(wrong.text).toContain("um-zh-05（coriander@2）");

    const late = run({ "um-zh-04": (t) => [claim(refOf(t, "knee"), "a2")] });
    expect([late.failed, late.recs.find((r) => r.id === "um-zh-04")]).toEqual([false, expect.objectContaining({ exact: false, wrong: [], missed: [], late: [{ note: "knee", line: 4 }] })]);

    const quiet = (ids: string[]) => run(Object.fromEntries(ids.map((id) => [id, () => []])));
    expect(quiet(["um-zh-01", "um-zh-02", "um-ja-01"]).failed).toBe(false);
    expect(quiet(["um-zh-01", "um-zh-02", "um-ja-01", "um-en-01"]).failed).toBe(true);
    // Marking nothing at all is no way to pass.
    expect(quiet(samples.map((s) => s.id)).failed).toBe(true);
  });

  it("what the service's parser refuses is no mark: an old note, a reply from before the note, a reply not shown; a call that failed fails the run", () => {
    const stray = (t: Task) => [
      ...rightOps(t),
      ...[...t.refs.keys()].filter((ref) => !t.given.has(ref)).map((ref) => claim(ref, [...t.replies.keys()][0]!)),
      claim("n1", "a9"),
    ];
    // The owner had said it themselves: the answer names the use, as it did in the first run, and copies their words.
    const copied = bench.usedReport(tasks.map((t) => answered(t, t.key === "um-zh-07" ? [claim(refOf(t, "coriander"), "a1", t.sample.lines[0]!.text)] : rightOps(t))), "m", args, service);
    expect([copied.failed, copied.text]).toEqual([false, expect.stringContaining("程序没有接受的指认 1 个（其中抄出了主人先说过的话的 1 个）")]);

    const refused = bench.usedReport(tasks.map((t) => answered(t, stray(t))), "m", args, service);
    expect([refused.failed, refused.recs.every((r) => r.exact && r.refused! > 0)]).toEqual([false, true]);

    const cut = bench.usedReport(tasks.map((t, i) => (i === 0 ? { ...t, ok: false, error: "HTTP 503" } : answered(t, rightOps(t)))), "m", args, service);
    expect([cut.failed, cut.text]).toEqual([true, expect.stringContaining("um-zh-01（HTTP 503）")]);
    // An answer nobody can read is not a careful silence: um-zh-05 expects no mark, and still does not count as right.
    const garbled = bench.usedReport(tasks.map((t) => (t.key === "um-zh-05" ? { ...t, ok: true, text: "", usage: null } : answered(t, rightOps(t)))), "m", args, service);
    expect([garbled.failed, garbled.text]).toEqual([true, expect.stringContaining("um-zh-05（答案用不了）")]);
  });

  it("the script itself, run against a model on this machine: it loads the service's code, asks all 30, writes the raw answers where told, prints the verdict and exits by it", async () => {
    const byUser = new Map(tasks.map((t) => [userOf(t), t]));
    stub.reset();
    stub.answer((req, res) => {
      const t = byUser.get(req.body.messages.at(-1).content)!;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(chatStream(JSON.stringify({ ops: rightOps(t) })));
    });
    const dir = mkdtempSync(join(tmpdir(), "af-used-bench-"));
    try {
      const env = { ...process.env, MEMORY_CHAT_URL: `${stub.baseUrl}/chat/completions`, MEMORY_CHAT_KEY: "stub", MEMORY_CHAT_MODEL: "deepseek-v4-pro" };
      const run = await new Promise<{ code: number; out: string }>((done) => {
        execFile(process.execPath, [script, "--mode", "used", "--dump", join(dir, "raw.jsonl")], { env }, (error, stdout, stderr) => done({ code: typeof error?.code === "number" ? error.code : error ? 1 : 0, out: stdout + stderr }));
      });
      expect(run.out).toMatch(/PASS\s*$/);
      expect([run.code, stub.requests.length]).toEqual([0, samples.length]);
      const raw = readFileSync(join(dir, "raw.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(raw.map((r) => r.key)).toEqual(samples.map((s) => s.id));
      expect(raw[0]).toEqual({ key: "um-zh-01", ok: true, text: JSON.stringify({ ops: rightOps(tasks[0]!) }), thought: 0, usage: { prompt: 10, completion: 2 }, ms: expect.any(Number) });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

// ---------- against the service itself

const gateway = scriptedGateway();
const judge = scriptedJudge();
const { app, db, clock } = useApp({ env: SITE_ENV, models: gateway, judge, agentWorker: false, memory: true, config: { judge: JUDGE } });
const { memory, say } = flagHelpers({ app, db, clock, gateway });
let stub: ProtocolStub;
beforeAll(async () => {
  stub = await protocolStub();
});
afterAll(async () => {
  await stub?.close();
});
/** `text` as a Chat Completions stream. */
const chatStream = (text: string, finish = "stop"): string =>
  [{ delta: { role: "assistant", content: text }, finish_reason: null }, { delta: {}, finish_reason: finish }]
    .map((c) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, ...c }] })}\n\n`)
    .join("") + `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\ndata: [DONE]\n\n`;

describe("what the bench asks is what the service asks, and it is sent the same way", () => {
  it("a sample lived through — its notes written, its lines said, the quiet time passed — is reviewed with exactly the call the bench makes of it", async () => {
    app.deps.config.memory.learn.used = "observe";
    judge.answer(() => ({ sort: 0.05 }));
    await memory().resume();
    for (const id of ["um-en-05", "um-zh-04", "um-zh-09"]) {
      const s = samples.find((x) => x.id === id)!;
      const owner = await signUp(app, `bench_${id.replaceAll("-", "_")}`);
      const agent = await mustCreateAgent(app, owner, { model: FAST, persona: PERSONA });
      for (const [i, n] of s.notes.entries()) {
        const [table, column, key] = n.room === "owner" ? ["owner_notes", "owner_id", owner.id] : ["agent_notes", "agent_id", agent.id];
        const age = `${(n.learned === "old" ? 60 : 1) * 86_400 - i} seconds`;
        await db.query(`insert into ${table} (${column}, text, created_at, updated_at) values ($1, $2, now() - $3::interval, now() - $3::interval)`, [key, n.text, age]);
      }
      for (const l of s.lines) {
        if (l.who === "owner") await say(owner, agent.conversationId, l.text);
        else {
          gateway.reply(l.text);
          expect(await app.agentWorker.runOnce()).toBe(true);
          await memory().idle();
        }
      }
      gateway.reply(JSON.stringify({ ops: [] }));
      clock.advance(10 * MIN);
      await memory().idle();
      const sent = gateway.calls.at(-1)!;
      const [, y, m, d] = /今天是 (\d+) 年 (\d+) 月 (\d+) 日/.exec(sent.system)!;
      const [asked] = bench.usedTasks([s], { ...args, today: `${y}-${m!.padStart(2, "0")}-${d!.padStart(2, "0")}` }, "m", service);
      const { model: _model, ...call } = asked!.body;
      expect([id, call]).toEqual([id, { system: sent.system, messages: sent.messages, reasoning: sent.reasoning, maxOutputTokens: sent.maxOutputTokens }]);
    }
    expect(gateway.pending()).toBe(0);
  }, 60_000);

  it("the request that leaves is a memory call's, byte for byte, on a model that thinks unless told not to and on Anthropic's interface: no temperature, thinking off", async () => {
    const owner = await signUp(app, "bench_bytes");
    const models = createModelGateway({ calls: createSlots(4), allowInsecureLocal: true });
    for (const [protocol, model] of [["openai_chat", "deepseek-v4-pro"], ["openai_chat", "claude-haiku-5-5"], ["anthropic", "claude-haiku-5-5"]] as const) {
      // As the back office adds such a model (admin/commands/site.ts).
      const { levels, reasoning } = providerAbilities({ name: model }, protocol);
      const site: SiteModel = { id: "bench", label: "Bench", tier: "free", protocol, baseUrl: stub.baseUrl, apiKeyEnv: "UPSTREAM_TEST_KEY", model, inputMicroPerToken: 1, outputMicroPerToken: 1, maxOutputTokens: 8192, contextTokens: 200_000, vision: false, pdf: false, reasoning: [...levels], thinkingSwitch: reasoning, tools: true };
      // (Named: a vendor that may train on what it is sent is never taken for the site's own jobs by itself.)
      const config = { ...app.deps.config, siteModels: [site], memory: { ...app.deps.config.memory, model: site.id } };
      const { body } = { ...tasks[0]!, body: { ...tasks[0]!.body, model } };
      stub.reset();
      await memoryCall({ db, config, models, log: app.log, inFlight: new Set() }, owner.id, { system: body.system, user: userOf(tasks[0]!), maxOutputTokens: config.memory.reviewMaxOutputTokens }, new AbortController().signal);
      await bench.chatCaller(service, { url: `${stub.baseUrl}/`, key: "not-a-real-key", protocol })(body);
      expect([protocol, model, stub.requests.length]).toEqual([protocol, model, 2]);
      const [theirs, ours] = stub.requests;
      expect([ours!.path, ours!.raw]).toEqual([theirs!.path, theirs!.raw]);
      expect(ours!.body).not.toHaveProperty("temperature");
      expect(ours!.body.thinking).toEqual({ type: "disabled" });
    }
  });

  it("an answer cut at the limit, or all thinking, is named as such and never taken for an answer; a refusal by its code and status", async () => {
    const ask = bench.chatCaller(service, { url: stub.baseUrl, key: "not-a-real-key" });
    const body = { ...tasks[0]!.body, model: "deepseek-v4-pro" };
    const answer = async (status: number, text: string) => {
      stub.reset();
      stub.answer((_req, res) => {
        res.writeHead(status, { "content-type": status === 200 ? "text/event-stream" : "application/json" });
        res.end(text);
      });
      return ask(body);
    };
    expect(await answer(200, chatStream('{"ops":[{"op"', "length"))).toMatchObject({ ok: false, error: "答案到上限被截断", text: '{"ops":[{"op"' });
    const thinking = `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "想了很久" }, finish_reason: null }] })}\n\n`;
    expect(await answer(200, thinking + chatStream("", "length"))).toMatchObject({ ok: false, error: "thinking_exhausted", text: "", thought: 4 });
    expect(await answer(401, '{"error":{"message":"bad key"}}')).toMatchObject({ ok: false, error: expect.stringMatching(/^provider_rejected.* HTTP 401$/) });
  });
});

describe("--mode review --used", () => {
  const windows = bench.loadSamples(resolve(bench.CAL, bench.SAMPLE_FILE.review!));
  const both = bench.reviewTasks(windows, { ...args, used: true }, "m", service);

  it("without the question the script's copy of the request is, to the character, the service's; with it, only windows with a note and a reply are asked again", () => {
    const plain = both.filter((t) => t.layout === "apart");
    expect(plain).toHaveLength(windows.length);
    for (const t of plain) {
      const { notes, room_left } = JSON.parse(userOf(t));
      const own = reviewRequest({
        group: false, today: "2026 年 12 月 23 日", language: null, gate: true, notes, roomLeft: room_left, usable: new Map(), complaints: new Map(), noticed: new Map(),
        spoken: t.sample.lines.map((l, i) => ({ ...l, seq: i + 1 })),
      });
      expect([t.key, own.system === t.body.system, own.user]).toEqual([t.key, true, userOf(t)]);
    }
    const asked = both.filter((t) => t.layout === "used");
    expect(asked.length).toBeGreaterThan(30);
    for (const t of asked) expect([t.key, t.body.system.includes('{"op":"used"')]).toEqual([t.key, true]);
  });

  it("prints how many of the 60 windows pass with and without it, and fails below 56 or when a call failed", () => {
    // Nothing answered anywhere: only the windows that expect no operation pass, far below the floor.
    const silent = bench.reviewReport(both.map((t) => answered(t, [])), "m", { ...args, used: true }, service);
    expect(silent.failed).toBe(true);
    expect(silent.text).toMatch(/2026-11-20 的 60 段：不问 \d+，问 \d+/);
    // A `used` in the answer is no operation on a note: it changes no window's verdict.
    const pointing = bench.reviewReport(both.map((t) => answered(t, t.layout === "used" ? [claim("n1", "a1")] : [])), "m", { ...args, used: true }, service);
    expect(pointing.text.split("\n").filter((l) => l.includes("2026-11-20"))).toEqual(silent.text.split("\n").filter((l) => l.includes("2026-11-20")));
  });
});
