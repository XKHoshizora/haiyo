// Names in the order a person reads them (src/state/nameOrder.js): by the name shown, as the reader's language collates it — never by
// account name or id — and a group's members as 群资料 lists them (the owner's ruling, 2026-12-16).
import { describe, expect, it } from "vitest";
import { byShownName, collationLanguage, groupMemberOrder, indexLetter } from "../src/state/nameOrder.js";

const person = (id, name, extra = {}) => [id, { id, name, handle: `@${id}`, ...extra }];
const state = (people, agents = {}) => ({ people: Object.fromEntries(people), agents });

describe("the reader's language for ordering names", () => {
  it("is the first Chinese or Japanese language the browser names, else Chinese", () => {
    expect(collationLanguage(["en-US", "ja-JP", "zh-CN"])).toBe("ja-JP");
    expect(collationLanguage(["zh-TW", "en"])).toBe("zh-TW");
    expect(collationLanguage(["en-US", "fr"])).toBe("zh-CN");
    expect(collationLanguage([])).toBe("zh-CN");
  });
});

describe("the letter a name is filed under, for a Chinese reader", () => {
  it("is a Chinese name's pinyin initial, a Latin name's first letter, and 「#」 for anything else", () => {
    const sample = "吴冯郑孙周林司欧艾八曹丁鄂高何江康李马倪潘齐任沈唐王谢杨张";
    expect(Array.from(sample, (ch) => indexLetter(`${ch}某`)).join("")).toBe("WFZSZLSOABCDEGHJKLMNPQRSTWXYZ");
    expect(indexLetter("Ann")).toBe("A");
    expect(indexLetter("zoe")).toBe("Z");
    expect(indexLetter("さくら")).toBe("#");
    expect(indexLetter("7号")).toBe("#");
  });
});

describe("a list sorted by the name shown", () => {
  it("puts Chinese names in pinyin order and Latin names among them, whatever the account names or ids say", () => {
    const s = state([
      person("p1", "赵大川"),
      person("p2", "陈一鸣"),
      person("p3", "Ann"),
      person("p4", "王晓雨"),
      person("p5", "小林"),
      person("p6", "Zoe"),
      person("p7", "褚橙橙"),
    ]);
    // 陈 chen, 褚 chu, 王 wang, 小 xiao, 赵 zhao — Ann among the A's, Zoe among the Z's.
    expect(byShownName(s, ["p1", "p2", "p3", "p4", "p5", "p6", "p7"]).map((id) => s.people[id].name)).toEqual(["Ann", "陈一鸣", "褚橙橙", "王晓雨", "小林", "赵大川", "Zoe"]);
  });

  it("orders numbers in names by their value", () => {
    const s = state([person("a", "小组10"), person("b", "小组2"), person("c", "小组1")]);
    expect(byShownName(s, ["a", "b", "c"]).map((id) => s.people[id].name)).toEqual(["小组1", "小组2", "小组10"]);
  });
});

describe("a group's members", () => {
  const s = state(
    [person("me", "林知夏"), person("cr", "赵大川"), person("p1", "王晓雨"), person("p2", "陈一鸣"), person("p3", "Ann")],
    {
      a1: { id: "a1", name: "小记", ownerId: "me" },
      a2: { id: "a2", name: "阿默", ownerId: "p1" },
      a3: { id: "a3", name: "Bot", ownerId: "p1" },
      a4: { id: "a4", name: "路人助手", ownerId: "gone" },
      a5: { id: "a5", name: "大川的助手", ownerId: "cr" },
    },
  );
  const names = (ids) => ids.map((id) => (s.people[id] ?? s.agents[id]).name);

  it("are me first, then the creator, then the other people by name; each Agent right after its owner; an Agent whose owner is not here last", () => {
    expect(names(groupMemberOrder(s, ["p1", "a4", "a2", "p3", "cr", "a1", "p2", "me", "a3", "a5"], "cr"))).toEqual([
      "林知夏",
      "小记",
      "赵大川",
      "大川的助手",
      "Ann",
      "陈一鸣",
      "王晓雨",
      "阿默",
      "Bot",
      "路人助手",
    ]);
  });

  it("when I made the group I am still first, once", () => {
    expect(names(groupMemberOrder(s, ["p2", "me", "p1"], "me"))).toEqual(["林知夏", "陈一鸣", "王晓雨"]);
  });
});
