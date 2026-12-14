import { expect, it } from "vitest";
import { NEW_MARK, NOBODY, PICK, type JudgeRequest, type Option } from "../src/agents/proactive/candidates.ts";
import { chooseOpener, noticeRequest, statementOf } from "../src/agents/proactive/occasion.ts";
import { byName, scriptedJudge } from "./helpers/judge.ts";

const roster = [
  { id: "b", name: "b", agent: true, joined: 0 },
  { id: "a", name: "a", agent: true, joined: 1 },
  { id: "c", name: "c", agent: true, joined: 2 },
];
const options: Option[] = [...roster].sort((a, b) => a.id.localeCompare(b.id)).map((m, i) => ({
  key: `a${i + 1}`, agentId: m.id, joinedSeq: m.joined, name: m.name, description: `${m.name}：${i}`,
}));
const statement = () => statementOf(roster, 0, 3, 300);

it("a creation and a pull are different facts about the same roster and each gives the pick just one new line", () => {
  const joined = statementOf(roster, 1, 3, 300);
  expect(joined !== statement()).toBe(true);
  for (const fact of [statement(), joined]) {
    const request = noticeRequest(fact, options);
    expect(request.state.split(NEW_MARK).at(-1) === fact).toBe(true);
    expect(request.state.split(NEW_MARK).length).toBe(2);
    expect(roster.every((m) => fact.includes(m.name))).toBe(true);
    expect(request.flaggable.length).toBe(0);
    expect(request.questions.map((q) => q.key)).toEqual([PICK]);
    const q = request.questions[0]!;
    expect(q.type === "choice" && Object.hasOwn(q.options, NOBODY)).toBe(true);
  }
  expect(roster.every((m) => joined.split(m.name).length === 2)).toBe(true);
});

it("in a large group the fact of creation or who joined fits on one line even when the roster cannot", () => {
  const members = Array.from({ length: 150 }, (_, joined) => ({ name: `🌠${joined}🌠`, agent: true, joined }));
  for (const chars of [48, 300]) {
    const made = statementOf(members, 0, 150, chars);
    const pulled = statementOf(members, 148, 150, chars);
    expect(Array.from(made).length).toBeLessThanOrEqual(chars);
    expect(Array.from(pulled).length).toBeLessThanOrEqual(chars);
    expect(made.includes("刚建好")).toBe(true);
    expect(pulled.includes("刚加入")).toBe(true);
    expect(members.slice(-2).every((m) => pulled.split(m.name).length === 2)).toBe(true);
  }
});

it("when even the arrivals outgrow the line it still says who joined first and fits the configured limit", () => {
  const members = Array.from({ length: 60 }, (_, joined) => ({ name: `🌠${joined}🌠`, agent: true, joined }));
  const pulled = statementOf(members, 1, 60, 50);
  expect(Array.from(pulled).length).toBeLessThanOrEqual(50);
  expect(pulled.includes("刚加入")).toBe(true);
  expect(pulled.split(members[1]!.name).length).toBe(2);
  expect(pulled.includes(members[0]!.name)).toBe(false);
  expect(Array.from(statementOf(members, 1, 60, 5)).length).toBeLessThanOrEqual(5);
});

it("the maker's Choice is one question with the usual descriptions and no nobody or probability floor", async () => {
  const judge = scriptedJudge().answer(byName({ a: 0.33, b: 0.32, c: 0.35 }));
  const chosen = await chooseOpener(statement(), options, (r) => judge.ask(r.state, r.questions));
  expect(chosen?.agentId === "c").toBe(true);
  expect(judge.calls.length).toBe(1);
  const { state, questions } = judge.calls[0]!;
  expect(state.includes(statement())).toBe(true);
  expect(questions.map((q) => q.type)).toEqual(["choice"]);
  const choice = questions[0]!;
  expect(choice.type === "choice" && Object.keys(choice.options).length === options.length &&
    options.every((o) => choice.options[o.key] === o.description)).toBe(true);
});

it("there is no Choice to spend on a single able Agent or none", async () => {
  const ask = async (_r: JudgeRequest) => { throw new Error("unexpected call"); };
  expect(await chooseOpener(statement(), [], ask)).toBeNull();
  expect(await chooseOpener(statement(), options.slice(1, 2), ask) === options[1]).toBe(true);
});

it("without a usable answer the maker's selection order decides even when id order disagrees", async () => {
  for (const ask of [null, async () => null, async () => new Map()]) {
    const chosen = await chooseOpener(statement(), options, ask);
    expect(chosen?.agentId === "b").toBe(true);
  }
});
