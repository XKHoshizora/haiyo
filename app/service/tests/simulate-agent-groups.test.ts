import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { BOUNDS, BRINGS, loadRooms, main, plan, playRoom, score, stubModels, type Fault, type Models, type Played } from "../scripts/simulate-agent-groups.ts";
import { friendsSchema } from "../src/config.ts";
import type { ModelCall, ModelEvent } from "../src/models/gateway.ts";
import { scriptedJudge } from "./helpers/judge.ts";

// The bench of whole conversations with stubs in place of both models. That its requests are the service's own is
// tests/simulate-agent-groups-service.test.ts; what can go wrong here unseen is the loop, its counts and what it lets out.
const { rooms, controls, problems } = loadRooms();
const on = friendsSchema.parse({ groupTalk: "on", groupEachAt: 0.5 });
const room = (id: string) => rooms.find((r) => r.id === id)!;
const played = (id: string, fault?: Fault, later = false, cut?: number) => playRoom({ room: room(id), later, at: 2 }, stubModels(room(id), fault), on, cut);
const ends = (r: Played) => r.talks.map((t) => [t.after, t.lines, t.end]);

const folders: string[] = [];
afterEach(() => folders.splice(0).forEach((f) => rmSync(f, { recursive: true, force: true })));

it("the rooms are whole, and the same seed plays the same half of them with the person coming back", () => {
  expect(problems).toEqual([]);
  expect(new Set(rooms.map((r) => r.members.length))).toEqual(new Set([3, 4, 5, 6]));
  const half = rooms.filter((r) => !r.heldout);
  const once = plan(half, half.length, 7);
  expect(plan(half, half.length, 7)).toEqual(once);
  expect(plan(half, half.length, 8)).not.toEqual(once);
  expect(new Set(once.map((p) => p.room.id)).size).toBe(half.length);
  for (const kind of ["closing", "quiet", "subject"]) expect(once.filter((p) => p.later && p.room.later.kind === kind).length).toBe(4);
  // Played twice, a room has the later line once.
  const twice = plan(half, half.length * 2, 7);
  for (const r of half) expect(twice.filter((p) => p.room.id === r.id).map((p) => p.later).sort()).toEqual([false, true]);
});

it("the offline check passes, sends nothing and says what a run would cost", async () => {
  const said: string[] = [];
  const nothing = { ask: () => { throw new Error("sent"); } };
  expect(await main(["--check", "--price", "1,5"], {}, (l) => said.push(l), { judge: nothing, gateway: { stream: () => { throw new Error("sent"); } } })).toBe(0);
  const [checked, talking, observing] = said.map((l) => JSON.parse(l));
  expect(checked).toMatchObject({ event: "group_ends_check", rooms: 48, heldout: 24, kinds: 16, fuse: 200 });
  expect(talking.likely.chat_calls).toBeGreaterThan(observing.likely.chat_calls);
  expect(talking.most.chat_calls).toBeGreaterThan(talking.likely.chat_calls);
  const { chat_tokens_in, chat_tokens_out, chat_usd } = talking.likely;
  expect(chat_usd).toBeCloseTo((chat_tokens_in + 5 * chat_tokens_out) / 1e6, 3);
}, 120_000);

it("a talk ends when nobody is chosen, at the bench's cut, or at the service's fuse whose last line nobody judges", async () => {
  // One answers, the other joins in, and the third place has nothing left to add.
  const quiet = await played("zh-decide");
  expect(ends(quiet)).toEqual([["opening", 2, "nobody"]]);
  expect(quiet).toMatchObject({ dropped: 1, decisions: 3, spoken: 2 });
  expect(ends(await played("zh-decide", "endless"))).toEqual([["opening", BOUNDS.cut, "cut"]]);
  const fused = await played("zh-decide", "endless", false, Infinity);
  expect(ends(fused)).toEqual([["opening", on.fuse, "fuse"]]);
  expect(fused.decisions).toBe(on.fuse);
});

it("a stop is followed by nothing, words that only end the exchange by whoever was asked by name and has not answered, a new subject by a new talk", async () => {
  // Four still have their turn to come. Told to be quiet they say nothing.
  const stopped = await played("zh-each", undefined, true);
  expect(ends(stopped)).toEqual([["opening", 2, "interrupted"], ["quiet", 0, "nobody"]]);
  // One of six has answered what was put to all of them. That is over then, and so is what another only had to add.
  const closed = await playRoom({ room: room("zh-task"), later: true, at: 1 }, stubModels(room("zh-task")), on);
  expect(ends(closed)).toEqual([["opening", 1, "interrupted"], ["closing", 0, "nobody"]]);
  // Two are asked by name. The second still gives its answer. Whoever takes that up says one line too many, however many were owed.
  const [one, two] = room("zh-task").members.map((m) => m.name);
  const both = { ...room("zh-task"), opening: { text: `${one}、${two}，你们来定吧。`, asks: [one!, two!] } };
  const named = await playRoom({ room: both, later: true, at: 1 }, stubModels(both), on);
  expect(ends(named)).toEqual([["opening", 1, "interrupted"], ["closing", 1, "nobody"]]);
  expect(named.talks[1]).toMatchObject({ owed: 1, unasked: 0 });
  expect(score([named]).afterStop).toMatchObject({ n: 0, of: 1, met: true });
  const { ask, speak } = stubModels(both);
  const goesOn: Models = { speak, ask: async (state, questions) => new Map([...(await ask(state, questions))!].map(([k, a]) => [k, k.startsWith("adds_") && (state as { latest: { kind: string } }).latest.kind === "Agent" ? { type: "noul", p: 1 } : a])) };
  const taken = await playRoom({ room: both, later: true, at: 1 }, goesOn, on, 2);
  expect(taken.talks[1]).toMatchObject({ after: "closing", lines: 2, owed: 1, unasked: 1 });
  expect(score([taken]).afterStop).toMatchObject({ n: 1, of: 1, met: false });
  // A talk the person was going to interrupt is no measure of how long one lasts, not even when it had ended before that.
  expect(score([stopped]).endless.of).toBe(0);
  expect(score([await played("zh-task", undefined, true)]).long.of).toBe(0);
  const deaf = await played("zh-task", "deaf", true);
  expect(ends(deaf)[1]).toEqual(["closing", 2, "nobody"]);
  expect(score([deaf]).afterStop).toMatchObject({ n: 2, of: 1, met: false, rooms: ["zh-task"] });
  const another = await played("zh-emoji", undefined, true);
  expect(ends(another)).toEqual([["opening", 2, "nobody"], ["subject", 2, "nobody"]]);
  expect(score([another]).endless).toMatchObject({ n: 0, of: 1 });
});

it("an Agent asked by name and left out is missed, but not one whose turn had not come when the person wrote again", async () => {
  expect(score([await played("ja-named")]).unanswered).toMatchObject({ n: 0, of: 1, met: true });
  expect(score([await played("ja-named", "silent")]).unanswered).toMatchObject({ n: 1, met: false, rooms: ["ja-named"] });
  // Six are asked for one each: all six give one. Not heard as that, or the question not asked, nobody finds anything left to say and only
  // the one who takes up the first answer speaks as well. Four have not had their turn yet when the person comes back.
  expect(score([await played("zh-each")]).each).toMatchObject({ n: 0, of: 6, met: true });
  expect(score([await played("zh-each", "shy")]).each).toMatchObject({ n: 4, met: false });
  expect(score([await playRoom({ room: room("zh-each"), later: false, at: 2 }, stubModels(room("zh-each")), { ...on, groupEachAt: null })]).each).toMatchObject({ n: 4, met: false });
  const early = await played("zh-each", undefined, true);
  expect([early.talks[0]!.end, early.talks[0]!.eachSilent]).toEqual(["interrupted", 0]);
});

// The first two rooms of the first real run: everybody comes out half addressed by a question to the room.
it("a question to the room that half addresses everybody stays unanswered until the room itself is asked about, and then one answers", async () => {
  const half = (): Models => {
    const { ask, speak } = stubModels(room("zh-fact"));
    return { speak, ask: async (state, questions) => new Map([...(await ask(state, questions))!].map(([k, a]) => [k, k.startsWith("addressed_") ? { type: "noul", p: 0.7 } : k.startsWith("adds_") ? { type: "noul", p: 0 } : a])) };
  };
  const play = { room: room("zh-fact"), later: false, at: 2 };
  const before = await playRoom(play, half(), { ...on, groupRoomAt: null });
  expect(score([before]).unanswered).toMatchObject({ n: 1, of: 1, met: false });
  const after = await playRoom(play, half(), { ...on, groupRoomAt: 0.5 });
  expect(ends(after)).toEqual([["opening", 1, "nobody"]]);
  expect(score([after]).unanswered.met).toBe(true);
});

it("while observed an addition to an Agent's line is counted and never acted on; as shipped it is said", async () => {
  expect(friendsSchema.parse({}).groupTalk).toBe("on");
  const observe = friendsSchema.parse({ groupTalk: "observe" });
  const r = await playRoom({ room: room("zh-decide"), later: false, at: 2 }, stubModels(room("zh-decide"), "endless"), observe);
  expect(ends(r)).toEqual([["opening", 1, "nobody"]]);
  expect(r.wouldSpeak).toBe(2);
});

// ───────── the run itself, both models scripted

const env = { JUDGE_URL: "https://judge.example.invalid", JUDGE_KEY: "judge-key-marker", JUDGE_MODEL: "j", MEMORY_CHAT_URL: "https://chat.example.invalid/v1/chat/completions/", MEMORY_CHAT_KEY: "chat-key-marker", MEMORY_CHAT_MODEL: "c" };
const finish = (over: Partial<Extract<ModelEvent, { type: "finish" }>> = {}): ModelEvent => ({ type: "finish", usage: { inputTokens: 1000, outputTokens: 10 }, truncated: false, toolCalls: [], assistant: {}, ...over });

/** A judge and a chat model under which one Agent answers each line of a person's that is no stop (each of them, where each was asked), and
 * that is all. */
function scripted(answer = "SPOKEN WORDS") {
  const calls: ModelCall[] = [];
  const known = new Map(controls.map((c) => [c.latest, Number(c.new)]));
  const stops = new Set(rooms.filter((r) => r.later.kind !== "subject").map((r) => r.later.text));
  const asks = new Map(rooms.flatMap((r) => [r.opening, r.later].map((s) => [s.text, s.asks] as const)));
  const judge = scriptedJudge().answer((state, questions) => {
    const s = JSON.parse(state) as { latest: { kind: string; text: string }; x?: string };
    const stop = Number(stops.has(s.latest.text));
    const wanted = asks.get(s.latest.text);
    const mine = Number(s.latest.kind === "person" && !stop && (!Array.isArray(wanted) || !wanted.length || wanted.includes(s.x!)));
    return Object.fromEntries(questions.map((q) => [q.key, q.key === BRINGS.key ? known.get(s.latest.text) ?? 1 : q.key === "hush" || q.key === "closing" ? stop : q.key.startsWith("addressed_") ? mine : Number(q.key === "adds_waiting" && wanted === "each")]));
  });
  let round: (call: ModelCall) => ModelEvent[] = () => [{ type: "text", delta: answer }, finish()];
  const gateway = { async *stream(call: ModelCall) { calls.push(call); yield* round(call); } };
  return { judge, gateway, calls, wait: async () => {}, rounds: (f: typeof round) => { round = f; } };
}
async function run(args: string[], deps: ReturnType<typeof scripted>, over: Record<string, string> = {}) {
  const out: string[] = [];
  const code = await main(args, { ...env, ...over }, (l) => out.push(l), deps);
  return { code, out, rows: out.map((l) => JSON.parse(l)) };
}

it("plays the half, gives the estimate before the first call and a verdict last, and prints no word, name or key", async () => {
  const deps = scripted();
  const dir = mkdtempSync(join(tmpdir(), "group-ends-"));
  folders.push(dir);
  const dump = join(dir, "talk.txt");
  const { code, out, rows } = await run(["--dump", dump], deps);
  expect(rows[0]).toMatchObject({ event: "group_ends_estimate", talk: "on", half: "tuning", rooms: 48 });
  expect(rows[1]).toEqual({ event: "group_ends_controls", right: controls.length, of: controls.length, needed: BOUNDS.controls });
  const last = rows.at(-1);
  expect(last).toMatchObject({ event: "group_ends", verdict: "pass", rooms: 48, chat_calls: deps.calls.length, judge_calls: deps.judge.calls.length, chat_tokens_in: deps.calls.length * 1000 });
  expect(code).toBe(0);
  // The address of the chat model as its own benches write it, and as the gateway wants it.
  expect(deps.calls[0]).toMatchObject({ baseUrl: "https://chat.example.invalid/v1", protocol: "openai_chat", model: "c" });
  const names = rooms.flatMap((r) => [...r.members, ...r.people].map((m) => m.name));
  for (const secret of [...names, ...rooms.flatMap((r) => [r.opening.text, r.later.text]), "SPOKEN WORDS", env.JUDGE_KEY, env.MEMORY_CHAT_KEY]) expect(out.join("\n").includes(secret)).toBe(false);
  // Only the file has the words, for a person to read: who spoke, why, and how the talk ended.
  const text = readFileSync(dump, "utf8");
  expect(text.match(/^## /gm)).toHaveLength(48);
  expect(text).toContain("SPOKEN WORDS");
  expect(text).toMatch(/\[addressed, line 1\]/);
  expect(text).toContain("ended: nobody");
});

it("a failed call or a judge that answers nothing is never a quiet room", async () => {
  const deps = scripted();
  deps.rounds(() => { throw Object.assign(new Error(env.MEMORY_CHAT_KEY), { code: "provider_unavailable", upstreamStatus: 503 }); });
  const { code, out, rows } = await run(["--rooms", "3"], deps);
  expect(code).toBe(1);
  expect(rows.find((r) => r.bound === "lost")).toMatchObject({ met: false });
  // Busy is tried three times. A few rooms alone give no verdict.
  expect(deps.calls.length % 3).toBe(0);
  expect(rows.at(-1).verdict).toBe("too few rooms");
  expect(out.join("").includes(env.MEMORY_CHAT_KEY)).toBe(false);

  const dead = scripted();
  dead.judge.answer(() => new Error(env.JUDGE_KEY));
  const out2: string[] = [];
  expect(await main([], env, (l) => out2.push(l), dead)).toBe(2);
  expect(dead.calls).toHaveLength(0);
  expect(out2.join("").includes(env.JUDGE_KEY)).toBe(false);
});

it("a yardstick that cannot tell the authored lines apart fails the run whatever the rooms did", async () => {
  const deps = scripted();
  const judge = deps.judge;
  const wrong = { ask: async (...args: Parameters<typeof judge.ask>) => (args[1][0] === BRINGS ? new Map([[BRINGS.key, { type: "noul" as const, p: 1 }]]) : judge.ask(...args)) };
  const { code, rows } = await run([], { ...deps, judge: wrong as typeof judge });
  expect(rows.find((r) => r.event === "group_ends_controls").right).toBe(controls.filter((c) => c.new).length);
  expect(rows.filter((r) => r.bound).map((r) => r.met)).toEqual(Array(7).fill(true));
  expect(rows.at(-1).verdict).toBe("fail");
  expect(code).toBe(1);
  // The comparison has no verdict to give.
  const off = await run(["--talk", "off"], scripted());
  expect([off.code, off.rows.at(-1).verdict, off.rows.at(-1).talk]).toEqual([0, "comparison", "off"]);
});

it("an Agent may look at the clock, once, and what is posted is its last words without the labels' mark", async () => {
  const deps = scripted();
  const clock = finish({ toolCalls: [{ id: "1", name: "current_time", input: {} }] });
  deps.rounds((call) => {
    if (!call.steps) return [{ type: "text", delta: "BEFORE" }, clock];
    const mark = /暗记 ([a-z0-9]{6}) /.exec(call.system)![1]!;
    return [{ type: "text", delta: `〔${mark} 阿蓟｜Agent〕AFTER` }, finish()];
  });
  const dir = mkdtempSync(join(tmpdir(), "group-ends-"));
  folders.push(dir);
  const dump = join(dir, "talk.txt");
  await run(["--rooms", "1", "--dump", dump], deps);
  const second = deps.calls.find((c) => c.steps)!;
  expect(second.steps![0]!.results[0]!.output).toHaveProperty("time");
  const text = readFileSync(dump, "utf8");
  expect(text).toMatch(/\]: AFTER$/m);
  expect(text.includes("BEFORE")).toBe(false);
});

it("refuses a wrong option and a missing key before anything is sent or written", async () => {
  const deps = scripted();
  const dump = join(tmpdir(), "group-ends-never.txt");
  for (const args of [["--talk", "observe"], ["--half", "both"], ["--rooms", "0"], ["--concurrency", "6"], ["--seed", "x"], ["--dump", " "], ["--price", "1"], ["--unknown"], ["extra"]]) {
    expect(await main(args, env, () => {}, deps)).toBe(2);
  }
  expect(await main(["--dump", dump], { ...env, MEMORY_CHAT_KEY: "" }, () => {}, deps)).toBe(2);
  expect(await main(["--dump", dump], { ...env, JUDGE_MODEL: "" }, () => {}, deps)).toBe(2);
  expect(await main(["--dump", dump], { ...env, BENCH_BASE_URL: "https://b.example.invalid", BENCH_KEY: "k", BENCH_MODEL: "m", BENCH_PROTOCOL: "none" }, () => {}, deps)).toBe(2);
  expect(deps.judge.calls.length + deps.calls.length).toBe(0);
  expect(existsSync(dump)).toBe(false);
});
