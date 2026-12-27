import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { calibrate, FILE_WORDINGS } from "../scripts/calibrate-group-follow.ts";
import { scriptedJudge } from "./helpers/judge.ts";

it("validates both wordings and both halves offline and refuses an incomplete measurement", async () => {
  const offline = vi.fn(() => { throw new Error("unexpected judge"); });
  const emit = vi.fn();
  await calibrate(["--check"], emit, offline);
  expect(emit).toHaveBeenCalledWith({ event: "group_follow_check", items: 120, heldout: 60, yes: 60, zh: 80, ja: 25, en: 15, wordings: ["zh", "en"] });
  for (const args of [["--heldout"], ["--heldout", "--at", "1.01"], ["--tune", "--heldout"], ["--tune", "--at", "0.5"]]) {
    await expect(calibrate(args, emit, offline)).rejects.toThrow(/Use --check/);
  }
  expect(offline).not.toHaveBeenCalled();
});

// ───────── --room

type RoomLine = { message: string; label: string | string[]; class: string };
const roomLines = new Map(["group-room", "group-room-heldout", "group-room-heldout-2", "group-room-tasks"].flatMap((name) =>
  readFileSync(new URL(`../calibration/${name}.jsonl`, import.meta.url), "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l) as RoomLine)).map((l) => [l.message, l]));
/** The live room of 2026-12-23: whoever is not plainly meant comes out half addressed. `en` says yes to everything, `noReply` to nothing. */
const liveRoom = () => scriptedJudge().answer((state, questions) => {
  const { latest, x } = JSON.parse(state) as { latest: { text: string }; x: string };
  const { label, class: kind } = roomLines.get(latest.text)!;
  const meant = label === "everybody" || (Array.isArray(label) && label.includes(x));
  return Object.fromEntries(questions.map((q) => [q.key, q.key === "closing" ? Number(kind === "thanks") : ["room_zh", "room_task"].includes(q.key) ? (label === "one" ? 0.8 : 0.3) : q.key === "room_en" ? 1 : q.key.startsWith("addressed_") ? (meant ? 0.97 : 0.65) : q.key.startsWith("adds_") ? 0.5 : 0]));
});

it("--room asks every wording in the one request that asks about the line, and chooses only what answers every open question and leaves the rest alone", async () => {
  const judge = liveRoom();
  const rows: Record<string, any>[] = [];
  expect(await calibrate(["--room", "--tune"], (r) => rows.push(r), () => judge)).toBe(true);
  const first = judge.calls.filter((c) => c.questions.some((q) => q.key === "closing"));
  expect(first).toHaveLength(250);
  expect(first.every((c) => c.questions.filter((q) => q.key.startsWith("room")).map((q) => q.key).join() === "room_zh,room_task,room_en,room_noReply")).toBe(true);
  expect(judge.calls.filter((c) => c.questions.some((q) => q.key.startsWith("room")))).toHaveLength(250);
  // 86 lines are open to anybody. Each is read in a room of Agents that take part by themselves and in one of new ones.
  expect(rows.find((r) => r.event === "group_room_before")).toMatchObject({ at: null, unanswered: 172, met: false });
  const at = (wording: string, step: number) => rows.find((r) => r.event === "group_room_tune" && r.wording === wording && r.at === step)!;
  expect(at("zh", 0.5)).toMatchObject({ unanswered: 0, crowded: 0, astray: 0, intruding: 0, lost: 0, remarks_answered: 0, short: 0, met: true, wrong: [] });
  expect(at("zh", 0.3)).toMatchObject({ intruding: 90, met: false });
  expect(at("zh", 0.85)).toMatchObject({ unanswered: 172, met: false });
  const chosen = Object.fromEntries(rows.filter((r) => r.event === "group_room_chosen").map((r) => [r.wording, r.chosen]));
  expect(chosen).toEqual({ zh: { at: 0.55, remarks_answered: 0, steps: 10 }, task: { at: 0.55, remarks_answered: 0, steps: 10 }, en: null, noReply: null });
  // Ids and numbers alone.
  const said = JSON.stringify(rows);
  for (const line of roomLines.keys()) expect(said.includes(line)).toBe(false);
});

it("--room is no pass with a call lost, and the held-out half needs its file, a threshold and a known wording", async () => {
  const judge = liveRoom();
  let calls = 0;
  const losing = { ask: async (...args: Parameters<typeof judge.ask>) => (++calls === 2 ? Promise.reject(new Error("down")) : judge.ask(...args)) };
  const rows: Record<string, unknown>[] = [];
  expect(await calibrate(["--room", "--tune"], (r) => rows.push(r), () => losing)).toBe(false);
  expect(rows.find((r) => r.event === "group_room_tune")).toMatchObject({ lost: 2 });
  expect(JSON.stringify(rows)).not.toContain("down");
  const offline = vi.fn(() => { throw new Error("unexpected judge"); });
  await calibrate(["--room", "--check"], () => {}, offline);
  for (const args of [["--heldout"], ["--heldout", "--at", "0.5", "--wording", "ja"], ["--tune", "--at", "0.5"]]) await expect(calibrate(["--room", ...args], () => {}, offline)).rejects.toThrow(/Use --check/);
  expect(offline).not.toHaveBeenCalled();
});

// ───────── --each

type EachFile = { casts: Array<{ id: string; heldout: boolean }>; lines: Array<{ id: string; cast: string; class: string; message: string }> };
const eachFile = JSON.parse(readFileSync(new URL("../calibration/group-each.json", import.meta.url), "utf8")) as EachFile;
const wantsEach = new Set(["round", "all", "vote", "pair"]);
/** `zh` tells them apart but for the 「大家觉得呢」 kind, half sure; `en` hears one from each in everything, `others` in nothing. */
const eachJudge = () => scriptedJudge().answer((state, questions) => {
  const { latest } = JSON.parse(state) as { latest: { text: string } };
  const { class: kind } = eachFile.lines.find((l) => l.message === latest.text)!;
  return Object.fromEntries(questions.map((q) => [q.key, q.key === "each_zh" ? (wantsEach.has(kind) ? 0.8 : kind === "opinion" ? 0.4 : 0.1) : q.key === "each_en" ? 1 : 0]));
});

it("--each asks every wording in the one request that asks about the line, sixty in all, and keeps the middle of the steps that hold", async () => {
  const judge = eachJudge();
  const rows: Record<string, any>[] = [];
  expect(await calibrate(["--each", "--tune"], (r) => rows.push(r), () => judge)).toBe(true);
  expect(judge.calls).toHaveLength(60);
  for (const c of judge.calls) expect(c.questions.map((q) => q.key)).toEqual(["hush", "addressed_0", "adds_0", "closing", "each_zh", "each_en", "each_others"]);
  const at = (wording: string, step: number) => rows.find((r) => r.event === "group_each_tune" && r.wording === wording && r.at === step)!;
  expect(at("zh", 0.5)).toMatchObject({ missed: 0, crowded: 0, loose: 0, lost: 0, met: true, wrong: [] });
  expect(at("zh", 0.4)).toMatchObject({ missed: 0, crowded: 0, loose: 7, met: false });
  expect(at("zh", 0.85)).toMatchObject({ missed: 24, met: false });
  expect(at("en", 0.5)).toMatchObject({ missed: 0, crowded: 22, loose: 14, met: false });
  const chosen = Object.fromEntries(rows.filter((r) => r.event === "group_each_chosen").map((r) => [r.wording, r.chosen]));
  expect(chosen).toEqual({ zh: { at: 0.6, errors: 0, steps: 8 }, en: null, others: null });
  // Ids and numbers alone, and of the tuning half alone.
  const said = JSON.stringify(rows);
  for (const line of eachFile.lines) expect(said.includes(line.message)).toBe(false);
  const heldout = new Set(eachFile.casts.filter((c) => c.heldout).map((c) => c.id));
  const kept = eachFile.lines.filter((l) => heldout.has(l.cast)).map((l) => l.id);
  expect(kept).toHaveLength(60);
  expect(rows.some((r) => kept.includes(r.id))).toBe(false);
});

it("--each is no pass with a call lost, and the held-out half is judged once at one wording and threshold", async () => {
  const offline = vi.fn(() => { throw new Error("unexpected judge"); });
  const emit = vi.fn();
  expect(await calibrate(["--each", "--check"], emit, offline)).toBe(true);
  expect(emit).toHaveBeenCalledWith(expect.objectContaining({ event: "group_each_check", lines: 120, heldout: 60, each: 48 }));
  for (const args of [["--heldout"], ["--heldout", "--at", "0.5", "--wording", "noReply"], ["--tune", "--at", "0.5"], ["--room", "--check"]]) await expect(calibrate(["--each", ...args], () => {}, offline)).rejects.toThrow(/Use --check/);
  expect(offline).not.toHaveBeenCalled();
  const judge = eachJudge();
  const rows: Record<string, any>[] = [];
  expect(await calibrate(["--each", "--heldout", "--at", "0.6", "--wording", "zh"], (r) => rows.push(r), () => judge)).toBe(true);
  expect(rows.filter((r) => r.event).map((r) => [r.event, r.at, r.met])).toEqual([["group_each_heldout", 0.6, true]]);
  let calls = 0;
  const losing = { ask: async (...args: Parameters<typeof judge.ask>) => (++calls === 2 ? Promise.reject(new Error("down")) : judge.ask(...args)) };
  rows.length = 0;
  expect(await calibrate(["--each", "--heldout", "--at", "0.6", "--wording", "zh"], (r) => rows.push(r), () => losing)).toBe(false);
  expect(rows.at(-1)).toMatchObject({ lost: 1, met: false });
  expect(JSON.stringify(rows)).not.toContain("down");
});

it("--each --blind sends the service's own questions about every line and counts each way its decision can be wrong", async () => {
  type Line = { message: string; each: boolean; to: string[] };
  const { lines } = JSON.parse(readFileSync(new URL("../calibration/group-each-blind.json", import.meta.url), "utf8")) as { lines: Line[] };
  const run = async (each: (line: Line) => number, meant: (line: Line, name: string) => number) => {
    const judge = scriptedJudge().answer((state, questions) => {
      const seen = JSON.parse(state) as { latest: { text: string }; x: string };
      const line = lines.find((l) => l.message === seen.latest.text)!;
      return Object.fromEntries(questions.map((q) => [q.key, q.key === "each" ? each(line) : q.key.startsWith("addressed_") ? meant(line, seen.x) : 0]));
    });
    const rows: Record<string, unknown>[] = [];
    const ok = await calibrate(["--each", "--blind"], (r) => rows.push(r), () => judge);
    expect(rows).toHaveLength(81);
    for (const { message } of lines) expect(JSON.stringify(rows)).not.toContain(message);
    expect(judge.calls[0]!.questions.map((q) => q.key)).toEqual(expect.arrayContaining(["hush", "closing", "room", "each"]));
    return { ok, ...rows.at(-1) };
  };
  const right = (line: Line, name: string) => (line.to.includes(name) ? 0.7 : 0.4);
  expect(await run((l) => (l.each ? 0.6 : 0.1), right)).toMatchObject({ ok: true, short: 0, astray: 0, crowded: 0, loose: 0, lost: 0, wrong: [] });
  expect(await run(() => 0.59, right)).toMatchObject({ ok: false, short: 40, crowded: 0 });
  // Eight lines ask the Agents for nothing (`aside`) and get a place only when they are taken for the ones spoken to.
  expect(await run(() => 1, right)).toMatchObject({ ok: false, short: 0, astray: 0, crowded: 24, loose: 8 });
  expect(await run(() => 1, () => 1)).toMatchObject({ ok: false, short: 0, astray: 14, crowded: 24, loose: 16 });
});

// ───────── --discuss

type DiscussLine = { id: string; cast: string; class: string; message: string; to?: string[] };
const discussFile = JSON.parse(readFileSync(new URL("../calibration/group-discuss.json", import.meta.url), "utf8")) as { lines: DiscussLine[]; rounds: Array<{ id: string; cast: string; message: string; x: string; new: boolean }> };
const wantsTalk = new Set(["discuss", "ideas", "debate", "chat", "some"]);
/** `discuss_zh` tells them apart, `discuss_en` hears a discussion everywhere, `each_several` nowhere, and `each_zhDiscuss` no longer hears one from each. */
const discussJudge = () => scriptedJudge().answer((state, questions) => {
  const { latest, x } = JSON.parse(state) as { latest: { text: string }; x: string };
  if (questions[0]!.key === "adds_waiting") return { adds_waiting: discussFile.rounds.find((r) => r.message === latest.text && r.x === x)!.new ? 0.8 : 0.4 };
  const line = discussFile.lines.find((l) => l.message === latest.text), talk = !!line && wantsTalk.has(line.class);
  const each = Number(wantsEach.has(eachFile.lines.find((l) => l.message === latest.text)?.class ?? ""));
  return Object.fromEntries(questions.map((q) => [q.key, q.key === "discuss_zh" ? (talk ? 0.8 : 0.2) : q.key === "discuss_en" ? 1 : q.key === "each_zhDiscuss" ? (talk ? 0.8 : 0.2) : q.key.startsWith("each_") ? each
    : q.key.startsWith("addressed_") ? (talk && (!line.to || line.to.includes(x)) ? 0.7 : 0.3) : 0]));
});

it("--discuss measures every candidate in one request on the new lines, and passes none that makes an old line worse", async () => {
  const judge = discussJudge();
  let under = 0, most = 0;
  const counting = { ask: async (...args: Parameters<typeof judge.ask>) => { most = Math.max(most, ++under); await new Promise((r) => setTimeout(r, 1)); under--; return judge.ask(...args); } };
  const rows: Record<string, any>[] = [];
  expect(await calibrate(["--discuss", "--tune"], (r) => rows.push(r), () => counting)).toBe(true);
  expect(most).toBe(8);
  const first = judge.calls.filter((c) => c.questions.some((q) => q.key === "closing"));
  // Forty-eight new lines, and the sixty and two hundred and fifty old ones; the twelve rounds are asked one question each.
  expect(first).toHaveLength(358);
  for (const c of first) expect(c.questions.map((q) => q.key).filter((k) => /^(each|discuss)/.test(k))).toEqual(["each_zh", "each_zhDiscuss", "each_several", "discuss_zh", "discuss_en"]);
  expect(judge.calls.filter((c) => c.questions[0]!.key === "adds_waiting")).toHaveLength(12);
  expect(rows[0]).toMatchObject({ event: "group_discuss_today", at: 0.6, missed: 24, crowded: 0, met: false });
  const chosen = Object.fromEntries(rows.filter((r) => r.event === "group_discuss_chosen").map((r) => [r.candidate, r]));
  expect(chosen.discuss_zh).toMatchObject({ chosen: { at: 0.5, errors: 0, steps: 12 }, missed: 0, short: 0, astray: 0, crowded: 0, loose: 0, lost: 0, worse: [], met: true });
  expect(chosen.discuss_en).toMatchObject({ chosen: null, crowded: 17, loose: 7, met: false });
  expect(chosen.discuss_en.old).toMatchObject({ each_crowded: 17, each_loose: 14 });
  expect(chosen.each_several.chosen).toBeNull();
  // Right about every new line, and no longer about the old ones.
  expect(chosen.each_zhDiscuss).toMatchObject({ chosen: null, missed: 0, crowded: 0, old: { each_missed: 24 }, was: { each_missed: 0 }, met: false });
  expect(rows.at(-1)).toMatchObject({ event: "group_discuss_new_chosen", chosen: { at: 0.6, repeats: 0, steps: 8 }, wrong: [] });
  // Counts, and ids of the tuning half alone.
  const said = JSON.stringify(rows);
  for (const { message } of [...discussFile.lines, ...discussFile.rounds]) expect(said.includes(message)).toBe(false);
  const heldout = new Set(eachFile.casts.filter((c) => c.heldout).map((c) => c.id));
  for (const l of [...discussFile.lines, ...discussFile.rounds]) if (heldout.has(l.cast)) expect(said.includes(l.id)).toBe(false);
});

it("--discuss is no pass with a call lost, and its held-out half is judged at one candidate and its numbers", async () => {
  const offline = vi.fn(() => { throw new Error("unexpected judge"); });
  const emit = vi.fn();
  expect(await calibrate(["--discuss", "--check"], emit, offline)).toBe(true);
  expect(emit).toHaveBeenCalledWith(expect.objectContaining({ event: "group_discuss_check", lines: 96, heldout: 48, rounds: 24 }));
  for (const args of [["--heldout"], ["--heldout", "--at", "0.5", "--wording", "zh"], ["--tune", "--new", "0.5"], ["--heldout", "--at", "0.5", "--new", "2"], ["--each", "--check"]]) {
    await expect(calibrate(["--discuss", ...args], () => {}, offline)).rejects.toThrow(/Use --check/);
  }
  expect(offline).not.toHaveBeenCalled();
  const judge = discussJudge();
  const run = async (args: string[], asked: { ask: typeof judge.ask } = judge) => {
    const rows: Record<string, any>[] = [];
    return { ok: await calibrate(["--discuss", "--heldout", "--wording", "discuss_zh", ...args], (r) => rows.push(r), () => asked), rows };
  };
  const right = await run(["--at", "0.5", "--new", "0.6"]);
  expect([right.ok, right.rows.map((r) => [r.event, r.at, r.met])]).toEqual([true, [["group_discuss_today", 0.6, false], ["group_discuss_heldout", 0.5, true], ["group_discuss_new_heldout", 0.6, true]]]);
  // A number that takes a place from somebody with something to say is no pass either.
  expect((await run(["--at", "0.5", "--new", "0.9"])).rows.at(-1)).toMatchObject({ silenced: 6, met: false });
  let calls = 0;
  const lost = await run(["--at", "0.5", "--new", "0.6"], { ask: async (...args) => (++calls === 2 ? Promise.reject(new Error("down")) : judge.ask(...args)) });
  expect([lost.ok, lost.rows[1]!.lost, JSON.stringify(lost.rows).includes("down")]).toEqual([false, 1, false]);
});

type FileSaid = string | { files: string[]; text?: string };
const filesFile = JSON.parse(readFileSync(new URL("../calibration/group-files.json", import.meta.url), "utf8")) as { lines: Array<{ id: string; cast: string; class: string; tail?: Array<[string, FileSaid]>; message: FileSaid; to?: string[] }> };
/** Hears what is asked of all of them with a file only where it is told what kind it is; words alone, and whoever a line is said to, it always hears. */
const filesJudge = () => scriptedJudge().answer((state, questions) => {
  const { earlier, latest, x } = JSON.parse(state) as { earlier: Array<{ text: string }>; latest: { text: string }; x: string };
  const seen = JSON.stringify([...earlier, latest].map((l) => l.text));
  const line = filesFile.lines.find((l) => Object.values(FILE_WORDINGS).some((tell) => JSON.stringify([...(l.tail ?? []).map(([, said]) => said), l.message].map((m) => (typeof m === "string" ? m : tell(m)))) === seen))!;
  const heard = line.class !== "remark" && !line.to && !(typeof line.message !== "string" && latest.text.startsWith("[文件] "));
  return Object.fromEntries(questions.map((q) => [q.key, q.key === "room" ? (heard ? 0.9 : 0.1) : q.key.startsWith("addressed_") && line.to?.includes(x) ? 0.95 : 0.1]));
});

it("--files tells the decision of a file in both ways, eight calls at a time, and takes the one that reaches somebody", async () => {
  expect(FILE_WORDINGS.now({ files: ["a.jpg", "b.pdf"] })).toBe("[文件] a.jpg、b.pdf");
  expect(FILE_WORDINGS.now({ files: ["a.jpg"], text: "谁的？" })).toBe("[文件] 谁的？");
  expect([{ files: ["a.JPG"] }, { files: ["a.jpg", "b.png"], text: "哪张好？" }, { files: ["录音.m4a"] }, { files: ["合同.pdf"], text: "看看" }].map(FILE_WORDINGS.kind)).toEqual(["[图片]", "[2 张图片] 哪张好？", "[录音]", "[文件：合同.pdf] 看看"]);
  const judge = filesJudge();
  let under = 0, most = 0;
  const counting = { ask: async (...args: Parameters<typeof judge.ask>) => { most = Math.max(most, ++under); await new Promise((r) => setTimeout(r, 1)); under--; return judge.ask(...args); } };
  const rows: Record<string, any>[] = [];
  expect(await calibrate(["--files", "--tune"], (r) => rows.push(r), () => counting)).toBe(true);
  expect(most).toBe(8);
  const of = (wording: string) => rows.filter((r) => r.event === "group_files_tune" && r.wording === wording);
  // The five asked of all of them in the words with a file reach nobody here as they are told now. The nine without a word somebody takes up
  // whatever the judge says (groups.ts `decideGroup`).
  expect(of("now").map((r) => [r.take_part, r.unanswered, r.missed, r.crowded, r.lost, r.met])).toEqual([[true, 5, 0, 0, 0, false], [false, 5, 0, 0, 0, false]]);
  expect(of("now")[0]!.classes).toEqual({ room: 3, album: 2 });
  expect(of("kind").map((r) => [r.unanswered, r.missed, r.astray, r.crowded, r.lost, r.met, r.wrong])).toEqual([[0, 0, 0, 0, 0, true, []], [0, 0, 0, 0, 0, true, []]]);
  expect(rows.at(-1)).toEqual({ event: "group_files_chosen", chosen: "kind", faults: { now: 10, kind: 0 } });
  // Counts, and ids of the tuning half alone.
  const said = JSON.stringify(rows);
  for (const { message: m } of filesFile.lines) for (const text of typeof m === "string" ? [m] : [...m.files, ...(m.text ? [m.text] : [])]) expect(said.includes(text)).toBe(false);
  const heldout = new Set(eachFile.casts.filter((c) => c.heldout).map((c) => c.id));
  for (const l of filesFile.lines) if (heldout.has(l.cast)) expect(said.includes(l.id)).toBe(false);
});

it("--files checks itself offline, is no pass with a call lost, and judges its held-out half in one wording beside today's", async () => {
  const offline = vi.fn(() => { throw new Error("unexpected judge"); });
  const emit = vi.fn();
  expect(await calibrate(["--files", "--check"], emit, offline)).toBe(true);
  expect(emit).toHaveBeenCalledWith(expect.objectContaining({ event: "group_files_check", lines: 48, heldout: 24 }));
  for (const args of [["--heldout"], ["--heldout", "--wording", "zh"], ["--heldout", "--at", "0.5", "--wording", "kind"], ["--tune", "--wording", "kind"], ["--each", "--check"]]) {
    await expect(calibrate(["--files", ...args], () => {}, offline)).rejects.toThrow(/Use --check/);
  }
  expect(offline).not.toHaveBeenCalled();
  const judge = filesJudge();
  const run = async (wording: string, asked: { ask: typeof judge.ask } = judge) => {
    const rows: Record<string, any>[] = [];
    return { ok: await calibrate(["--files", "--heldout", "--wording", wording], (r) => rows.push(r), () => asked), rows };
  };
  const right = await run("kind");
  expect([right.ok, right.rows.map((r) => [r.event, r.wording, r.met])]).toEqual([true, [["group_files_heldout", "now", false], ["group_files_heldout", "now", false], ["group_files_heldout", "kind", true], ["group_files_heldout", "kind", true]]]);
  expect((await run("now")).ok).toBe(false);
  let calls = 0;
  const lost = await run("kind", { ask: async (...args) => (++calls === 1 ? Promise.reject(new Error("down")) : judge.ask(...args)) });
  expect([lost.rows.reduce((n, r) => n + r.lost, 0), JSON.stringify(lost.rows).includes("down")]).toEqual([2, false]);
});

it("sweeps tuning twice and evaluates the disjoint held-out half only at the chosen threshold", async () => {
  const judge = scriptedJudge().answer(() => ({ follow: 0.7 }));
  const rows: Record<string, unknown>[] = [];
  const run = (...args: string[]) => calibrate(args, r => rows.push(r), () => judge);
  expect(await run("--tune")).toBe(true);
  expect(judge.calls).toHaveLength(120);
  expect(new Set(judge.calls.map(c => c.state)).size).toBe(60);
  expect(rows.filter(r => r.event === "group_follow_tune")).toHaveLength(42);
  const tuning = new Set(rows.map(r => r.id));
  rows.length = 0;
  expect(await run("--heldout", "--at", "0.7", "--wording", "en")).toBe(true);
  expect(rows).toHaveLength(61);
  expect(rows.slice(0, -1).every(r => !tuning.has(r.id))).toBe(true);
  expect(new Set(judge.calls.map(c => c.state)).size).toBe(120);
  expect(rows.at(-1)).toMatchObject({ event: "group_follow_heldout", wording: "en", at: 0.7, tp: 30, fp: 30, unanswered: 0 });
  judge.answer(() => new Error("test failure"));
  expect(await run("--heldout", "--at", "0.4")).toBe(false);
  expect(rows.at(-1)?.unanswered).toBe(60);
  expect(JSON.stringify(rows).includes("test failure")).toBe(false);
});
