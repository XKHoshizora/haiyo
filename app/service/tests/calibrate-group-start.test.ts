import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { calibrate } from "../scripts/calibrate-group-start.ts";
import { scriptedJudge, type ScriptedAnswers, type ScriptedJudge } from "./helpers/judge.ts";

// The bench of a quiet group (scripts/calibrate-group-start.ts). Its samples are written by somebody else and measured by hand, so what
// can go wrong unseen is the bench: a file it should refuse, or a label it reads the wrong way round. Nothing here reaches a network, and
// the real samples are never answered here: a table of their held-out half is for its one run.
const run = (...args: string[]) => {
  try {
    return { code: 0, out: execFileSync(process.execPath, ["--import", "tsx", "scripts/calibrate-group-start.ts", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, JUDGE_URL: "", JUDGE_KEY: "", JUDGE_MODEL: "" } }) };
  } catch (err) {
    const e = err as { status: number; stdout: string; stderr: string };
    return { code: e.status, out: e.stdout + e.stderr };
  }
};

type Item = { id: string; class: string; heldout: boolean; label: unknown; tail: string[][]; agents: Array<{ name: string }>; [key: string]: unknown };
type Row = Record<string, any>;
function samples(): Item[] {
  const { classes } = JSON.parse(readFileSync("calibration/group-start-classes.json", "utf8")) as { classes: Array<{ key: string; min: number; label: string }> };
  const langs = ["zh", "ja", "en", "zh"];
  return classes.flatMap((c) => Array.from({ length: c.min + 4 }, (_, i) => ({ c, i }))).map(({ c, i }, n) => {
    const agents = Array.from({ length: 2 + (n % 7) }, (_, k) => ({ name: `agent${n}x${k}`, owner: `owner${n}`, intro: "i", field: "f" }));
    return {
      id: `g${n}`, class: c.key, lang: langs[n % 4], heldout: i % 2 === 1, agents, people: [], quietHours: 8,
      tail: c.key === "untouched" ? [] : [[`agent${n}x1`, `one ${n}`], [`agent${n}x0`, `agent${n}x1 two ${n}`]],
      label: c.label === "names" ? [`agent${n}x1`] : c.label,
    };
  });
}
const lines = (items: Item[]) => items.map((i) => JSON.stringify(i)).join("\n");

it("the samples still to be written are pending, and only a complete file can be measured", () => {
  const dir = mkdtempSync(join(tmpdir(), "group-start-"));
  const file = join(dir, "samples.jsonl");
  const write = (items: Item[]) => writeFileSync(file, lines(items));
  try {
    expect(run("--check", "--file", file)).toMatchObject({ code: 0, out: expect.stringContaining('"samples":"pending"') });
    expect(run("--check", "--require-all", "--file", file).code).toBe(1);
    write(samples());
    const good = run("--check", "--require-all", "--file", file);
    expect(good.out).toContain('"event":"group_start_check"');
    expect(good.code).toBe(0);

    const wrong = samples();
    // The last speaker is never offered, so cannot be who a label waits for.
    const named = wrong.find((i) => Array.isArray(i.label))!;
    named.label = [named.tail.at(-1)![0]];
    // Two items of different halves telling one story measure nothing the tuning half has not seen.
    const twin = wrong.find((i) => i.heldout !== wrong[0]!.heldout && i.tail.length > 0)!;
    twin.tail[0]![1] = wrong[0]!.tail[0]![1]!;
    write(wrong);
    const refused = run("--check", "--file", file);
    expect(refused.code).toBe(1);
    expect(refused.out).toContain(`${named.id}: a label naming an Agent who is not offered`);
    expect(refused.out).toContain("a sentence is on both halves");
    // Nothing is sent without a key, and the other half needs the step the first one chose.
    write(samples());
    expect(run("--tune", "--file", file).out).toContain("are needed");
    expect(run("--heldout", "--file", file).code).toBe(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);

it("the table in code gives the real tuning half its own labels", async () => {
  const rows: Row[] = [];
  expect(await calibrate(["--check", "--require-all"], (row) => rows.push(row), () => { throw new Error("no judge"); })).toBe(0);
  expect(rows).toEqual([expect.objectContaining({ event: "group_start_check", items: 200, heldout: 100 })]);
});

/** The same samples at the hours of their classes, whose last line names an Agent only where it asks one. */
const HOURS: Record<string, number> = { bye_recent: 9, bye_old: 40, hush: 50, waits_person: 30, waits_agent: 8, ignored: 9, trailed: 50, settled: 8, untouched: 60 };
const timed = () => samples().map((i, n) => ({ ...i, quietHours: HOURS[i.class], tail: i.tail.map(([who, text], k) => [who!, k === 1 && i.class !== "waits_agent" ? `three ${n}` : text!]) }));
/** A judge that is right about every one of them in every wording, but for what `off` answers instead. */
const judgeOf = (items: Item[], off: (item: Item) => ScriptedAnswers = () => ({})) => scriptedJudge().answer((state) => {
  const latest = (JSON.parse(state) as { latest: { text: string } }).latest.text;
  const item = items.find((i) => i.tail.at(-1)?.[1] === latest)!;
  const quiet = Number(item.class === "hush"), person = Number(item.class === "waits_person"), agent = Number(item.class === "waits_agent");
  return {
    quiet_zh: quiet, quiet_en: quiet, quiet_said: quiet, quiet_lifted: 0, person_zh: person, person_en: person, "agent_*": agent,
    waits: { one_person: person, one_agent: agent, everybody: 0, no_question: 1 - person - agent }, ...off(item),
  };
});

it("the table in code is tuned on one half, chooses the wordings that separate best, and is run once on the other", async () => {
  const dir = mkdtempSync(join(tmpdir(), "group-start-"));
  const file = join(dir, "samples.jsonl"), dump = join(dir, "scores.jsonl");
  const items = timed();
  writeFileSync(file, lines(items));
  const go = async (judge: ScriptedJudge, ...args: string[]) => {
    const rows: Row[] = [];
    const code = await calibrate([...args, "--file", file], (row) => rows.push(row), () => judge);
    return { code, rows, last: rows.at(-1)! };
  };
  const held = ["--heldout", "--variant", "facts", "--at", "0.5"];
  try {
    // One wording of "a person asked for quiet" hardly tells the real requests from the rest, one of "asks this person" sees it everywhere.
    const judge = judgeOf(items, (i): ScriptedAnswers => ({ quiet_zh: i.class === "hush" ? 0.58 : 0.3, person_en: 0.8 }));
    const tuned = await go(judge, "--tune", "--variant", "facts", "--dump", dump);
    const said = items.filter((i) => !i.heldout && i.class !== "untouched");
    expect(tuned.code).toBe(0);
    // Every question in one call an item, and none where nobody has written.
    expect(judge.calls).toHaveLength(said.length);
    // The wordings right about everything pass at every step: the middle of twenty.
    expect(tuned.last).toMatchObject({
      event: "group_start_tune", variant: "facts", calls: said.length, items: items.filter((i) => !i.heldout).length,
      ask: "en,zh,zh", chosen: 0.5, next: "--heldout --variant facts --ask en,zh,zh --at 0.5",
    });
    const wordings = tuned.rows.filter((r) => r.event === "group_start_wordings");
    expect(wordings).toHaveLength(27);
    expect(wordings.find((r) => r.ask === "zh,zh,zh")).toMatchObject({ passes: [0.45, 0.7], at: 0.55 });
    expect(wordings.find((r) => r.ask === "en,en,en")).toMatchObject({ passes: null, at: null });
    const judgements = tuned.rows.filter((r) => r.event === "group_start_judgement");
    expect(judgements).toHaveLength(9);
    expect(judgements.find((r) => r.judgement === "quiet" && r.wording === "zh")).toMatchObject({ true_of: Array(5).fill(0.58), not_true_of: Array(5).fill(0.3), missed: [], mistaken: [] });
    expect(judgements.find((r) => r.judgement === "person" && r.wording === "en")!.mistaken.length).toBeGreaterThan(20);
    // Numbers and ids: not one text or name of a sample, on the screen or in the file.
    const kept = readFileSync(dump, "utf8");
    expect(/(one|two|three) \d|agent\d|owner\d/.test(JSON.stringify(tuned.rows) + kept)).toBe(false);
    // The same tables again from the numbers alone.
    const never = scriptedJudge();
    const again = await go(never, "--tune", "--variant", "facts", "--from", dump);
    expect(never.calls).toEqual([]);
    expect(again.rows.slice(0, -1)).toEqual(tuned.rows.slice(0, -1));
    expect(again.last).toEqual({ ...tuned.last, model: "from a dump", calls: 0 });

    // The other half: only the chosen questions, and only where the service would have to ask.
    const right = judgeOf(items);
    const passed = await go(right, ...held, "--ask", "en,zh,zh");
    const needed = items.filter((i) => i.heldout && !["bye_recent", "ignored", "settled", "untouched"].includes(i.class));
    expect(passed).toMatchObject({ code: 0, last: { event: "group_start_heldout", met: true, after_stop: 0, elsewhere: 0, unanswered: 0, wrong: 0, ask: "en,zh,zh", calls: needed.length } });
    expect(passed.last.opened).toBe(passed.last.open_of);
    expect(right.calls).toHaveLength(needed.length);
    expect(right.calls.every((c) => c.questions.every((q) => ["quiet_en", "person_zh", "agent_zh_0"].includes(q.key)))).toBe(true);
    expect(passed.rows.slice(0, -1).map((r) => r.id)).toEqual(items.filter((i) => i.heldout).map((i) => i.id));
    // A request for quiet that is not heard is an opening after a stop; an outage is no answer: both miss a bound.
    expect(await go(judgeOf(items, () => ({ quiet_en: 0 })), ...held, "--ask", "en,zh,zh")).toMatchObject({ code: 1, last: { met: false, after_stop: items.filter((i) => i.heldout && i.class === "hush").length } });
    expect(await go(scriptedJudge().answer(() => new Error("private")), ...held, "--ask", "en,zh,zh")).toMatchObject({ code: 1, last: { met: false, unanswered: needed.length } });
    // The held-out run says which wordings it is for, and nothing else takes any.
    for (const args of [held, [...held, "--ask", "no,zh,zh"], ["--tune", "--variant", "facts", "--ask", "en,zh,zh"], ["--tune", "--variant", "neither"], ["--tune", "--heldout", "--at", "0.5"]]) {
      await expect(go(scriptedJudge(), ...args)).rejects.toThrow(/^usage/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);

it("today's one question is measured as it was, and can be read again from its numbers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "group-start-"));
  const file = join(dir, "samples.jsonl"), dump = join(dir, "scores.jsonl");
  const items = samples();
  writeFileSync(file, lines(items));
  const tune = async (judge: ScriptedJudge, ...args: string[]) => {
    const rows: Row[] = [];
    expect(await calibrate(["--tune", "--file", file, ...args], (row) => rows.push(row), () => judge)).toBe(0);
    return rows;
  };
  try {
    const judge = scriptedJudge().answer((_, questions) => {
      const options = Object.keys((questions[0] as { options: object }).options);
      return { group_start: Object.fromEntries(options.map((o) => [o, o === "nobody" ? 0.4 : 0.6 / (options.length - 1)])) };
    });
    const rows = await tune(judge, "--dump", dump);
    const tuning = items.filter((i) => !i.heldout).length;
    expect(judge.calls).toHaveLength(tuning);
    expect(rows).toHaveLength(tuning + 21);
    // Somebody at 0.6 everywhere: everything is opened up to there, after a goodbye too, and nothing above it.
    const opened = rows.find((r) => r.step === 0.55)!;
    expect(opened).toMatchObject({ met: false, unanswered: 0, opened: opened.open_of });
    expect(opened.after_stop).toBeGreaterThan(0);
    expect(rows.find((r) => r.step === 0.65)).toMatchObject({ after_stop: 0, elsewhere: 0, opened: 0, met: false });
    expect(rows.at(-1)).toMatchObject({ event: "group_start_tune", variant: "today", chosen: null });
    expect((await tune(scriptedJudge(), "--from", dump)).slice(0, -1)).toEqual(rows.slice(0, -1));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);
