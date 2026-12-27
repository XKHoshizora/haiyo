// From app/service, with tsx. Only --tune and --heldout contact the judge.
//   npx tsx scripts/calibrate-group-follow.ts --check
//   npx tsx scripts/calibrate-group-follow.ts --tune
//   npx tsx scripts/calibrate-group-follow.ts --heldout --at 0.8 --wording zh
// Choose the wording and threshold on tune only. The number above is an example.
//   npx tsx scripts/calibrate-group-follow.ts --room --check | --tune | --heldout --at 0.5 --wording zh
// Another line of a person's, in a group of Agents: who answers it (`roomBench` below; calibration/group-room.FORMAT.md, bounds in
// docs/acceptance/agent-friends/groups.md). All its wordings go in one request, beside the questions the service asks of that line.
//   npx tsx scripts/calibrate-group-follow.ts --each --check | --tune | --heldout --at 0.5 --wording zh
// The same for whether such a line asks each of them for an answer of their own (`eachBench`; calibration/group-each.json, same doc);
// --each --blind: who gets a place by it, on lines by an author who had not seen the question (`eachBlind`).
//   npx tsx scripts/calibrate-group-follow.ts --discuss --check | --tune | --heldout --at 0.5 --wording discuss_zh [--new 0.5]
// Whether a person's line asks them to talk something over (`discussBench`; calibration/group-discuss.json, same doc): every candidate in one
// request, eight requests at once, with the old lines of --each and --room beside them. Counts, and the ids of the misses only.
//   npx tsx scripts/calibrate-group-follow.ts --files --check | --tune | --heldout --wording kind
// Who answers a picture, a recording or another file a person sends, by how the decision is told of it (`filesBench`;
// calibration/group-files.json, same doc). The service's questions and numbers stay as they are: there is no threshold to choose.
// Use JUDGE_URL, JUDGE_KEY and JUDGE_MODEL from the environment. Never log them.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { decisionLines } from "../src/agents/friends/continue.ts";
import { bestSuited, candidates, decideLine, DISCUSS, DISCUSS_WORDINGS, DISCUSSION, discussQuestion, EACH, EACH_WORDING, EACH_WORDINGS, eachQuestion, GROUP_OPTIONS, groupQuestions, groupState, ROOM, ROOM_WORDING, ROOM_WORDINGS, roomQuestion, rulesFor, waitingQuestion, whomItCalls, type DiscussWording, type EachWording, type RoomWording } from "../src/agents/friends/group-decision.ts";
import { publicCard } from "../src/agents/friends/groups.ts";
import { groupLine, groupRecord } from "../src/agents/proactive/candidates.ts";
import { FOLLOW, FOLLOW_WORDING, followQuestion, followScore } from "../src/agents/proactive/follow.ts";
import { friendsSchema, type FriendsConfig } from "../src/config.ts";
import { createJudge, type Answer, type Judge, type Question } from "../src/judge/client.ts";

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
  task: [0, "one"], plan: [0, "nobody"],
} as const;
/** Things to do, put to the room, have files of their own, each with this many of a class. */
const taskCounts: Partial<Record<keyof typeof roomClasses, number>> = { task: 16, plan: 10, person: 5, named: 5, remark: 4 };
const roomSchema = z.strictObject({
  id: z.string().regex(/^g[rst]\d{3}$/), heldout: z.boolean(), lang: z.enum(["zh", "ja", "en"]), class: z.enum(Object.keys(roomClasses) as Array<keyof typeof roomClasses>),
  agents: z.array(z.strictObject({ name: field, owner: field, intro: field, field })).min(2).max(7), people: z.array(field).min(1).max(2),
  tail: z.array(z.tuple([field, field])).max(6), sender: field, message: field, label: z.union([z.enum(["one", "everybody", "nobody"]), z.array(field).min(1)]),
});
type RoomItem = z.infer<typeof roomSchema>;
const roomWordings = Object.keys(ROOM_WORDINGS) as RoomWording[];

/** Whether a name or a sentence has been in the other half already. Give it every sample's. */
function inBothHalves() {
  const halves = new Map<string, boolean>();
  return (said: readonly string[], heldout: boolean): boolean => said.map((s) => s.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, "")).filter((key) => {
    const twice = key !== "" && halves.get(key) === !heldout;
    halves.set(key, heldout);
    return twice;
  }).length > 0;
}

/**
 * Both halves; the held-out one is written by somebody else and may not be there yet. A problem names the sample, never its words. The first
 * two held-out sets were used on 2026-12-23; what was learned after that moved the threshold and the wording, so they are read with the tuning
 * half since.
 */
function readRooms() {
  const read = (name: string, heldout: boolean, spent = false, tasks = false): RoomItem[] => {
    const file = new URL(`../calibration/${name}.jsonl`, import.meta.url);
    if (heldout && !spent && !existsSync(file)) return [];
    const items = readFileSync(file, "utf8").trim().split(/\r?\n/).map((line, i) => {
      try { return roomSchema.parse(JSON.parse(line)); } catch { return fail(`Invalid sample at line ${i + 1} of ${name}`); }
    });
    // (The second held-out set leans on the two kinds the first got too few of: lines to another person, and casual ones to the whole room.)
    const counts = Object.entries(roomClasses).map(([kind, [count]]) => [kind, tasks ? taskCounts[kind as keyof typeof roomClasses] ?? 0 : count] as const);
    if (name !== "group-room-heldout-2") for (const [kind, count] of counts) if (items.filter((i) => i.class === kind).length !== count) fail(`${name}: ${count} of ${kind}`);
    for (const [lang, least] of tasks ? ([["zh", 16], ["ja", 8], ["en", 8]] as const) : ([["zh", 24], ["ja", 12], ["en", 12]] as const)) if (items.filter((i) => i.lang === lang).length < least) fail(`${name}: at least ${least} in ${lang}`);
    if (items.some((i) => i.heldout !== heldout)) fail(`${name}: heldout`);
    return spent ? items.map((i) => ({ ...i, heldout: false })) : items;
  };
  const items = [...read("group-room", false), ...read("group-room-heldout", true, true), ...read("group-room-heldout-2", true, true), ...read("group-room-tasks", false, false, true), ...read("group-room-tasks-heldout", true, false, true)];
  const twice = inBothHalves();
  const ids = new Set<string>();
  for (const item of items) {
    const agents = item.agents.map((a) => a.name);
    const known = new Set([...agents, ...item.people]);
    const label = roomClasses[item.class][1];
    const other = item.people.find((p) => p !== item.sender);
    if (ids.has(item.id) || known.size !== agents.length + item.people.length || item.agents.some((a) => !item.people.includes(a.owner)) || !item.people.includes(item.sender)
      || item.tail.some(([who]) => !known.has(who)) || (label === "names" ? !Array.isArray(item.label) || item.label.some((n) => !agents.includes(n)) : item.label !== label)
      || (item.class === "person" && !(other && (item.heldout || item.id.startsWith("gs") || item.message.includes(other)))) || (item.class === "thanks" && !item.tail.length)) fail(`Invalid room, writer or label at ${item.id}`);
    ids.add(item.id);
    if (twice([...known, ...item.tail.map(([, text]) => text), item.message], item.heldout)) fail(`A name or a sentence of both halves at ${item.id}`);
  }
  return items;
}

/** The requests of the line exactly as groups.ts `decideGroup` makes them, with every wording of the question measured (`wordings`) in the
 * first. `words`: what the line itself says, where the decision reads more of it (a file's name). */
function lineRequests(item: Pick<RoomItem, "agents" | "people" | "tail" | "sender" | "message"> & { words?: string }, wordings: readonly Question[]) {
  const words = item.words ?? item.message;
  const roster = item.agents.map((a, i) => {
    const last = item.tail.findLastIndex(([who]) => who === a.name);
    return { id: a.name, name: a.name, handle: `a${i}`, owner: a.owner, persona: publicCard(a.intro, a.field), unavailable: false, proactive: true, last: last < 0 ? i : item.agents.length + last };
  });
  const options = candidates(roster, item.sender, words, [], true).slice(0, GROUP_OPTIONS);
  const agents = new Set(roster.map((m) => m.name));
  const lines = [...item.tail, [item.sender, item.message] as const].map(([name, text]) => ({ name, agent: agents.has(name), text }));
  const seen = decisionLines(lines, { transcriptMessages: 15, transcriptChars: 300 })!;
  const requests = groupQuestions(options, true, { groupTalk: "observe", groupRoomAt: null, groupEachAt: null });
  requests[0]!.questions.push(...wordings);
  return { options, called: whomItCalls(roster, item.sender, words, []), requests: requests.map(({ x, questions }) => ({ x, questions, state: groupState(roster, item.people, seen, x) })), state: (x: string) => groupState(roster, item.people, seen, x) };
}

const roomRequests = (item: RoomItem) => lineRequests(item, roomWordings.map((w) => roomQuestion(w, `${ROOM}_${w}`)));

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

/** The rule of the doc: among the steps that meet every bound those with the lowest `count` (`remarks_answered`, `errors`), and of them the middle one. */
function choose<K extends string>(rows: ReadonlyArray<{ at: number | null; met: boolean } & Record<K, number>>, count: K) {
  const met = rows.filter((r) => r.met);
  const fewest = Math.min(...met.map((r) => r[count]));
  const best = met.filter((r) => r[count] === fewest);
  const middle = best[Math.floor((best.length - 1) / 2)];
  return middle ? { at: middle.at!, [count]: fewest, steps: best.length } : null;
}

/** Answers as the live room gave them on 2026-12-23, by label: everybody half addressed by a question to the room. */
function roomStub(item: RoomItem, key: string, x: string, fault?: "deaf" | "eager" | "adds"): number {
  const { label } = item;
  if (key === "hush") return 0;
  if (key === "closing") return item.class === "thanks" ? 0.9 : 0.02;
  if (key.startsWith(ROOM)) return fault === "deaf" ? 0.1 : fault === "eager" || label === "one" ? 0.9 : 0.1;
  if (key.startsWith("adds_")) return fault === "adds" ? 0.97 : 0.6;
  return label === "everybody" || (Array.isArray(label) && label.includes(x)) ? 0.97 : 0.6;
}
const steps = Array.from({ length: 19 }, (_, i) => (i + 1) / 20);

/** The numbers of the site measured for (`FRIENDS`), or the defaults. */
const siteRules = (): FriendsConfig => {
  try { return friendsSchema.parse(JSON.parse(process.env.FRIENDS || "{}")); } catch { return fail("FRIENDS"); }
};

async function roomBench(o: { check?: boolean | undefined; heldout?: boolean | undefined; at: number; wording: string }, emit: (row: Record<string, unknown>) => void, makeJudge: () => Judge): Promise<boolean> {
  const items = readRooms();
  const rules = siteRules();
  const hash = (w: RoomWording) => createHash("sha256").update(JSON.stringify(roomQuestion(w))).digest("hex").slice(0, 16);
  if (o.check) {
    const read = (item: RoomItem, fault?: "deaf" | "eager" | "adds"): RoomRead =>
      ({ item, whole: true, answers: new Map(roomRequests(item).requests.flatMap(({ x, questions }) => questions.map((q) => [q.key, { type: "noul" as const, p: roomStub(item, q.key, x, fault) }]))) });
    const at = (fault?: "deaf" | "eager" | "adds", step: number | null = 0.5) => roomTable(items.map((i) => read(i, fault)), ROOM_WORDING, step, rules);
    const open = 2 * items.filter((i) => i.label === "one").length;
    if (!at().met || at().remarks_answered) fail("The bench does not read its own labels");
    if (at(undefined, null).unanswered !== open || at("deaf").unanswered !== open || !at("eager").intruding || !at("adds").astray) fail("A bound does not notice its fault");
    if (choose(steps.map((s) => at(undefined, s)), "remarks_answered")?.at !== 0.5) fail("The choice is not the middle");
    emit({ event: "group_room_check", items: items.length, heldout: items.filter((i) => i.heldout).length, wordings: Object.fromEntries(roomWordings.map((w) => [w, hash(w)])), service: ROOM_WORDING });
    return true;
  }
  const half = items.filter((i) => i.heldout === !!o.heldout);
  if (!half.length) fail("group-room-tasks-heldout.jsonl is not written yet");
  const judge = makeJudge();
  const reads: RoomRead[] = [];
  await eightAtOnce(half.map((item, i) => ({ item, i })), async ({ item, i }) => {
    const { requests } = roomRequests(item);
    const replies = await Promise.all(requests.map(({ state, questions }) => judge.ask(JSON.stringify(state), questions, undefined, "json").catch(() => null)));
    const answers = new Map(replies.flatMap((r) => (r ? [...r] : [])));
    reads[i] = { item, answers, whole: requests.every((r) => r.questions.every((q) => answers.has(q.key))) };
    const p = (key: string) => { const a = answers.get(key); return a?.type === "noul" ? Number(a.p.toFixed(3)) : null; };
    const all = (prefix: string) => requests.map((_, i) => p(`${prefix}_${i}`));
    emit({ id: item.id, class: item.class, ...Object.fromEntries(roomWordings.map((w) => [w, p(`${ROOM}_${w}`)])), closing: p("closing"), hush: p("hush"), addressed: all("addressed"), adds: all("adds") });
  }, 3); // (Each asks about all its Agents at once.)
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
    const chosen = choose(rows, "remarks_answered");
    found ||= chosen !== null;
    emit({ event: "group_room_chosen", wording, hash: hash(wording), chosen });
  }
  return found;
}

// ───────── --each: whether a person's line asks each of the Agents it is said to for an answer of their own

/** How many lines of a class are in each half, and what a yes to one that wants no such thing costs: `crowded`, everybody it reaches gives
 * a full answer where one was wanted; `loose`, everybody was asked anyway or nobody is, so at most a line too many. */
const eachClasses = {
  round: [9, "each"], all: [6, "each"], vote: [3, "each"], pair: [6, "each"],
  one: [10, "crowded"], together: [5, "crowded"], several: [4, "crowded"], named: [3, "crowded"],
  opinion: [7, "loose"], about: [4, "loose"], remark: [3, "loose"],
} as const;
const kinds = Object.keys(eachClasses) as Array<keyof typeof eachClasses>;
/** A cast is one language of one half. Its first person writes, and a line is said among its first `agents` Agents. */
const eachSchema = z.strictObject({
  about: field,
  casts: z.array(z.strictObject({
    id: field, lang: z.enum(["zh", "ja", "en"]), heldout: z.boolean(), people: z.array(field).length(2),
    agents: z.array(z.strictObject({ name: field, owner: field, intro: field, field })).length(6),
  })).length(6),
  lines: z.array(z.strictObject({
    id: z.string().regex(/^ge\d{3}$/), cast: field, class: z.enum(kinds), agents: z.int().min(2).max(6), tail: z.array(z.tuple([field, field])).max(6).default([]), message: field,
  })),
});
/** The wordings that hear one from each. Those that hear a discussion too are measured by --discuss. */
const eachWordings = ["zh", "en", "others"] as const satisfies readonly EachWording[];
const eachFile = (): z.infer<typeof eachSchema> => {
  try { return eachSchema.parse(JSON.parse(readFileSync(new URL("../calibration/group-each.json", import.meta.url), "utf8"))); } catch { return fail("group-each.json"); }
};

/** Both halves of the one file. A problem names the sample, never its words. */
function readEach() {
  const file = eachFile();
  if (new Set(file.casts.map((c) => `${c.lang} ${c.heldout}`)).size !== 6) fail("One cast for each language of a half");
  const twice = inBothHalves();
  const ids = new Set<string>();
  const items = file.lines.map((line) => {
    const cast = file.casts.find((c) => c.id === line.cast) ?? fail(`No such cast at ${line.id}`);
    const agents = cast.agents.slice(0, line.agents);
    const here = new Set([...agents.map((a) => a.name), ...cast.people]);
    if (ids.has(line.id) || here.size !== agents.length + 2 || agents.some((a) => !cast.people.includes(a.owner)) || line.tail.some(([who]) => !here.has(who))
      || cast.agents.some((a) => !here.has(a.name) && line.message.includes(a.name))) fail(`Invalid id, cast or speaker at ${line.id}`);
    ids.add(line.id);
    if (twice([...here, ...line.tail.map(([, text]) => text), line.message], cast.heldout)) fail(`A name or a sentence of both halves at ${line.id}`);
    return { ...line, agents, people: cast.people, sender: cast.people[0]!, lang: cast.lang, heldout: cast.heldout };
  });
  for (const heldout of [false, true]) {
    const half = items.filter((i) => i.heldout === heldout);
    for (const kind of kinds) if (half.filter((i) => i.class === kind).length !== eachClasses[kind][0]) fail(`${eachClasses[kind][0]} of ${kind} in each half`);
    for (const [lang, count] of [["zh", 30], ["ja", 15], ["en", 15]] as const) if (half.filter((i) => i.lang === lang).length !== count) fail(`${count} in ${lang} in each half`);
  }
  return items;
}
type EachItem = ReturnType<typeof readEach>[number];
/** The one request of the service in which the question goes. */
const eachRequest = (item: EachItem) => lineRequests(item, eachWordings.map((w) => eachQuestion(w, `${EACH}_${w}`))).requests[0]!;

type EachRead = { item: EachItem; answers: ReadonlyMap<string, Answer> };
/** The bounds of the doc at one wording and one threshold: one line in ten may be missed, and one in ten of the harmless kind taken for it. */
function eachTable(reads: readonly EachRead[], wording: EachWording, at: number) {
  const n = { missed: 0, crowded: 0, loose: 0, lost: 0 };
  const wrong: string[] = [];
  for (const { item, answers } of reads) {
    const answer = answers.get(`${EACH}_${wording}`);
    const kind = eachClasses[item.class][1];
    const error = answer?.type !== "noul" ? "lost" : answer.p >= at ? (kind === "each" ? null : kind) : kind === "each" ? "missed" : null;
    if (!error) continue;
    n[error]++;
    wrong.push(item.id);
  }
  const tenth = (kind: "each" | "loose") => Math.floor(reads.filter((r) => eachClasses[r.item.class][1] === kind).length / 10);
  const met = reads.length > 0 && n.missed <= tenth("each") && n.crowded === 0 && n.loose <= tenth("loose") && n.lost === 0;
  return { wording, at, ...n, errors: n.missed + n.loose, met, wrong };
}

/**
 * --each --blind: lines by an author who had not seen the question (calibration/group-each-blind.json), with the service's own requests and
 * its own decision at the default settings: who gets a place that lasts. Meant to be run once.
 */
async function eachBlind(emit: (row: Record<string, unknown>) => void, judge: Judge): Promise<boolean> {
  const blindSchema = z.strictObject({ about: field,
    casts: z.array(eachSchema.shape.casts.element.omit({ heldout: true })),
    lines: z.array(z.strictObject({ id: field, cast: field, agents: z.int().min(2).max(6), class: z.enum(["everyone", "some", "one", "several", "opinion", "aside"]), message: field, each: z.boolean(), to: z.array(field) })) });
  const file = blindSchema.parse(JSON.parse(readFileSync(new URL("../calibration/group-each-blind.json", import.meta.url), "utf8")));
  const rules = { ...friendsSchema.parse({}), groupTalk: "on" as const };
  const n = { short: 0, astray: 0, crowded: 0, loose: 0, lost: 0 };
  const wrong: string[] = [];
  for (const line of file.lines) {
    const cast = file.casts.find((c) => c.id === line.cast) ?? fail(`No such cast at ${line.id}`);
    const { options, called, state } = lineRequests({ agents: cast.agents.slice(0, line.agents), people: cast.people, tail: [], sender: cast.people[0]!, message: line.message }, []);
    const asked = rulesFor(rules, { picked: [], called }, options);
    const requests = groupQuestions(options, true, asked);
    const answers = new Map((await Promise.all(requests.map(({ x, questions }) => judge.ask(JSON.stringify(state(x)), questions, undefined, "json").catch(() => null)))).flatMap((a) => [...(a ?? [])]));
    const lasting = decideLine(options, answers, true, asked).picks.filter((m) => m.each).map((m) => m.id);
    const p = answers.get(EACH);
    const fault = requests.some((r) => r.questions.some((q) => !answers.has(q.key))) ? "lost"
      : line.each ? (line.to.some((name) => !lasting.includes(name)) ? "short" : lasting.some((name) => !line.to.includes(name)) ? "astray" : null)
      : !lasting.length ? null : line.class === "one" || line.class === "several" ? "crowded" : "loose";
    if (fault) { n[fault]++; wrong.push(line.id); }
    emit({ id: line.id, class: line.class, lang: cast.lang, each: p?.type === "noul" ? Number(p.p.toFixed(3)) : null, meant: line.to.length, lasting: lasting.length, fault });
  }
  const met = n.short <= 4 && n.astray <= 1 && n.crowded === 0 && n.loose <= 1 && n.lost === 0;
  emit({ event: "group_each_blind", lines: file.lines.length, at: rules.groupEachAt, wording: EACH_WORDING, ...n, met, wrong });
  return met;
}

async function eachBench(o: { check?: boolean | undefined; heldout?: boolean | undefined; at: number; wording: string }, emit: (row: Record<string, unknown>) => void, makeJudge: () => Judge): Promise<boolean> {
  const items = readEach();
  const hash = (w: EachWording) => createHash("sha256").update(JSON.stringify(eachQuestion(w))).digest("hex").slice(0, 16);
  if (o.check) {
    const answered = (yes: (item: EachItem) => boolean) => items.map((item): EachRead =>
      ({ item, answers: new Map(eachRequest(item).questions.map((q) => [q.key, { type: "noul" as const, p: q.key.startsWith(EACH) && yes(item) ? 0.9 : 0.1 }])) }));
    const wanted = answered((i) => eachClasses[i.class][1] === "each");
    const [good, deaf, eager] = [wanted, answered(() => false), answered(() => true)].map((reads) => eachTable(reads, EACH_WORDING, 0.5));
    if (!good!.met || good!.errors) fail("The bench does not read its own labels");
    if (deaf!.missed !== 48 || deaf!.met || eager!.crowded !== 44 || eager!.loose !== 28 || eager!.met || eachTable([], EACH_WORDING, 0.5).met) fail("A bound does not notice its fault");
    if (choose(steps.map((s) => eachTable(wanted, EACH_WORDING, s)), "errors")?.at !== 0.5) fail("The choice is not the middle");
    emit({ event: "group_each_check", lines: items.length, heldout: items.filter((i) => i.heldout).length, each: items.filter((i) => eachClasses[i.class][1] === "each").length, wordings: Object.fromEntries(eachWordings.map((w) => [w, hash(w)])), service: EACH_WORDING });
    return true;
  }
  const judge = makeJudge();
  const reads: EachRead[] = [];
  for (const item of items.filter((i) => i.heldout === !!o.heldout)) {
    const { state, questions } = eachRequest(item);
    const answers = await judge.ask(JSON.stringify(state), questions, undefined, "json").catch(() => null) ?? new Map<string, Answer>();
    reads.push({ item, answers });
    const p = (key: string) => { const a = answers.get(key); return a?.type === "noul" ? Number(a.p.toFixed(3)) : null; };
    emit({ id: item.id, class: item.class, lang: item.lang, ...Object.fromEntries(eachWordings.map((w) => [w, p(`${EACH}_${w}`)])), closing: p("closing"), hush: p("hush") });
  }
  if (o.heldout) {
    const row = eachTable(reads, o.wording as EachWording, o.at);
    emit({ event: "group_each_heldout", hash: hash(row.wording), ...row });
    return row.met;
  }
  let found = false;
  for (const wording of eachWordings) {
    const rows = steps.map((s) => eachTable(reads, wording, s));
    for (const row of rows) emit({ event: "group_each_tune", ...row });
    const chosen = choose(rows, "errors");
    found ||= chosen !== null;
    emit({ event: "group_each_chosen", wording, hash: hash(wording), chosen });
  }
  return found;
}

// ───────── --discuss: whether a person's line asks the Agents to talk something over among themselves

/** As `eachClasses`. `talk`: everybody it is said to speaks. The others get the one answer they got before. */
const discussClasses = {
  discuss: [8, "talk"], ideas: [5, "talk"], debate: [4, "talk"], chat: [3, "talk"], some: [4, "talk"],
  question: [5, "crowded"], task: [4, "crowded"], topic: [4, "crowded"], over: [2, "crowded"], sumup: [2, "crowded"],
  opinion: [5, "loose"], remark: [2, "loose"],
} as const;
const discussKinds = Object.keys(discussClasses) as Array<keyof typeof discussClasses>;
const said = { cast: field, agents: z.int().min(2).max(6), message: field };
const discussSchema = z.strictObject({
  about: field,
  lines: z.array(z.strictObject({ id: z.string().regex(/^gd\d{3}$/), class: z.enum(discussKinds), ...said, tail: z.array(z.tuple([field, field])).max(6).default([]), to: z.array(field).min(1).optional() })),
  rounds: z.array(z.strictObject({ id: z.string().regex(/^gw\d{3}$/), ...said, tail: z.array(z.tuple([field, field])).min(1).max(6), x: field, new: z.boolean() })),
});
const TODAY = `${EACH}_${EACH_WORDING}`;
/** What may take the place of the question as it is: that question in other words (`each_`), or one of its own beside it (`discuss_`). */
const discussCandidates: Record<string, Question> = Object.fromEntries([
  ...(["zhDiscuss", "several"] as const).map((w) => eachQuestion(w, `${EACH}_${w}`)),
  ...(Object.keys(DISCUSS_WORDINGS) as DiscussWording[]).map((w) => discussQuestion(w, `${DISCUSS}_${w}`)),
].map((q) => [q.key, q]));
const discussNames = Object.keys(discussCandidates);
const discussAsked = [...new Map([eachQuestion(EACH_WORDING, TODAY), ...Object.values(discussCandidates)].map((q) => [q.key, q])).values()];

/** The new lines and rounds, and the old lines of --each and --room they must leave as they are. A problem names the sample, never its words. */
function readDiscuss() {
  let file: z.infer<typeof discussSchema>;
  try { file = discussSchema.parse(JSON.parse(readFileSync(new URL("../calibration/group-discuss.json", import.meta.url), "utf8"))); } catch { return fail("group-discuss.json"); }
  const { casts } = eachFile(), each = readEach(), rooms = readRooms();
  const twice = inBothHalves();
  for (const i of each) twice([...i.tail.map(([, text]) => text), i.message], i.heldout);
  const ids = new Set<string>();
  const placed = <T extends { id: string; cast: string; agents: number; message: string; tail: [string, string][] }>(line: T, others: readonly string[]) => {
    const cast = casts.find((c) => c.id === line.cast) ?? fail(`No such cast at ${line.id}`);
    const agents = cast.agents.slice(0, line.agents), names = agents.map((a) => a.name);
    if (ids.has(line.id) || line.tail.some(([who]) => ![...names, ...cast.people].includes(who)) || others.some((name) => !names.includes(name))
      || cast.agents.some((a) => !names.includes(a.name) && line.message.includes(a.name))) fail(`Invalid id, cast or speaker at ${line.id}`);
    ids.add(line.id);
    if (twice([...line.tail.map(([, text]) => text), line.message], cast.heldout)) fail(`A sentence of both halves at ${line.id}`);
    return { ...line, agents, people: cast.people, sender: cast.people[0]!, lang: cast.lang, heldout: cast.heldout };
  };
  const lines = file.lines.map((l) => { const i = placed(l, l.to ?? []); return { ...i, to: i.to ?? i.agents.map((a) => a.name) }; });
  const rounds = file.rounds.map((r) => { if (r.tail.some(([who]) => who === r.x)) fail(`${r.id} has spoken already`); return placed(r, [r.x]); });
  for (const heldout of [false, true]) {
    const half = lines.filter((i) => i.heldout === heldout);
    for (const kind of discussKinds) if (half.filter((i) => i.class === kind).length !== discussClasses[kind][0]) fail(`${discussClasses[kind][0]} of ${kind} in each half`);
    for (const [lang, count] of [["zh", 14], ["ja", 5], ["en", 5]] as const) for (const talk of [true, false]) {
      if (half.filter((i) => i.lang === lang && (discussClasses[i.class][1] === "talk") === talk).length !== count) fail(`${count} of each kind in ${lang} in each half`);
    }
    for (const left of [true, false]) if (rounds.filter((r) => r.heldout === heldout && r.new === left).length !== 6) fail("6 rounds of each kind in each half");
  }
  return { lines, rounds, each, rooms };
}
type DiscussSet = ReturnType<typeof readDiscuss>;
type DiscussItem = { id: string } & Parameters<typeof lineRequests>[0];
/** The new lines with every request the service makes, for who gets a place depends on them all; of an old one the request about the line. */
const discussRequests = (item: DiscussItem) => lineRequests(item, [roomQuestion(), ...discussAsked]).requests;
const discussGuard = (item: DiscussItem) => lineRequests(item, discussAsked).requests.slice(0, 1);
const roundRequest = (r: DiscussSet["rounds"][number]) => [{ state: lineRequests(r, []).state(r.x), questions: [waitingQuestion(r.x)] }];

type DiscussReads = ReadonlyMap<string, ReadonlyMap<string, Answer>>;
/** The bounds of the doc with one candidate at one threshold (null: as it is today). */
function discussTable({ lines, each, rooms }: Pick<DiscussSet, "lines" | "each" | "rooms">, reads: DiscussReads, candidate: string | null, at: number) {
  const rules = friendsSchema.parse({});
  const own = candidate?.startsWith(DISCUSS) ? candidate : null, eachKey = own || !candidate ? TODAY : candidate, eachAt = own || !candidate ? rules.groupEachAt : at;
  const yes = (id: string, key: string, bar: number | null) => { const a = reads.get(id)?.get(key); return a?.type === "noul" && bar !== null && a.p >= bar; };
  const taken = (id: string) => yes(id, eachKey, eachAt) || (own !== null && yes(id, own, at));
  const before = (id: string) => yes(id, TODAY, rules.groupEachAt);
  const n = { missed: 0, short: 0, astray: 0, crowded: 0, loose: 0, lost: 0 };
  const wrong: string[] = [];
  const whole = (item: DiscussItem, requests: ReadonlyArray<{ questions: Question[] }>) => requests.every((r) => r.questions.every((q) => reads.get(item.id)?.has(q.key)));
  const count = (key: keyof typeof n, id: string) => { n[key]++; wrong.push(id); };
  for (const item of lines) {
    if (!whole(item, discussRequests(item))) { count("lost", item.id); continue; }
    const answers = reads.get(item.id)!;
    const { options, called } = lineRequests(item, []);
    const seen = new Map([...answers, [EACH, answers.get(eachKey)!], ...(own ? [[DISCUSS, answers.get(own)!] as const] : [])]);
    const lasting = decideLine(options, seen, true, rulesFor({ ...rules, groupEachAt: eachAt }, { picked: [], called }, options), called, own ? at : null).picks.filter((m) => m.each || m.discuss).map((m) => m.id);
    const kind = discussClasses[item.class][1];
    // A line that asks for no such thing counts as soon as it is taken for one, whether or not anybody would have come of it in this room.
    if (kind !== "talk") { if (taken(item.id)) count(kind, item.id); }
    else if (!taken(item.id)) count("missed", item.id);
    else if (item.to.some((name) => !lasting.includes(name))) count("short", item.id);
    else if (lasting.some((name) => !item.to.includes(name))) count("astray", item.id);
  }
  // What the old lines got and get. One result from all of them (`together`) is what people now want talked over: told, and held to nothing.
  const old = { each_missed: 0, each_crowded: 0, each_loose: 0, room_taken: 0 }, was = { ...old };
  let together = 0;
  const worse: string[] = [];
  const compare = (id: string, key: keyof typeof old, bad: (is: boolean) => boolean) => {
    const now = bad(taken(id)), then = bad(before(id));
    if (now) old[key]++;
    if (then) was[key]++;
    if (now && !then) worse.push(id);
  };
  for (const item of [...each, ...rooms]) if (!whole(item, discussGuard(item))) count("lost", item.id);
  for (const { id, class: kind } of each) {
    if (kind === "together") together += Number(taken(id));
    else if (eachClasses[kind][1] === "each") compare(id, "each_missed", (is) => !is);
    else compare(id, `each_${eachClasses[kind][1]}`, (is) => is);
  }
  for (const { id, label } of rooms) if (label !== "everybody") compare(id, "room_taken", (is) => is);
  const met = lines.length > 0 && n.missed + n.short <= Math.floor(lines.filter((i) => discussClasses[i.class][1] === "talk").length / 10) && n.astray <= 1 && n.crowded === 0 && n.loose <= 1
    && n.lost === 0 && (Object.keys(old) as Array<keyof typeof old>).every((key) => old[key] <= was[key]);
  return { candidate, at, ...n, errors: n.missed + n.short + n.astray + n.loose, old, was, together, met, wrong, worse };
}
/** A discussion under way: whether whoever is next has nothing new. No voice may be lost that had something; as few as can be repeat. */
function roundTable(rounds: DiscussSet["rounds"], reads: DiscussReads, at: number) {
  const n = { silenced: 0, repeats: 0, lost: 0 };
  const wrong: string[] = [];
  for (const r of rounds) {
    const answer = reads.get(r.id)?.get("adds_waiting");
    const error = answer?.type !== "noul" ? "lost" : r.new && answer.p < at ? "silenced" : !r.new && answer.p >= at ? "repeats" : null;
    if (error) { n[error]++; wrong.push(r.id); }
  }
  return { at, ...n, met: rounds.length > 0 && n.silenced + n.lost === 0, wrong };
}

/** Eight calls at a time: some four hundred lines and Agents one after the other would take several minutes. */
async function eightAtOnce<T>(all: readonly T[], one: (t: T) => Promise<void>, workers = 8): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: workers }, async () => { for (let i = next++; i < all.length; i = next++) await one(all[i]!); }));
}

async function discussBench(o: { check?: boolean | undefined; heldout?: boolean | undefined; at: number; wording: string; newAt: number }, emit: (row: Record<string, unknown>) => void, makeJudge: () => Judge): Promise<boolean> {
  const all = readDiscuss();
  const hash = (name: string) => createHash("sha256").update(JSON.stringify(discussCandidates[name])).digest("hex").slice(0, 16);
  if (o.check) {
    type Fault = "deaf" | "eager" | "aloof" | "everyone" | "forgetful" | "lost";
    const talk = (i: { class: string }) => i.class in discussClasses && discussClasses[i.class as keyof typeof discussClasses][1] === "talk";
    const read = (fault?: Fault): DiscussReads => new Map([
      ...all.lines.map((i) => [i.id, new Map(discussRequests(i).flatMap(({ x, questions }) => questions.map((q): [string, Answer] => [q.key, { type: "noul", p:
        q.key.startsWith("addressed_") ? (fault === "everyone" ? 0.9 : fault === "aloof" || !talk(i) || !i.to.includes(x) ? 0.3 : 0.9)
          : q.key in discussCandidates ? (fault === "eager" || (talk(i) && fault !== "deaf") ? 0.9 : 0.1) : 0.1 }])))] as const),
      ...all.each.map((i) => [i.id, new Map(discussGuard(i).flatMap(({ questions }) => questions.map((q): [string, Answer] => [q.key, { type: "noul", p:
        eachClasses[i.class][1] === "each" ? (fault === "forgetful" && q.key !== TODAY && q.key.startsWith(EACH) ? 0.1 : 0.9) : fault === "eager" && q.key in discussCandidates ? 0.9 : 0.1 }])))] as const),
      ...all.rooms.map((i) => [i.id, new Map(discussGuard(i).flatMap(({ questions }) => questions.map((q): [string, Answer] => [q.key, { type: "noul", p: fault === "eager" && q.key in discussCandidates ? 0.9 : 0.1 }])))] as const),
      ...all.rounds.map((r) => [r.id, new Map<string, Answer>([["adds_waiting", { type: "noul", p: r.new ? 0.9 : 0.1 }]])] as const),
    ].slice(fault === "lost" ? 1 : 0));
    for (const name of discussNames) {
      const at = (fault?: Fault, step = 0.6) => discussTable(all, read(fault), name, step);
      const good = at();
      if (!good.met || good.errors || good.together) fail(`${name}: the bench does not read its own labels`);
      const [deaf, eager, aloof, everyone, forgetful, lost] = (["deaf", "eager", "aloof", "everyone", "forgetful", "lost"] as const).map((f) => at(f));
      if (deaf!.missed !== 48 || deaf!.met || eager!.crowded !== 34 || eager!.loose !== 14 || eager!.old.each_crowded !== 34 || !eager!.old.room_taken || eager!.met || aloof!.short === 0 || aloof!.met
        || everyone!.astray !== all.lines.filter((i) => i.to.length < i.agents.length).length || everyone!.met || lost!.lost !== 1 || lost!.met
        || (name.startsWith(EACH) && (forgetful!.old.each_missed !== 48 || forgetful!.met)) || discussTable({ lines: [], each: [], rooms: [] }, new Map(), name, 0.5).met) fail(`${name}: a bound does not notice its fault`);
    }
    if (discussTable(all, read(), null, 0).missed !== 48) fail("Today's question is not measured as it is");
    const rounds = (at: number) => roundTable(all.rounds, read(), at);
    if (!rounds(0.5).met || rounds(0.5).repeats || rounds(0.05).repeats !== 12 || rounds(0.95).silenced !== 12 || rounds(0.95).met || roundTable(all.rounds, new Map(), 0.5).met) fail("The rounds do not notice a fault");
    emit({ event: "group_discuss_check", lines: all.lines.length, heldout: all.lines.filter((i) => i.heldout).length, rounds: all.rounds.length, old_each: all.each.length, old_room: all.rooms.length,
      calls: Object.fromEntries([false, true].map((h) => [h ? "heldout" : "tune", discussTasks(ofHalf(all, h)).length])), candidates: Object.fromEntries(discussNames.map((name) => [name, hash(name)])), service: DISCUSSION });
    return true;
  }
  const half = ofHalf(all, !!o.heldout);
  const judge = makeJudge();
  const reads = new Map<string, Map<string, Answer>>();
  await eightAtOnce(discussTasks(half), async ({ id, state, questions }) => {
    const answers = await judge.ask(JSON.stringify(state), questions, undefined, "json").catch(() => null);
    reads.set(id, new Map([...(reads.get(id) ?? []), ...(answers ?? [])]));
  });
  emit({ event: "group_discuss_today", ...discussTable(half, reads, null, 0), at: friendsSchema.parse({}).groupEachAt });
  if (o.heldout) {
    const row = discussTable(half, reads, o.wording, o.at), rounds = roundTable(half.rounds, reads, o.newAt);
    emit({ event: "group_discuss_heldout", hash: hash(o.wording), ...row });
    emit({ event: "group_discuss_new_heldout", ...rounds });
    return row.met && rounds.met;
  }
  let found = false;
  for (const name of discussNames) {
    const rows = steps.map((s) => discussTable(half, reads, name, s));
    const chosen = choose(rows, "errors");
    found ||= chosen !== null;
    for (const { wrong: _, worse: __, was: ___, ...row } of rows) emit({ event: "group_discuss_tune", ...row });
    // Where no step holds, the one with the fewest faults shows what stands in the way.
    const faults = (r: typeof rows[number]) => r.errors + r.crowded + r.lost + r.worse.length;
    emit({ event: "group_discuss_chosen", hash: hash(name), chosen, ...(chosen ? rows.find((r) => r.at === chosen.at)! : rows.reduce((best, r) => (faults(r) < faults(best) ? r : best))) });
  }
  const rounds = steps.map((s) => roundTable(half.rounds, reads, s));
  for (const { wrong: _, ...row } of rounds) emit({ event: "group_discuss_new_tune", ...row });
  const chosen = choose(rounds, "repeats");
  emit({ event: "group_discuss_new_chosen", chosen, wrong: rounds.find((r) => r.at === chosen?.at)?.wrong ?? [] });
  return found;
}
const ofHalf = (all: DiscussSet, heldout: boolean): DiscussSet => ({
  lines: all.lines.filter((i) => i.heldout === heldout), rounds: all.rounds.filter((i) => i.heldout === heldout), each: all.each.filter((i) => i.heldout === heldout), rooms: all.rooms.filter((i) => i.heldout === heldout),
});
const discussTasks = (half: DiscussSet): Array<{ id: string; state: unknown; questions: Question[] }> => [
  ...half.lines.flatMap((i) => discussRequests(i).map((r) => ({ id: i.id, ...r }))), ...half.rounds.flatMap((i) => roundRequest(i).map((r) => ({ id: i.id, ...r }))),
  ...[...half.each, ...half.rooms].flatMap((i) => discussGuard(i).map((r) => ({ id: i.id, ...r }))),
];

// ───────── --files: who answers a file a person sends, by how the decision is told of it

/** How many of a class are in each half, and who is to answer: `one`, somebody; `names`, those of `to`; `nobody`, a remark, which one may take up
 * and several may not. */
const fileClasses = {
  alone: [4, "one"], then: [3, "one"], named: [3, "names"], room: [3, "one"], remark: [2, "nobody"], album: [3, "one"], document: [2, "one"], recording: [2, "one"], answer: [2, "names"],
} as const;
const fileKinds = Object.keys(fileClasses) as Array<keyof typeof fileClasses>;
const sentSchema = z.strictObject({ files: z.array(field).min(1).max(9), text: field.optional() });
type Sent = { files: readonly string[]; text?: string | undefined };
const filesSchema = z.strictObject({
  about: field,
  lines: z.array(z.strictObject({
    id: z.string().regex(/^gp\d{3}$/), cast: field, class: z.enum(fileKinds), agents: z.int().min(2).max(6),
    tail: z.array(z.tuple([field, z.union([field, sentSchema])])).max(6).default([]), message: z.union([field, sentSchema]), to: z.array(field).min(1).optional(),
  })),
});
const every = (files: readonly string[], ending: RegExp) => files.every((name) => ending.test(name));
/** `now`: as the service writes it (friends/continue.ts `chatLines`), the words sent with it or its names. `kind`: what it is, as the list of chats
 * says it (push/preview.ts), and the words after it. */
export const FILE_WORDINGS = {
  now: ({ files, text }: Sent) => `[文件] ${text ?? files.join("、")}`,
  kind: ({ files, text }: Sent) => {
    const kind = every(files, /\.(jpe?g|png|webp|gif|heic)$/i) ? (files.length > 1 ? `[${files.length} 张图片]` : "[图片]") : every(files, /\.(m4a|mp3|wav|ogg)$/i) ? "[录音]" : `[文件：${files.join("、")}]`;
    return text === undefined ? kind : `${kind} ${text}`;
  },
};
type FileWording = keyof typeof FILE_WORDINGS;
const fileWordings = Object.keys(FILE_WORDINGS) as FileWording[];

/** Both halves. A problem names the sample, never its words. */
function readFiles() {
  let file: z.infer<typeof filesSchema>;
  try { file = filesSchema.parse(JSON.parse(readFileSync(new URL("../calibration/group-files.json", import.meta.url), "utf8"))); } catch { return fail("group-files.json"); }
  const { casts } = eachFile();
  const twice = inBothHalves(), ids = new Set<string>();
  const wordsOf = (said: string | Sent) => (typeof said === "string" ? said : said.text ?? "");
  const items = file.lines.map((line) => {
    const cast = casts.find((c) => c.id === line.cast) ?? fail(`No such cast at ${line.id}`);
    const agents = cast.agents.slice(0, line.agents), names = agents.map((a) => a.name), sender = cast.people[0]!, last = line.tail.at(-1);
    const words = wordsOf(line.message), wordless = typeof line.message !== "string" && !line.message.text;
    if (ids.has(line.id) || line.tail.some(([who]) => ![...names, ...cast.people].includes(who)) || cast.agents.some((a) => !names.includes(a.name) && words.includes(a.name))
      || (line.to ?? []).some((name) => !names.includes(name)) || (line.to !== undefined) !== (fileClasses[line.class][1] === "names")) fail(`Invalid id, cast or speaker at ${line.id}`);
    if ((line.class === "then") !== (typeof line.message === "string") || (line.class === "then" && (last?.[0] !== sender || typeof last[1] === "string"))
      || (["alone", "recording", "document", "answer"].includes(line.class) && !wordless) || (["named", "room", "remark"].includes(line.class) && wordless)
      || (line.class === "answer" && last?.[0] !== line.to![0]) || (line.class === "album") !== (typeof line.message !== "string" && line.message.files.length > 1)) fail(`Not of its class at ${line.id}`);
    ids.add(line.id);
    if (twice([...line.tail.map(([, said]) => wordsOf(said)), words], cast.heldout)) fail(`A sentence of both halves at ${line.id}`);
    return { ...line, agents, people: cast.people, sender, words, lang: cast.lang, heldout: cast.heldout };
  });
  for (const heldout of [false, true]) {
    const half = items.filter((i) => i.heldout === heldout);
    for (const kind of fileKinds) if (half.filter((i) => i.class === kind).length !== fileClasses[kind][0]) fail(`${fileClasses[kind][0]} of ${kind} in each half`);
    for (const [lang, count] of [["zh", 12], ["ja", 6], ["en", 6]] as const) if (half.filter((i) => i.lang === lang).length !== count) fail(`${count} in ${lang} in each half`);
  }
  return items;
}
type FileItem = ReturnType<typeof readFiles>[number];
/** The service's own requests about a line, with every file in it told in one wording. */
function fileRequests(item: FileItem, wording: FileWording, rules: FriendsConfig) {
  const tell = (said: string | Sent) => (typeof said === "string" ? said : FILE_WORDINGS[wording](said));
  const { options, called, state } = lineRequests({ ...item, tail: item.tail.map(([who, said]): [string, string] => [who, tell(said)]), message: tell(item.message) }, []);
  const asked = rulesFor(rules, { picked: [], called }, options);
  return { options, called, asked, requests: groupQuestions(options, true, asked).map(({ x, questions }) => ({ state: state(x), questions })) };
}

type FileReads = ReadonlyMap<string, ReadonlyMap<string, Answer>>;
const readKey = (item: { id: string }, wording: FileWording) => `${item.id} ${wording}`;
/** The bounds of the doc in one wording, in a room whose Agents all take part by themselves (`takePart`) or in one where none does, as a new Agent
 * starts. `several` and `remarks_answered` are told and held to nothing. */
function filesTable(items: readonly FileItem[], reads: FileReads, wording: FileWording, takePart: boolean, rules: FriendsConfig) {
  const n = { unanswered: 0, missed: 0, astray: 0, crowded: 0, lost: 0 }, told = { several: 0, remarks_answered: 0 };
  const wrong: string[] = [], classes: Record<string, number> = {};
  for (const item of items) {
    const { options, called, asked, requests } = fileRequests(item, wording, rules);
    const answers = reads.get(readKey(item, wording));
    const read = decideLine(options.map((m) => ({ ...m, proactive: takePart })), answers ?? null, true, asked, called).picks;
    // (Files without a word: groups.ts `decideGroup`.)
    const picks = (read.length || item.words.trim() ? read : bestSuited(options, answers ?? null)).map((m) => m.id);
    const wanted = fileClasses[item.class][1];
    const fault = requests.some((r) => r.questions.some((q) => !answers?.has(q.key))) ? "lost"
      : wanted === "one" ? (picks.length ? null : "unanswered") : wanted === "nobody" ? (picks.length > 1 ? "crowded" : null)
      : item.to!.some((name) => !picks.includes(name)) ? "missed" : item.class === "named" && picks.length > item.to!.length ? "astray" : null;
    if (wanted === "one" && picks.length > 1) told.several++;
    if (wanted === "nobody" && picks.length) told.remarks_answered++;
    if (!fault) continue;
    n[fault]++;
    wrong.push(item.id);
    classes[item.class] = (classes[item.class] ?? 0) + 1;
  }
  const met = items.length > 0 && n.unanswered <= Math.floor(items.filter((i) => fileClasses[i.class][1] === "one").length / 10) && n.missed === 0 && n.astray <= 1 && n.crowded === 0 && n.lost === 0;
  return { wording, take_part: takePart, ...n, ...told, faults: wrong.length, met, classes, wrong };
}
const filesTables = (items: readonly FileItem[], reads: FileReads, wording: FileWording, rules: FriendsConfig) => [true, false].map((takePart) => filesTable(items, reads, wording, takePart, rules));

async function filesBench(o: { check?: boolean | undefined; heldout?: boolean | undefined; wording: string }, emit: (row: Record<string, unknown>) => void, makeJudge: () => Judge): Promise<boolean> {
  const items = readFiles();
  const tasks = (half: readonly FileItem[], rules: FriendsConfig) => fileWordings.flatMap((w) => half.flatMap((i) => fileRequests(i, w, rules).requests.map((r) => ({ key: readKey(i, w), ...r }))));
  if (o.check) {
    const rules = friendsSchema.parse({});
    type Fault = "deaf" | "eager" | "lost";
    const read = (fault?: Fault): FileReads => new Map(fileWordings.flatMap((w) => items.map((i) => [readKey(i, w), new Map(fileRequests(i, w, rules).requests.flatMap(({ state, questions }) => questions.map((q): [string, Answer] => [q.key, {
      type: "noul", p: fault === "deaf" ? 0.1 : q.key.startsWith("addressed_") ? (fault === "eager" || i.to?.includes(state.x) ? 0.95 : 0.3) : q.key === ROOM && fileClasses[i.class][1] === "one" ? 0.9 : 0.1 }])))] as const)).slice(fault === "lost" ? 1 : 0));
    const at = (fault?: Fault) => filesTables(items, read(fault), fileWordings[0]!, rules);
    if (at().some((t) => !t.met || t.faults)) fail("The bench does not read its own labels");
    // (Files without a word reach somebody even so.)
    const worded = items.filter((i) => fileClasses[i.class][1] === "one" && i.words.trim()).length;
    if (at("deaf").some((t) => t.met || t.unanswered !== worded || t.missed !== 10) || at("eager").some((t) => t.met || t.crowded !== 4 || t.astray !== 6) || at("lost").some((t) => t.met || t.lost !== 1)
      || filesTable([], new Map(), "now", true, rules).met) fail("A bound does not notice its fault");
    emit({ event: "group_files_check", lines: items.length, heldout: items.filter((i) => i.heldout).length, wordings: fileWordings, calls: Object.fromEntries([false, true].map((h) => [h ? "heldout" : "tune", tasks(items.filter((i) => i.heldout === h), rules).length])) });
    return true;
  }
  const rules = siteRules();
  const half = items.filter((i) => i.heldout === !!o.heldout);
  const judge = makeJudge();
  const reads = new Map<string, Map<string, Answer>>();
  await eightAtOnce(tasks(half, rules), async ({ key, state, questions }) => {
    const answers = await judge.ask(JSON.stringify(state), questions, undefined, "json").catch(() => null);
    reads.set(key, new Map([...(reads.get(key) ?? []), ...(answers ?? [])]));
  });
  const tables = new Map(fileWordings.map((w) => [w, filesTables(half, reads, w, rules)]));
  if (o.heldout) {
    // Today's wording beside the chosen one: whether it is better there too.
    const shown = [...new Set<FileWording>(["now", o.wording as FileWording])];
    for (const w of shown) for (const row of tables.get(w)!) emit({ event: "group_files_heldout", ...row });
    return tables.get(o.wording as FileWording)!.every((t) => t.met);
  }
  for (const rows of tables.values()) for (const row of rows) emit({ event: "group_files_tune", ...row });
  // The one with the fewest faults in both kinds of room. With as many, the line stays as it is.
  const faults = Object.fromEntries([...tables].map(([w, rows]) => [w, rows.reduce((n, t) => n + t.faults, 0)])) as Record<FileWording, number>;
  const chosen = fileWordings.reduce((best, w) => (faults[w] < faults[best] ? w : best));
  emit({ event: "group_files_chosen", chosen, faults });
  return tables.get(chosen)!.every((t) => t.met);
}

export async function calibrate(args: string[], emit: (row: Record<string, unknown>) => void, makeJudge = fromEnvironment) {
  const { values } = parseArgs({ args, options: {
    room: { type: "boolean" }, each: { type: "boolean" }, discuss: { type: "boolean" }, files: { type: "boolean" }, blind: { type: "boolean" }, check: { type: "boolean" }, tune: { type: "boolean" }, heldout: { type: "boolean" },
    at: { type: "string" }, wording: { type: "string" }, new: { type: "string" },
  } });
  const { room, each, discuss, files, blind, check, tune, heldout } = values;
  if (each && blind && !room && !discuss && !files && !check && !tune && !heldout) return eachBlind(emit, makeJudge());
  const at = Number(values.at);
  const newAt = Number(values.new ?? DISCUSSION.newAt);
  const chosen = values.wording ?? (files ? "" : room ? ROOM_WORDING : each ? EACH_WORDING : discuss ? `${DISCUSS}_${DISCUSSION.wording}` : FOLLOW_WORDING);
  const known: readonly string[] = files ? fileWordings : room ? roomWordings : each ? eachWordings : discuss ? discussNames : wordings;
  if ([room, each, discuss, files].filter(Boolean).length > 1 || (values.new !== undefined && !(discuss && heldout && values.new.trim() && newAt >= 0 && newAt <= 1)) || [check, tune, heldout].filter(Boolean).length !== 1 || (heldout
    ? (files ? values.at !== undefined : !values.at?.trim() || !(at >= 0 && at <= 1)) || !known.includes(chosen)
    : values.at !== undefined || values.wording !== undefined)) {
    fail(`Use --check | --tune | --heldout --at <probability> [--wording zh|en], or the same after --room [--wording ${roomWordings.join("|")}], --each [--wording ${eachWordings.join("|")}] or --discuss [--wording ${discussNames.join("|")}] [--new <probability>]; or --files --check | --tune | --heldout --wording ${fileWordings.join("|")}`);
  }
  if (files) return filesBench({ check, heldout, wording: chosen }, emit, makeJudge);
  if (discuss) return discussBench({ check, heldout, at, wording: chosen, newAt }, emit, makeJudge);
  if (each) return eachBench({ check, heldout, at, wording: chosen }, emit, makeJudge);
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
