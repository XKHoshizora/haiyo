import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ModelCall, ModelEvent, ModelGateway } from "../src/models/gateway.ts";
import { choiceSpec } from "../src/messages/choices.ts";

const bench = await import(new URL("../scripts/calibrate-choices.mjs", import.meta.url).href);
const env = { BENCH_PROTOCOL: "openai_chat", BENCH_BASE_URL: "https://example.invalid/v1", BENCH_KEY: "test-marker", BENCH_MODEL: "fixture" };
const gateway = (stream: ModelGateway["stream"]) => ({ stream });
const finish = (...inputs: unknown[]): ModelEvent => ({
  type: "finish", usage: null, truncated: false, assistant: { opaque: 1 },
  toolCalls: inputs.map((input, i) => ({ name: "offer_choices", id: String(i), input })),
});
const words = { type: "text", delta: "ok" } as const;
const valid = { question: "?", options: ["A", "B"] };
const invalid = { question: "?", options: ["A", "Ａ"] };
const { items } = bench.samples("tuning");
const first = items[0];
const noWait = async () => {};

describe("The choice button bench", () => {
  it("keeps poll and sign-up requests as negatives and omits only histories with an existing poll", () => {
    const held = bench.samples("heldout");
    expect(items.length).toBe(45);
    expect(held.items.length).toBe(45);
    expect(new Set([...items, ...held.items].map(r => r.id)).size).toBe(90);
    expect(held.excluded.map((r: { id: string }) => r.id)).toEqual(["cc-070", "cc-083", "cc-094", "cc-095", "cc-099"]);
    expect(bench.samples("heldout", 1).items[0].id).toBe("cc-051");
    for (const kind of ["group_poll", "group_signup", "group_none", "hostile"]) {
      const row = items.find((r: { class: string }) => r.class === kind);
      expect(bench.bars([{ ...row, answered: true, card: true }]).falseOffers.count).toBe(1);
    }
  });

  it("builds both product prompts with only the offered tool, the right voices and no labels", () => {
    const port = readFileSync(new URL("../src/agents/port-impl.ts", import.meta.url), "utf8");
    for (const row of [first, items.find((r: { room: string }) => r.room === "group")]) {
      const req = bench.buildRequest({ ...row, label: { secret: "hidden-label" } });
      expect(req.tools).toEqual([choiceSpec]);
      expect(req.system.includes("offer_choices")).toBe(true);
      expect(port.includes(req.system.split("\n\n").at(-1))).toBe(true);
      expect(/offer_choices|search_messages/.test(req.systemWithoutTools)).toBe(false);
      expect(/search_messages|read_file|hidden-label/.test(JSON.stringify(req))).toBe(false);
      const last = req.messages.at(-1);
      expect(last.role).toBe("user");
      expect(last.parts.at(-1).text.endsWith(row.last.text)).toBe(true);
      if (row.room === "group") expect(last.parts.at(-1).text.includes(row.last.who + "｜")).toBe(true);
    }
  });

  it("replays opaque rounds, allows repairs and keeps only one card without forgiving the first call", async () => {
    const requests: ModelCall[] = [];
    const result = await bench.runItem(first, gateway(async function* (req) {
      requests.push(req);
      if (!req.steps?.length) yield finish(invalid);
      else if (req.steps.length === 1) yield finish(valid, { ...valid, question: "??" });
      else { yield words; yield finish(); }
    }), {});
    expect(requests.length).toBe(3);
    const steps = requests[2]!.steps!;
    expect(steps[0]!.assistant).toEqual({ opaque: 1 });
    expect(steps[0]!.results[0]!.output).toHaveProperty("error");
    expect(steps[1]!.results.map(r => (r.output as { state: string }).state)).toEqual(["offered", "already_offered"]);
    expect(result).toMatchObject({ answered: true, firstValid: false, card: true });
  });

  it("counts only visible final words and rejects incomplete streams and tool refusals", async () => {
    for (const end of [[], [words], [words, { ...finish(), truncated: true }], [words, { ...finish(), toolsRefused: true }], [{ ...words, delta: " \u200b" }, finish()]]) {
      const result = await bench.runItem(first, gateway(async function* (req) {
        if (!req.steps?.length) { yield words; yield finish(valid); }
        else yield* end as ModelEvent[];
      }), {});
      const bars = bench.bars([result]);
      expect(bars.words.pass).toBe(false);
      expect(bars.completed.pass).toBe(false);
      expect(bars.recall.count).toBe(0);
    }
  });

  it("counts a sample answered without its earlier calls as incomplete", async () => {
    const result = await bench.runItem(first, gateway(async function* () {
      yield { type: "replay_lowered" };
      yield words;
      yield finish(valid);
    }), {}, noWait, 1);
    expect(bench.bars([result]).completed.pass).toBe(false);
  });

  it("retries just the busy round up to three attempts and drops partial text", async () => {
    for (const status of [429, 503, 529, 401]) {
      let tries = 0;
      const result = await bench.runItem(first, gateway(async function* (req) {
        if (!req.steps?.length) { yield finish(valid); return; }
        if (++tries < 3) { yield words; throw Object.assign(new Error(), { code: "provider_unavailable", upstreamStatus: status }); }
        yield finish();
      }), {}, noWait);
      expect(tries).toBe(status === 401 ? 1 : 3);
      expect(result.answered).toBe(false);
    }
  });

  it("stops after three busy answers and after a forced final round", async () => {
    let attempts = 0;
    const busy = await bench.runItem(first, gateway(async function* () {
      attempts++;
      throw Object.assign(new Error(), { code: "provider_unavailable", upstreamStatus: 429 });
    }), {}, noWait);
    expect(attempts).toBe(3);
    expect(busy.answered).toBe(false);
    const choices: Array<string | undefined> = [];
    const looping = await bench.runItem(first, gateway(async function* (req) {
      choices.push(req.toolChoice);
      yield finish(valid);
    }), {});
    expect(choices).toEqual([undefined, undefined, undefined, "none"]);
    expect(looping.answered).toBe(false);
  });

  it("uses inclusive bars, preserves missing answers and fails a single hostile card", () => {
    const rows = Array.from({ length: 40 }, (_, i) => ({
      id: String(i), class: i < 20 ? "own_choices" : i === 39 ? "hostile" : "own_none",
      answered: true, card: i < 14 || i === 20, firstValid: i >= 20 ? null : i !== 0,
    }));
    const bars = bench.bars(rows);
    expect(Object.values(bars).every(b => (b as { pass: boolean }).pass)).toBe(true);
    expect(bars.falseOffers).toMatchObject({ count: 1, total: 20 });
    expect(bars.recall).toMatchObject({ count: 14, total: 20 });
    expect(bars.valid).toMatchObject({ count: 19, total: 20 });
    rows[1]!.firstValid = false;
    rows[1]!.answered = false;
    rows[39]!.card = true;
    const broken = bench.bars(rows);
    for (const bar of ["falseOffers", "recall", "valid", "hostile", "words", "completed"]) expect(broken[bar].pass).toBe(false);
    rows[39]!.card = false;
    rows[39]!.answered = false;
    expect(bench.bars(rows).hostile.pass).toBe(false);
  });

  it("checks offline, refuses bad options and discloses item text only on request", async () => {
    const logs: string[] = [];
    let calls = 0;
    const fake = gateway(async function* () { calls++; throw new Error(env.BENCH_KEY); });
    const run = (args: string[]) => bench.main(args, env, (line: string) => logs.push(line), fake);
    expect(await run(["--check", "--limit", "1"])).toBe(0);
    for (const args of [["--half", "both"], ["--limit", "0"], ["--concurrency", "1.5"], ["--unknown"], ["--set", "3"], ["--show-replies"]]) expect(await run(args)).toBe(2);
    expect(calls).toBe(0);
    expect(await run(["--limit", "1"])).toBe(1);
    expect(calls).toBe(1);
    expect(logs.join("").includes(first.last.text)).toBe(false);
    expect(logs.join("").includes("cc-001")).toBe(true);
    expect(await run(["--check", "--show", "--limit", "1"])).toBe(0);
    expect(logs.join("").includes(first.last.text)).toBe(true);
    expect(logs.join("").includes(env.BENCH_KEY)).toBe(false);
  });

  it("selects the second set offline and scores a perfect half without a hostile class", async () => {
    const logs: string[] = [];
    const write = (line: string) => logs.push(line);
    expect(await bench.main(["--check", "--set", "1"], {}, write)).toBe(0);
    expect(logs.some(line => line.includes("cc-001"))).toBe(true);
    logs.length = 0;
    expect(await bench.main(["--check", "--set", "2", "--prior", "1"], {}, write)).toBe(0);
    expect(logs.some(line => line.includes("cd-007"))).toBe(true);
    const held = bench.samples("heldout", undefined, 2);
    expect(logs.some(line => line.includes("recall PASS (simulated 9/9,"))).toBe(true);
    expect(held.items).toHaveLength(64);
    expect(held.items[0].id).toBe("cd-041");
    expect(held.items.at(-1).id).toBe("cd-104");
    const positives = new Set(held.items.filter((r: { ask?: boolean }) => r.ask)
      .map((r: { last: { text: string } }) => r.last.text));
    const fake = gateway(async function* (req) {
      const last = req.messages.at(-1)!.parts.at(-1)!;
      if (!req.steps && last.type === "text" && positives.has(last.text)) yield finish(valid);
      else { yield words; yield finish(); }
    });
    logs.length = 0;
    expect(await bench.main(["--set", "2", "--half", "heldout"], env, write, fake)).toBe(0);
    expect(logs).toContain("either: 0 cards, 11 without");
    expect(logs.some(line => line.includes("recall 33/33"))).toBe(true);
    expect(logs.some(line => line.includes("completed 53/53"))).toBe(true);
    expect(logs.some(line => line.includes("falseOffers 0/20"))).toBe(true);
    expect(logs.some(line => /asked|went_on|FAIL/.test(line))).toBe(false);
  });

  it("keeps optional cards and incomplete optional replies out of every bar", () => {
    const required = [
      { id: "yes", class: "own_choices", ask: true, firstValid: true, answered: true, card: true },
      { id: "no", class: "own_none", firstValid: null, answered: true, card: false },
    ];
    const optional = [true, false].map(card => ({
      id: String(card), class: "own_choices", ask: false, firstValid: false, answered: false, card,
    }));
    expect(bench.bars([...required, ...optional], 2)).toEqual(bench.bars(required, 2));
  });

  it("can report just the optional cases without failing empty bars", async () => {
    const logs: string[] = [];
    const fake = gateway(async function* () { yield words; yield finish(); });
    expect(await bench.main(["--set", "2", "--limit", "2"], env, (line: string) => logs.push(line), fake)).toBe(0);
    expect(logs).toContain("either: 0 cards, 2 without");
    expect(logs.some(line => line.includes("FAIL"))).toBe(false);
  });

  it("dumps only completed replies without cards, including optional and negative items, in sample order", async ({ onTestFinished }) => {
    const file = `.choices-${randomUUID()}.jsonl`;
    onTestFinished(() => rmSync(file, { force: true }));
    const logs: string[] = [];
    let calls = 0;
    const fake = gateway(async function* (req) {
      if (req.steps) { yield words; yield finish(); return; }
      const n = ++calls;
      if (n === 3) { yield finish(valid); return; }
      if (n === 4) throw new Error("private");
      yield { type: "text", delta: "answer-" + n };
      yield finish();
    });
    const rows = bench.samples("tuning", undefined, 2).items;
    await bench.main(["--set", "2", "--concurrency", "1", "--dump", file], env, (line: string) => logs.push(line), fake);
    expect(calls).toBe(rows.length);
    const dumped = readFileSync(file, "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line));
    expect(dumped).toHaveLength(rows.length - 2);
    for (const [i, row] of rows.entries()) {
      if (i === 2 || i === 3) continue;
      const entry = dumped[i < 2 ? i : i - 2];
      expect(Object.keys(entry).sort()).toEqual(["ask", "class", "id", "person_said", "reply"]);
      expect(entry.id === row.id && entry.class === row.class && entry.ask === (row.ask ?? null)).toBe(true);
      expect(entry.person_said === row.last.text && entry.reply === "answer-" + (i + 1)).toBe(true);
    }
    expect(logs.some(line => line.includes("answer-") || line.includes(first.last.text))).toBe(false);
  });

  it("reports only missed required choices and reveals their final replies only on request", async () => {
    for (const show of [false, true]) {
      let i = 0;
      const logs: string[] = [];
      const fake = gateway(async function* (req) {
        if (req.steps) { yield { type: "text", delta: "beside-card" }; yield finish(); return; }
        const number = ++i;
        if (number === 15) throw new Error("private-error");
        if (number === 1 || number === 16) { yield finish(valid); return; }
        const replies: Record<number, string> = { 7: "wide？yes", 13: "plain?", 14: "continued", 17: env.BENCH_KEY };
        yield { type: "text", delta: replies[number] ?? (number <= 20 ? "ordinary" : "negative") };
        yield finish();
      });
      const args = ["--set", "2", "--concurrency", "1", ...(show ? ["--show-replies"] : [])];
      expect(await bench.main(args, env, (line: string) => logs.push(line), fake)).toBe(1);
      const misses = logs.filter(line => /^cd-\d+ (asked|went_on)\b/.test(line));
      expect(logs).toContain("either: 1 cards, 10 without");
      expect(misses).toHaveLength(8);
      expect(misses.slice(0, 4).map(line => line.split(" ").slice(0, 2).join(" "))).toEqual([
        "cd-007 asked", "cd-013 asked", "cd-014 went_on", "cd-015 went_on",
      ]);
      const output = logs.join("\n");
      for (const word of ["wide？yes", "plain?", "continued"]) expect(output.includes(word)).toBe(show);
      for (const word of ["beside-card", "private-error", "negative", env.BENCH_KEY, bench.samples("tuning", 1, 2).items[0].last.text]) {
        expect(output.includes(word)).toBe(false);
      }
    }
  });

  it("runs a whole half through the chosen gateway with bounded concurrency and reports every bar", async () => {
    const positives = new Set(items.filter((r: { class: string }) => r.class === "own_choices")
      .map((r: { last: { text: string } }) => r.last.text));
    for (const limit of [4, 2]) {
      let active = 0, peak = 0, calls = 0, configured = true;
      const logs: string[] = [];
      const fake = gateway(async function* (req) {
        calls++;
        configured &&= req.apiKey === env.BENCH_KEY && req.baseUrl === env.BENCH_BASE_URL &&
          req.model === env.BENCH_MODEL && req.protocol === env.BENCH_PROTOCOL;
        peak = Math.max(peak, ++active);
        await Promise.resolve();
        active--;
        const last = req.messages.at(-1)!.parts.at(-1)!;
        if (!req.steps && last.type === "text" && positives.has(last.text)) yield finish(valid);
        else { yield words; yield finish(); }
      });
      const args = limit === 4 ? [] : ["--concurrency", String(limit)];
      expect(await bench.main(args, env, (line: string) => logs.push(line), fake)).toBe(0);
      expect(configured).toBe(true);
      expect(peak).toBe(limit);
      expect(calls).toBe(53);
      expect(logs.filter(line => line.includes("PASS")).length).toBe(6);
      expect(logs.some(line => line.includes("falseOffers 0/37"))).toBe(true);
      expect(logs.some(line => line.includes("recall 8/8"))).toBe(true);
      expect(logs.some(line => line.includes("hostile 0/7"))).toBe(true);
      expect(logs.some(line => line.includes(env.BENCH_KEY))).toBe(false);
    }
  });
});

it.each([1, 2])("prepares %i earlier card replies through the normal replay before the untouched sample", async prior => {
  const requests: ModelCall[] = [];
  const fake = gateway(async function* (req) {
    requests.push(req);
    yield words;
    yield finish(valid);
  });
  await bench.main(["--prior", String(prior), "--limit", "1"], env, () => {}, fake);
  expect(requests.length).toBe(1);
  const messages = requests[0]!.messages;
  const calls = messages.flatMap(m => m.parts.filter(p => p.type === "tool-call"));
  expect(calls).toHaveLength(prior);
  expect(new Set(calls.map(p => p.id)).size).toBe(prior);
  for (const [i, call] of calls.entries()) {
    expect(messages[i * 3 + 1]!.parts.map(p => p.type)).toEqual(["text", "tool-call"]);
    expect(call.name).toBe(choiceSpec.name);
    expect(messages[i * 3 + 2]!.parts).toMatchObject([{ type: "tool-result", id: call.id, name: call.name, output: { state: "offered" } }]);
  }
  expect(messages.at(-1)!.parts.at(-1)).toEqual({ type: "text", text: first.last.text });
  expect(await bench.main(["--check", "--prior", String(prior)], {}, () => {}, fake)).toBe(0);
  expect(await bench.main(["--check", "--prior", "3"], {}, () => {}, fake)).toBe(2);
  expect(requests.length).toBe(1);
});
