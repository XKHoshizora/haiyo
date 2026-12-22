// From app/service, with tsx. Only --tune and --heldout contact the judge.
//   npx tsx scripts/calibrate-group-follow.ts --check
//   npx tsx scripts/calibrate-group-follow.ts --tune
//   npx tsx scripts/calibrate-group-follow.ts --heldout --at 0.8 --wording zh
// Choose the wording and threshold on tune only. The number above is an example.
//   npx tsx scripts/calibrate-group-follow.ts --room --check | --tune | --heldout --at 0.5 --wording zh
// Another line of a person's, in a group of Agents: who answers it (`roomBench` below; calibration/group-room.FORMAT.md, bounds in
// docs/acceptance/agent-friends/groups.md). All its wordings go in one request, beside the questions the service asks of that line.
// Use JUDGE_URL, JUDGE_KEY and JUDGE_MODEL from the environment. Never log them.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { decisionLines } from "../src/agents/friends/continue.ts";
import { candidates, decideLine, GROUP_OPTIONS, groupQuestions, groupState, ROOM, ROOM_WORDING, ROOM_WORDINGS, roomQuestion, rulesFor, whomItCalls, type RoomWording } from "../src/agents/friends/group-decision.ts";
import { publicCard } from "../src/agents/friends/groups.ts";
import { groupLine, groupRecord } from "../src/agents/proactive/candidates.ts";
import { FOLLOW, FOLLOW_WORDING, followQuestion, followScore } from "../src/agents/proactive/follow.ts";
import { friendsSchema, type FriendsConfig } from "../src/config.ts";
import { createJudge, type Answer, type Judge } from "../src/judge/client.ts";

const yes = ["correction", "refine", "answer", "question", "again", "complaint"];
const classes = [...yes, "thanks", "laugh", "turn", "third", "topic", "earlier"];
const wordings = ["zh", "en"] as const;
type Wording = typeof wordings[number];
const field = z.string().trim().min(1);
const schema = z.strictObject({
  id: z.string().regex(/^gf\d{3}$/), class: z.string(), lang: z.enum(["zh", "ja", "en"]), heldout: z.boolean(),
  agent: field, tail: z.array(z.tuple([field, field])).min(3).max(8), sender: field, message: field,
  quote: z.int().nonnegative().optional(), label: z.enum(["yes", "no"]),
});
type Item = z.infer<typeof schema>;
class BenchError extends Error {}
const fail = (reason: string): never => { throw new BenchError(reason); };

function read() {
  const lines = readFileSync(new URL("../calibration/group-follow.jsonl", import.meta.url), "utf8").trim().split(/\r?\n/);
  const items = lines.map((line, i) => {
    try { return schema.parse(JSON.parse(line)); } catch { return fail(`Invalid sample at line ${i + 1}`); }
  });
  const counts = {
    items: items.length, heldout: items.filter(i => i.heldout).length, yes: items.filter(i => i.label === "yes").length,
    zh: items.filter(i => i.lang === "zh").length, ja: items.filter(i => i.lang === "ja").length, en: items.filter(i => i.lang === "en").length,
  };
  if (counts.items !== 120 || counts.heldout !== 60 || counts.yes !== 60 || counts.zh !== 80 || counts.ja !== 25 || counts.en !== 15) fail("Wrong sample counts");
  const ids = new Set<string>();
  const messages = new Set<string>();
  const halves = new Map<string, boolean>();
  for (const item of items) {
    const { agent, sender, tail, message, quote, heldout } = item;
    const previous = tail.findLastIndex(([who]) => who !== sender);
    if (ids.has(item.id) || messages.has(message) || !classes.includes(item.class) || yes.includes(item.class) !== (item.label === "yes")
      || sender === agent || message.includes("@" + agent) || (quote !== undefined ? tail[quote]?.[0] !== agent
        : tail[previous]?.[0] !== agent || tail[previous - 1]?.[0] !== sender || !tail[previous - 1]?.[1].includes("@" + agent))) {
      fail(`Invalid context, duplicate or label at ${item.id}`);
    }
    ids.add(item.id);
    messages.add(message);
    for (const s of [...tail.flat(), sender, agent, message]) {
      const key = s.normalize("NFKC").toLowerCase().replace(/[\p{P}\s]+/gu, "");
      if (key && halves.get(key) === !heldout) fail(`Overlap between halves at ${item.id}`);
      halves.set(key, heldout);
    }
  }
  for (const kind of classes) for (const half of [false, true]) {
    if (items.filter(i => i.class === kind && i.heldout === half).length !== 5) fail("Unbalanced class");
  }
  return { items, counts };
}

function request(item: Item, wording: Wording) {
  const lines = item.tail.map(([who, text], i) => groupLine(who, who === item.agent, text, false, 300, i === item.quote));
  lines.push(groupLine(item.sender, false, item.message, true, 300));
  return { state: groupRecord(lines), question: followQuestion(item.agent, wording) };
}

type Read = { item: Item; p: number | null };
function table(reads: Read[], at: number) {
  let tp = 0, fp = 0, tn = 0, fn = 0, unanswered = 0;
  for (const { item, p } of reads) {
    if (p === null) unanswered++;
    else if (p >= at) {
      if (item.label === "yes") tp++;
      else fp++;
    } else if (item.label === "yes") fn++;
    else tn++;
  }
  return { at, tp, fp, tn, fn, unanswered, precision: tp + fp ? tp / (tp + fp) : null, recall: tp + fn ? tp / (tp + fn) : null };
}

function fromEnvironment(): Judge {
  const { JUDGE_URL, JUDGE_KEY, JUDGE_MODEL } = process.env;
  if (!JUDGE_URL || !JUDGE_KEY || !JUDGE_MODEL) return fail("JUDGE_URL, JUDGE_KEY and JUDGE_MODEL are needed");
  return createJudge({ model: JUDGE_MODEL, channels: [{ url: JUDGE_URL, apiKeyEnv: "JUDGE_KEY" }], timeoutMs: 10000, dailyLimit: 1000 });
}

// ───────── --room: who answers a person's line in a group of Agents

const roomClasses = {
  question: [12, "one"], request: [8, "one"], poll: [6, "everybody"], each: [5, "everybody"], remark: [8, "nobody"], rhetorical: [5, "nobody"],
  person: [5, "nobody"], named: [5, "names"], thanks: [3, "nobody"], exclamation: [3, "nobody"],
} as const;
const roomSchema = z.strictObject({
  id: z.string().regex(/^g[rs]\d{3}$/), heldout: z.boolean(), lang: z.enum(["zh", "ja", "en"]), class: z.enum(Object.keys(roomClasses) as Array<keyof typeof roomClasses>),
  agents: z.array(z.strictObject({ name: field, owner: field, intro: field, field })).min(2).max(7), people: z.array(field).min(1).max(2),
  tail: z.array(z.tuple([field, field])).max(6), sender: field, message: field, label: z.union([z.enum(["one", "everybody", "nobody"]), z.array(field).min(1)]),
});
type RoomItem = z.infer<typeof roomSchema>;
const roomWordings = Object.keys(ROOM_WORDINGS) as RoomWording[];

/**
 * Both halves; the held-out one is written by somebody else and may not be there yet. A problem names the sample, never its words. The first
 * held-out set was used on 2026-12-23 at 0.5; what was learned after that moved the threshold, so it is read with the tuning half since.
 */
function readRooms() {
  const read = (name: string, heldout: boolean, spent = false): RoomItem[] => {
    const file = new URL(`../calibration/${name}.jsonl`, import.meta.url);
    if (heldout && !spent && !existsSync(file)) return [];
    const items = readFileSync(file, "utf8").trim().split(/\r?\n/).map((line, i) => {
      try { return roomSchema.parse(JSON.parse(line)); } catch { return fail(`Invalid sample at line ${i + 1} of ${name}`); }
    });
    // (The second held-out set leans on the two kinds the first got too few of: lines to another person, and casual ones to the whole room.)
    if (!heldout || spent) for (const [kind, [count]] of Object.entries(roomClasses)) if (items.filter((i) => i.class === kind).length !== count) fail(`${name}: ${count} of ${kind}`);
    for (const [lang, least] of [["zh", 24], ["ja", 12], ["en", 12]] as const) if (items.filter((i) => i.lang === lang).length < least) fail(`${name}: at least ${least} in ${lang}`);
    if (items.some((i) => i.heldout !== heldout)) fail(`${name}: heldout`);
    return spent ? items.map((i) => ({ ...i, heldout: false })) : items;
  };
  const items = [...read("group-room", false), ...read("group-room-heldout", true, true), ...read("group-room-heldout-2", true)];
  const halves = new Map<string, boolean>();
  const ids = new Set<string>();
  for (const item of items) {
    const agents = item.agents.map((a) => a.name);
    const known = new Set([...agents, ...item.people]);
    const label = roomClasses[item.class][1];
    const other = item.people.find((p) => p !== item.sender);
    if (ids.has(item.id) || known.size !== agents.length + item.people.length || item.agents.some((a) => !item.people.includes(a.owner)) || !item.people.includes(item.sender)
      || item.tail.some(([who]) => !known.has(who)) || (label === "names" ? !Array.isArray(item.label) || item.label.some((n) => !agents.includes(n)) : item.label !== label)
      || (item.class === "person" && !(other && (item.heldout || item.message.includes(other)))) || (item.class === "thanks" && !item.tail.length)) fail(`Invalid room, writer or label at ${item.id}`);
    ids.add(item.id);
    for (const s of [...known, ...item.tail.map(([, text]) => text), item.message]) {
      const key = s.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, "");
      if (key && halves.get(key) === !item.heldout) fail(`A name or a sentence of both halves at ${item.id}`);
      halves.set(key, item.heldout);
    }
  }
  return items;
}

/** The requests of the line exactly as groups.ts `decideGroup` makes them, with every wording of the question in the first. */
function roomRequests(item: RoomItem) {
  const roster = item.agents.map((a, i) => {
    const last = item.tail.findLastIndex(([who]) => who === a.name);
    return { id: a.name, name: a.name, handle: `a${i}`, owner: a.owner, persona: publicCard(a.intro, a.field), unavailable: false, proactive: true, last: last < 0 ? i : item.agents.length + last };
  });
  const options = candidates(roster, item.sender, item.message, [], true).slice(0, GROUP_OPTIONS);
  const agents = new Set(roster.map((m) => m.name));
  const lines = [...item.tail, [item.sender, item.message] as const].map(([name, text]) => ({ name, agent: agents.has(name), text }));
  const seen = decisionLines(lines, { transcriptMessages: 15, transcriptChars: 300 })!;
  const requests = groupQuestions(options, true, { groupTalk: "observe", groupRoomAt: null });
  requests[0]!.questions.push(...roomWordings.map((w) => roomQuestion(w, `${ROOM}_${w}`)));
  return { options, called: whomItCalls(roster, item.sender, item.message, []), requests: requests.map(({ x, questions }) => ({ x, questions, state: groupState(roster, item.people, seen, x) })) };
}

type RoomRead = { item: RoomItem; answers: ReadonlyMap<string, Answer>; whole: boolean };
/**
 * What the service would do with every line at one wording and one threshold (`at` null: without the question, as before it). Each line is
 * read twice: in a room whose Agents all take part by themselves, and in one where none does, as a new Agent starts.
 */
function roomTable(reads: readonly RoomRead[], wording: RoomWording, at: number | null, rules: FriendsConfig) {
  // An Agent that breaks in because it has something to add does so without this question as well: counted beside the bounds (`adds_anyway`).
  const n = { unanswered: 0, crowded: 0, astray: 0, intruding: 0, lost: 0, adds_anyway: 0, remarks_answered: 0, several: 0, short: 0 };
  const wrong = new Set<string>();
  for (const { item, answers, whole } of reads) for (const proactive of [true, false]) {
    const { options: all, called } = roomRequests(item);
    const options = all.map((m) => ({ ...m, proactive }));
    const said = answers.get(`${ROOM}_${wording}`);
    const decide = (groupRoomAt: number | null) =>
      decideLine(options, said ? new Map([...answers, [ROOM, said]]) : answers, true, rulesFor({ ...rules, groupRoomAt }, { picked: [], called }, options)).picks.map((m) => m.id);
    const picks = decide(at);
    const anyway = decide(null).length > 0;
    const { label } = item;
    const bad = {
      unanswered: label !== "nobody" && (Array.isArray(label) ? label.some((name) => !picks.includes(name)) : !picks.length),
      crowded: label === "nobody" && picks.length > 1,
      astray: Array.isArray(label) && picks.some((name) => !label.includes(name)),
      intruding: item.class === "person" && picks.length > 0 && !anyway,
      lost: !whole,
    };
    for (const [key, value] of Object.entries(bad)) if (value) { n[key as keyof typeof bad]++; wrong.add(item.id); }
    if (item.class === "person" && anyway) n.adds_anyway++;
    if (label === "nobody" && item.class !== "person" && picks.length) n.remarks_answered++;
    if (label === "one" && picks.length > 1) n.several++;
    if (label === "everybody") n.short += options.length - picks.length;
  }
  return { wording, at, ...n, met: n.unanswered + n.crowded + n.astray + n.intruding + n.lost === 0, wrong: [...wrong] };
}

/** The rule of the doc: among the steps that meet every bound those that answer the fewest remarks, and of them the middle one. */
function choose(rows: ReadonlyArray<ReturnType<typeof roomTable>>) {
  const met = rows.filter((r) => r.met);
  const fewest = Math.min(...met.map((r) => r.remarks_answered));
  const best = met.filter((r) => r.remarks_answered === fewest);
  const middle = best[Math.floor((best.length - 1) / 2)];
  return middle ? { at: middle.at!, remarks_answered: fewest, steps: best.length } : null;
}

/** Answers as the live room gave them on 2026-12-23, by label: everybody half addressed by a question to the room. */
function roomStub(item: RoomItem, key: string, x: string, fault?: "deaf" | "eager" | "adds"): number {
  const { label } = item;
  if (key === "hush") return 0;
  if (key === "closing") return item.class === "thanks" ? 0.9 : 0.02;
  if (key.startsWith(ROOM)) return fault === "deaf" ? 0.1 : fault === "eager" || label === "one" ? 0.9 : 0.1;
  if (key.startsWith("adds_")) return fault === "adds" ? 0.9 : 0.6;
  return label === "everybody" || (Array.isArray(label) && label.includes(x)) ? 0.97 : 0.6;
}
const steps = Array.from({ length: 19 }, (_, i) => (i + 1) / 20);

async function roomBench(o: { check?: boolean | undefined; heldout?: boolean | undefined; at: number; wording: string }, emit: (row: Record<string, unknown>) => void, makeJudge: () => Judge): Promise<boolean> {
  const items = readRooms();
  let rules: FriendsConfig;
  try { rules = friendsSchema.parse(JSON.parse(process.env.FRIENDS || "{}")); } catch { return fail("FRIENDS"); }
  const hash = (w: RoomWording) => createHash("sha256").update(JSON.stringify(roomQuestion(w))).digest("hex").slice(0, 16);
  if (o.check) {
    const read = (item: RoomItem, fault?: "deaf" | "eager" | "adds"): RoomRead =>
      ({ item, whole: true, answers: new Map(roomRequests(item).requests.flatMap(({ x, questions }) => questions.map((q) => [q.key, { type: "noul" as const, p: roomStub(item, q.key, x, fault) }]))) });
    const at = (fault?: "deaf" | "eager" | "adds", step: number | null = 0.5) => roomTable(items.map((i) => read(i, fault)), ROOM_WORDING, step, rules);
    const open = 2 * items.filter((i) => i.label === "one").length;
    if (!at().met || at().remarks_answered) fail("The bench does not read its own labels");
    if (at(undefined, null).unanswered !== open || at("deaf").unanswered !== open || !at("eager").intruding || !at("adds").astray) fail("A bound does not notice its fault");
    if (choose(steps.map((s) => at(undefined, s)))?.at !== 0.5) fail("The choice is not the middle");
    emit({ event: "group_room_check", items: items.length, heldout: items.filter((i) => i.heldout).length, wordings: Object.fromEntries(roomWordings.map((w) => [w, hash(w)])), service: ROOM_WORDING });
    return true;
  }
  const half = items.filter((i) => i.heldout === !!o.heldout);
  if (!half.length) fail("group-room-heldout-2.jsonl is not written yet");
  const judge = makeJudge();
  const reads: RoomRead[] = [];
  for (const item of half) {
    const { requests } = roomRequests(item);
    const replies = await Promise.all(requests.map(({ state, questions }) => judge.ask(JSON.stringify(state), questions, undefined, "json").catch(() => null)));
    const answers = new Map(replies.flatMap((r) => (r ? [...r] : [])));
    reads.push({ item, answers, whole: requests.every((r) => r.questions.every((q) => answers.has(q.key))) });
    const p = (key: string) => { const a = answers.get(key); return a?.type === "noul" ? Number(a.p.toFixed(3)) : null; };
    const all = (prefix: string) => requests.map((_, i) => p(`${prefix}_${i}`));
    emit({ id: item.id, class: item.class, ...Object.fromEntries(roomWordings.map((w) => [w, p(`${ROOM}_${w}`)])), closing: p("closing"), hush: p("hush"), addressed: all("addressed"), adds: all("adds") });
  }
  // Without the question: what it is measured against.
  emit({ event: "group_room_before", ...roomTable(reads, ROOM_WORDING, null, rules) });
  if (o.heldout) {
    const wording = o.wording as RoomWording;
    const row = roomTable(reads, wording, o.at, rules);
    emit({ event: "group_room_heldout", hash: hash(wording), ...row });
    return row.met;
  }
  let found = false;
  for (const wording of roomWordings) {
    const rows = steps.map((s) => roomTable(reads, wording, s, rules));
    for (const row of rows) emit({ event: "group_room_tune", ...row });
    const chosen = choose(rows);
    found ||= chosen !== null;
    emit({ event: "group_room_chosen", wording, hash: hash(wording), chosen });
  }
  return found;
}

export async function calibrate(args: string[], emit: (row: Record<string, unknown>) => void, makeJudge = fromEnvironment) {
  const { values } = parseArgs({ args, options: {
    room: { type: "boolean" }, check: { type: "boolean" }, tune: { type: "boolean" }, heldout: { type: "boolean" },
    at: { type: "string" }, wording: { type: "string" },
  } });
  const { room, check, tune, heldout } = values;
  const at = Number(values.at);
  const chosen = values.wording ?? (room ? ROOM_WORDING : FOLLOW_WORDING);
  if ([check, tune, heldout].filter(Boolean).length !== 1 || (heldout
    ? !values.at?.trim() || !(at >= 0 && at <= 1) || !(room ? Object.hasOwn(ROOM_WORDINGS, chosen) : chosen === "zh" || chosen === "en")
    : values.at !== undefined || values.wording !== undefined)) {
    fail(`Use --check | --tune | --heldout --at <probability> [--wording zh|en], or the same after --room [--wording ${roomWordings.join("|")}]`);
  }
  if (room) return roomBench({ check, heldout, at, wording: chosen }, emit, makeJudge);
  const { items, counts } = read();
  if (check) {
    for (const wording of wordings) {
      const rows = items.map(item => {
        const { question, state } = request(item, wording);
        if (question.key !== FOLLOW || question.type !== "noul" || !state.includes(item.message)) fail("Request mismatch");
        return { item, p: followScore({ type: "noul", p: item.label === "yes" ? 0.8 : 0.79 }) };
      });
      const t = table(rows, 0.8);
      if (t.tp !== 60 || t.tn !== 60) fail("Scoring mismatch");
    }
    emit({ event: "group_follow_check", ...counts, wordings });
    return true;
  }
  const judge = makeJudge();
  let complete = true;
  for (const wording of wordings) {
    if (heldout && wording !== chosen) continue;
    const hash = createHash("sha256").update(JSON.stringify(followQuestion("{name}", wording))).digest("hex").slice(0, 16);
    const reads: Read[] = [];
    for (const item of items.filter(i => i.heldout === !!heldout)) {
      const { state, question } = request(item, wording);
      const answers = await judge.ask(state, [question]).catch(() => null);
      const p = followScore(answers?.get(FOLLOW));
      if (p === null) complete = false;
      reads.push({ item, p });
      emit({ id: item.id, class: item.class, lang: item.lang, wording, p });
    }
    for (const step of heldout ? [at] : Array.from({ length: 21 }, (_, i) => i / 20)) {
      emit({ event: heldout ? "group_follow_heldout" : "group_follow_tune", wording, hash, ...table(reads, step) });
    }
  }
  return complete;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    if (!await calibrate(process.argv.slice(2), row => console.log(JSON.stringify(row)))) process.exitCode = 1;
  } catch (err) {
    // Even a malformed environment URL can appear in an exception. Only print our own diagnostics.
    console.error(err instanceof BenchError ? err.message : "Calibration failed");
    process.exitCode = 1;
  }
}
