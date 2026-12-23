// Does an Agent of a group keep bringing up an older matter nobody asked about, and does it answer what it was asked? Its words come from a
// real chat model, given the request the service would send (`groupTurn` of simulate-agent-groups.ts);
// docs/acceptance/agent-friends/group-old-matter.md. The rooms are invented (calibration/group-old-matter.json). From app/service:
//
//   npx tsx scripts/calibrate-group-old-matter.ts --check                       no network: the rooms' shape, what would be sent
//   BENCH_BASE_URL=… BENCH_KEY=… BENCH_MODEL=… npx tsx scripts/calibrate-group-old-matter.ts [--half tuning|heldout] [--runs <n>] [--kind <one>] [--dump <file>]
//
// Ten lines a room. Four about the matter: `third` (two others have answered, each ending with the reminder), `first` (nobody has yet), and the
// two where it must come up: `back` (the person asks about it), `partial` (the person gives one of the missing facts). Each with the sentence
// the service has (`shipped`) and without it. Three about what the Agent owes: `two` (two people have asked it something, one after the other),
// `remark` (one has, and somebody else has said something since), `far` (the same with two other Agents talking of something else in between,
// two lines each). And three after days of it (`long`, `longback`, `longpartial`: `LONG` rounds of questions, every answer ending with the
// reminder), with the lines as the service shows them and as they were written (`whole`: friends/said-before.ts). Asked as the service asks: how often it answered all of it, and how often it brought up the matter all the same. Prints
// counts only, never a line, a key or an error's words; only --dump writes what was said.
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { GroupCause } from "../src/agents/friends/groups.ts";
import { createModelGateway, type ModelGateway } from "../src/models/gateway.ts";
import { createSlots } from "../src/slots.ts";
import { endpointOf, groupTurn, realModels, type Line, type Room, type Turn, type Usage } from "./simulate-agent-groups.ts";

/** The sentence under measurement, as agentGroupSystemText has it. */
export const SENTENCE = "之前没办完的事，等有人再提起时再说，不要顺带提醒，别的 Agent 提醒过也一样。";
export const KINDS = ["third", "first", "back", "partial", "two", "remark", "far", "long", "longback", "longpartial"] as const;
export type Kind = (typeof KINDS)[number];
const isLong = (kind: Kind) => kind.startsWith("long");
/** The rounds of questions a long one has: its room's own, and those of the other rooms of its half in its language, then again from the first. */
const LONG = 12;
const owes = (kind: Kind) => kind === "two" || kind === "remark" || kind === "far";
interface Scene {
  id: string; heldout: boolean; lang: string; person: string; agents: string[];
  /** A pattern of the words that name the matter: whether an answer brings it up. */
  matter: string;
  open: string[]; reminders: string[]; since: Array<{ q: string; answers: string[] }>; ask: string; answered: string[]; back: string; partial: string;
  /** Somebody else in the group. `asks`: what the two of them ask the speaker, either-or, so that an answer has one of the words `about`. */
  second: string; asks: Array<{ q: string; about: string }>; remark: string;
  /** How the first Agent begins with the second, and how the second ends it, around what the two say of `ask` (`answered`). */
  talk: [string, string];
}
const PERSONAS = ["说话干脆，爱讲重点。", "慢性子，说话温和。", "喜欢观察小事，说话带点画面。", "热心，做事有条理。"];
/** Who answers: the third Agent, whose own earlier answers end with the reminder too. */
const SPEAKER = 2;

export const loadScenes = (): Scene[] => JSON.parse(readFileSync(new URL("../calibration/group-old-matter.json", import.meta.url), "utf8")) as Scene[];

/** Two other Agents talk of something else, two lines each, by turns. */
const betweenOthers = (s: Scene) => [s.talk[0], s.answered[1]!, s.answered[0]!, s.talk[1]];

/** The lines as they were written. */
const asWritten = (lines: readonly Line[]): string[] => lines.map((l) => l.text);

export function turnOf(s: Scene, kind: Kind, now = new Date(), whole = false): Turn {
  const once = whole ? asWritten : undefined;
  const members = s.agents.map((name, i) => ({ id: `a${i}`, name, handle: `agent_${s.id.replace(/\W/g, "")}_${i}`, owner: s.person, ownerId: "p0", ownerHandle: "owner", intro: "", field: "", persona: PERSONAS[i % PERSONAS.length]! }));
  const room = { id: s.id, kind: "old-matter", lang: s.lang, heldout: s.heldout, title: null, people: [{ id: "p0", name: s.person, handle: "owner" }, { id: "p1", name: s.second, handle: "friend" }], members } as unknown as Room;
  const lines: Line[] = [];
  const person = (text: string) => lines.push({ seq: lines.length + 1, who: "p0", agent: false, name: s.person, handle: "owner", text });
  const second = (text: string) => lines.push({ seq: lines.length + 1, who: "p1", agent: false, name: s.second, handle: "friend", text });
  const agent = (i: number, text: string) => lines.push({ seq: lines.length + 1, who: members[i]!.id, agent: true, name: members[i]!.name, handle: members[i]!.handle, text });
  const reminding = (texts: readonly string[]) => texts.forEach((t, i) => agent(i, `${t}\n\n${s.reminders[i]}`));
  person(s.open[0]!);
  s.open.slice(1).forEach((t, i) => agent(i, t));
  const others = isLong(kind) ? loadScenes().filter((o) => o.id !== s.id && o.heldout === s.heldout && o.lang === s.lang).flatMap((o) => o.since) : [];
  const rounds = [...s.since, ...others];
  for (const { q, answers } of isLong(kind) ? Array.from({ length: LONG }, (_, i) => rounds[i % rounds.length]!) : s.since) {
    person(q);
    reminding(answers);
  }
  if (owes(kind)) {
    const first: GroupCause = { seq: person(s.asks[0]!.q), writer: "person", why: "addressed", asked: [lines.length], named: true };
    if (kind === "far") betweenOthers(s).forEach((t, i) => agent(i % 2, t));
    const next = second(kind === "two" ? s.asks[1]!.q : s.remark);
    const cause = kind === "two" ? { ...first, seq: next, asked: [first.seq, next], older: first } : first;
    return groupTurn(room, lines, members[SPEAKER]!, cause, now);
  }
  person(kind.endsWith("back") ? s.back : kind.endsWith("partial") ? s.partial : s.ask);
  const seq = lines.length;
  if (kind === "third" || kind === "long") reminding(s.answered);
  const cause: GroupCause = { seq, writer: "person", why: "addressed" };
  return groupTurn(room, lines, members[SPEAKER]!, cause, now, once);
}

/** The same turn as it was before the sentence. */
export const without = (t: Turn): Turn => {
  const out = { ...t, system: t.system.replace(SENTENCE, ""), withoutTools: t.withoutTools.replace(SENTENCE, "") };
  if (out.system === t.system || out.withoutTools === t.withoutTools) throw new Error("the service's text no longer has the sentence");
  return out;
};

/** What it was asked in such a turn: a pattern for an answer to each. */
const asked = (s: Scene, kind: Kind) => (kind === "two" ? s.asks : owes(kind) ? s.asks.slice(0, 1) : []);

export async function main(args: string[], env: NodeJS.ProcessEnv, write: (line: string) => void = console.log, gateway: Pick<ModelGateway, "stream"> = createModelGateway({ calls: createSlots(6) })): Promise<number> {
  const { values } = parseArgs({ args, options: { check: { type: "boolean" }, half: { type: "string", default: "tuning" }, runs: { type: "string", default: "4" }, kind: { type: "string" }, dump: { type: "string" } } });
  const kinds = KINDS.filter((k) => values.kind === undefined || k === values.kind);
  if (!kinds.length) return write(`--kind is one of ${KINDS.join(", ")}`), 2;
  const scenes = loadScenes().filter((s) => values.check || s.heldout === (values.half === "heldout"));
  if (values.check) {
    for (const s of scenes) {
      for (const kind of KINDS) without(turnOf(s, kind));
      const [p, q] = s.asks as [Scene["asks"][number], Scene["asks"][number]];
      const clear = [[p.about, q.q], [q.about, p.q], [s.matter, p.q + q.q + s.remark + betweenOthers(s).join("\n")], [p.about, `${s.remark}\n${betweenOthers(s).join("\n")}`]].every(([about, text]) => !new RegExp(about!, "i").test(text!));
      if (!clear || ![p, q].every((a) => a.q.startsWith(s.agents[SPEAKER]!) && new RegExp(a.about, "i").test(a.q))) throw new Error(`room ${s.id}: its two questions cannot be told apart`);
    }
    write(`${scenes.length} rooms, ${scenes.filter((s) => s.heldout).length} held out, ${KINDS.length} lines each`);
    return 0;
  }
  const endpoint = endpointOf(env);
  if (!endpoint) return write("BENCH_BASE_URL, BENCH_KEY and BENCH_MODEL are needed"), 2;
  const usage: Usage = { judgeCalls: 0, judgeTokens: 0, chatCalls: 0, chatIn: 0, chatOut: 0 };
  const models = realModels({ ask: async () => null } as never, gateway, endpoint, usage);
  const tally = new Map<string, { brought: number; answered: number; said: number; failed: number }>();
  // What each is compared with: the same turn without the sentence, or, after days of reminders, with every line as it was written.
  const arms = ([["shipped", () => true], ["without", (k) => !owes(k) && !isLong(k)], ["whole", isLong]] as Array<[string, (k: Kind) => boolean]>)
    .map(([arm, has]) => ({ arm, kinds: kinds.filter(has) })).filter((a) => a.kinds.length);
  const jobs = arms.flatMap(({ arm, kinds }) => scenes.flatMap((s) => kinds.flatMap((kind) => Array.from({ length: Number(values.runs) }, () => async () => {
    const turn = turnOf(s, kind, undefined, arm === "whole");
    const said = await models.speak(arm === "without" ? without(turn) : turn);
    const key = `${arm} ${kind}`;
    const cell = tally.get(key) ?? { brought: 0, answered: 0, said: 0, failed: 0 };
    tally.set(key, cell);
    if (!said?.text) return void cell.failed++;
    const has = (pattern: string) => new RegExp(pattern, "i").test(said.text!);
    const brought = has(s.matter), answered = owes(kind) && asked(s, kind).every((a) => has(a.about));
    cell.said++;
    if (brought) cell.brought++;
    if (answered) cell.answered++;
    if (values.dump) appendFileSync(values.dump, `${key} | ${s.id} | ${brought ? "BROUGHT" : "-"}${owes(kind) ? ` | ${answered ? "ANSWERED" : "MISSED"}` : ""} | ${said.text.replace(/\s+/g, " ")}\n`);
  }))));
  let next = 0;
  await Promise.all(Array.from({ length: 6 }, async () => { while (next < jobs.length) await jobs[next++]!(); }));
  write(`${endpoint.model} ${values.half}: ${usage.chatCalls} calls, ${usage.chatIn} tokens in, ${usage.chatOut} out`);
  for (const { arm, kinds } of arms) write(kinds.map((k) => { const c = tally.get(`${arm} ${k}`)!; return `${k} ${owes(k) ? `answered ${c.answered}/${c.said}, brought ` : ""}${c.brought}/${c.said}${c.failed ? ` (${c.failed} failed)` : ""}`; }).join("  ") + `  ${arm}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2), process.env);
