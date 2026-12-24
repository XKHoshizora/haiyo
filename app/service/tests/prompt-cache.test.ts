import { describe, expect, it } from "vitest";
import {
  agentGroupSystemText, CARE, endReportSystemText, extensionSystemText, friendSystemText, groupSystemText, NO_NOTES, openingSystemText, REPLY_LANGUAGE_FOR,
  reportSystemText, socialSystemText, stepSystemText, systemText, systemTokens, withHistory,
  type SystemText,
} from "../src/agents/runtime/prompt.ts";

/**
 * A system text arranged for a prompt cache (`REPLY.promptCache`): what the next reply sends again comes first, what is of this
 * reply alone after it. Nothing is said twice, left out or changed on the way. (With the switch off no test here applies: the
 * builders' ordinary texts are pinned by their own tests and by multiattach-step0-golden.test.ts.)
 */
const ZONE = "Asia/Shanghai";
const agent = { name: "小助手", handle: "bot", persona: "说话简短。\n\n今天是假日。", ownerAppellation: "老师", memory: true };
const owner = { displayName: "小安" };
const friend = { id: "yi", name: "乙", handle: "yi", intro: "画画", field: "", ownerId: "ali", ownerName: "阿力", ownerHandle: "ali" };
const people = [{ id: "ali", name: "阿力", handle: "ali", role: "群成员" as const, appellation: "力哥" }];
const note = { ...NO_NOTES, owner: [{ text: "主人喜欢茶" }] } as unknown as typeof NO_NOTES;

/** What changes from one reply to the next without anyone changing the Agent. */
interface Moment { now: Date; mark: string; language: "zh" | "ja"; notes: typeof NO_NOTES; title: string; look: string }
const one: Moment = { now: new Date("2026-11-01T04:00:00Z"), mark: "aaaaaa", language: "zh", notes: NO_NOTES, title: "周末", look: "" };
const other: Moment = { now: new Date("2026-11-02T04:00:00Z"), mark: "bbbbbb", language: "ja", notes: note, title: "下周", look: "长相：短发。" };

const places: Record<string, (m: Moment, forCache: boolean) => SystemText> = {
  own: (m, c) => systemText(agent, owner, m.now, "normal", ZONE, m.notes, { web: "offered" }, m.language, true, m.look, c),
  "own, no tools": (m, c) => systemText(agent, owner, m.now, "normal", ZONE, m.notes, false, undefined, true, m.look, c),
  onboarding: (m, c) => systemText({ ...agent, persona: "" }, owner, m.now, "onboarding", ZONE, m.notes, true, m.language, true, m.look, c),
  group: (m, c) => groupSystemText(agent, owner, { title: m.title, people, agents: [], more: false, morePeople: false }, m.now, ZONE, m.mark, false, m.notes, true, m.language, 1, m.look, c),
  social: (m, c) => socialSystemText(agent, [owner], { name: "阿力", handle: "ali", kind: "human" }, m.now, ZONE, m.mark, m.notes, true, m.language, undefined, m.look, c),
  "Agent group": (m, c) => agentGroupSystemText(agent, owner.displayName, [], m.now, ZONE, m.mark, { people: [], opening: m === one, tools: { web: "offered" }, answering: null, redraft: null }, c),
  "friend chat": (m, c) => friendSystemText(agent, owner, friend, m.now, ZONE, m.mark, c),
};
const still = (t: SystemText) => t.text.slice(0, t.stays);
/** A text's sentences and lines, blank ones left out. The arranged text moves them whole: the day can leave the end of a line that
 * stays (an Agent group's first line), never a word of an instruction. */
const lines = (s: string) => s.split(/\n|(?<=[。！？])/).filter((l) => l.trim() !== "");
/** Whether `part` is some of `whole`'s lines in `whole`'s order. */
const inOrder = (part: string[], whole: string[]) => part.reduce((i, line) => (i < 0 ? i : whole.indexOf(line, i) < 0 ? -1 : whole.indexOf(line, i) + 1), 0) >= 0;
const HEADING = "以上说明一直有效，到这里结束。下面由系统写明这次回复的情况和规则：";

describe.each(Object.entries(places))("the text of a reply in %s", (place, build) => {
  it("begins with a part that another day, language, mark, note, name of the room or reader of the look leaves as it was", () => {
    const [a, b] = [build(one, true), build(other, true)];
    expect(a.stays).toBeGreaterThan(0);
    expect(still(a)).toBe(still(b));
    expect(a.text).not.toBe(b.text);
    if (place !== "onboarding") expect(still(a).endsWith(`${agent.persona}\n\n${CARE}`)).toBe(true);
    for (const passing of ["aaaaaa", "2026年", REPLY_LANGUAGE_FOR.zh, "周末"]) expect(still(a)).not.toContain(passing);
  });

  it("says where that part ends, so that what follows a persona is the system's and not the persona's", () => {
    const { text, stays } = build(one, true);
    expect(text.slice(stays).startsWith(`\n\n${HEADING}\n今天是2026年11月1日`)).toBe(true);
  });

  it("says every sentence the ordinary text says, word for word, once, each part in the ordinary order, and nothing more but that line", () => {
    for (const m of [one, other]) {
      const [was, now] = [build(m, false), build(m, true)];
      expect(was.stays).toBeUndefined();
      expect(was.text).not.toContain(HEADING);
      for (const [arranged, ordinary] of [[now.text, was.text], [now.rest, was.rest]] as const) {
        const after = arranged.slice(now.stays);
        expect(after.startsWith(`\n\n${HEADING}\n`)).toBe(true);
        const [first, then] = [lines(arranged.slice(0, now.stays)), lines(after.slice(HEADING.length + 3))];
        expect([...first, ...then].sort()).toEqual(lines(ordinary).sort());
        expect([inOrder(first, lines(ordinary)), inOrder(then, lines(ordinary))]).toEqual([true, true]);
      }
      expect(now.passage).toBe(was.passage);
      expect(systemTokens(now, 1) - systemTokens(was, 1)).toBeLessThan(45);
    }
  });
});

describe("the text of an errand's run", () => {
  const to = { name: "阿默", handle: "amo" };
  const said = { at: [new Date("2026-10-31T04:00:00Z")], timeZone: ZONE };
  const talk = (m: Moment) => ({ to, opening: null, instructions: [], notes: [], thread: [{ from: "them", text: m === one ? "周六可以" : "土曜なら大丈夫です" }], ...(m === one ? {} : { said }) });
  const opening = (m: Moment) => ({ to: { ...to, ...(m === one ? {} : { owner: "阿力" }) }, notes: [], askedIn: m.language, ...(m === one ? {} : { said, answering: "他问几点", history: [{ role: "user" as const, text: "去问他", sent: true }] }) });
  const report = (m: Moment) => ({ kind: m === one ? "final" as const : "late" as const, ownerSpeaks: m.language, ...talk(one) });
  const errands: Record<string, (m: Moment) => SystemText> = {
    "the opening to an Agent": (m) => openingSystemText(agent, owner, opening(m), m.now, ZONE),
    "the opening to a person": (m) => openingSystemText(agent, owner, { ...opening(m), person: true }, m.now, ZONE),
    "a step": (m) => stepSystemText(agent, owner, talk(m), m.now, ZONE, true),
    "a step with a person": (m) => stepSystemText(agent, owner, { ...talk(m), person: true }, m.now, ZONE),
    "what the owner adds": (m) => extensionSystemText(agent, owner, { ...talk(m), instruction: m === one ? null : "周日也行", answering: "他问几点" }, m.now, ZONE),
    "a report": (m) => reportSystemText(agent, owner, report(m), m.now, ZONE),
    "the other side's report": (m) => endReportSystemText(agent, owner, { ...report(m), from: { ...to, owner: "阿力" } }, m.now, ZONE),
  };

  it.each(Object.entries(errands))("%s: what another run of its kind sends again stands first, as a reply's does, and no vendor is asked to cache it", (_, build) => {
    const [a, b] = [build(one), build(other)];
    const first = a.text.split(`\n\n${HEADING}\n`)[0]!;
    expect(first.endsWith(`${agent.persona}\n\n${CARE}`)).toBe(true);
    expect(b.text.startsWith(`${first}\n\n${HEADING}\n今天是2026年11月2日`)).toBe(true);
    expect([a.text.includes("这一条全程用中文写"), b.text.includes("这一条全程用日语写")]).toEqual([true, true]);
    expect([a.stays, b.stays]).toEqual([undefined, undefined]);
  });
});
it("what is added after the text, a summary or a gap, leaves the place where it ends", () => {
  const text = places.own!(one, true);
  const longer = withHistory(text, { people: {}, sections: [] } as never, true, true);
  expect(longer.text.length).toBeGreaterThan(text.text.length);
  expect(longer.stays).toBe(text.stays);
  expect(still(longer)).toBe(still(text));
});
