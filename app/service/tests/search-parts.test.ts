import { describe, expect, it } from "vitest";
import { bestFirst, holdsSome, holdsWords, partsOf } from "../src/messages/search.ts";

/** What an Agent's search looks for when nobody wrote the words as it asked for them (src/messages/search.ts), without a database. */

const whole = (...texts: string[]) => texts.map((text) => ({ text, whole: true }));
const pairs = (...texts: string[]) => texts.map((text) => ({ text, whole: false }));

describe("the parts of a query", () => {
  it.each([
    ["Chinese: nobody marks where a word ends, so every two neighbours", "乐乐老师", pairs("乐乐", "乐老", "老师")],
    ["Japanese, kana and Han in one run", "ロボット大会の会場", pairs("ロボ", "ボッ", "ット", "ト大", "大会", "会の", "の会", "会場")],
    ["English: its words", "robotics regional venue", whole("robotics", "regional", "venue")],
    ["mixed: the Han of a word only", "iPhone15手机保护壳 case", [...whole("iPhone15手机保护壳", "case"), ...pairs("手机", "机保", "保护", "护壳")]],
    ["punctuation parts words too, full width as well; one sign alone is none", "乐乐老师，体育馆！（a）b-12～周六", [...whole("乐乐老师", "体育馆", "12", "周六"), ...pairs("乐乐", "乐老", "老师")]],
    ["under four signs a run is a word and nothing more", "保护壳 手机", whole("保护壳", "手机")],
    ["each once, in any case, a word before a pair", "Venue VENUE 老师 venue 乐乐老师", [...whole("Venue", "老师", "乐乐老师"), ...pairs("乐乐", "乐老")]],
    ["one part that is the query itself: nothing more to look for", "饺子馆", []],
    ["the same in English", "robotics", []],
  ])("%s", (_what, query, parts) => {
    expect(partsOf(query)).toEqual(parts);
  });

  it("twelve at most, the words before the pairs", () => {
    const parts = partsOf("一二三四五六七八九十甲乙丙丁戊己 venue");
    expect(parts).toHaveLength(12);
    expect(parts.slice(0, 3)).toEqual([...whole("一二三四五六七八九十甲乙丙丁戊己", "venue"), ...pairs("一二")]);
  });
});

describe("which messages hold enough of them", () => {
  it("two different pairs, or one word of the query; one pair alone is nothing", () => {
    const some = holdsSome(partsOf("乐乐老师"));
    expect(some(["老师说乐乐进步了", null])).toEqual(pairs("乐乐", "老师"));
    expect(some(["老师傅来修水管", null])).toEqual([]);
    expect(some([null, null])).toEqual([]);
    // (Its text and its file's name are one message.)
    expect(some(["老师发的", "乐乐.pdf"])).toEqual(pairs("乐乐", "老师"));
    expect(holdsSome(partsOf("robotics venue"))(["The VENUE is Leeds"])).toEqual(whole("venue"));
  });

  it("every word, for a lookup elsewhere: in any order, in any of a message's texts; without white space as it is written", () => {
    expect(holdsWords("venue robotics")(["Robotics: the venue"])).toBe(true);
    expect(holdsWords("venue robotics")(["Robotics", "venue.pdf"])).toBe(true);
    expect(holdsWords("venue robotics")(["Robotics", null])).toBe(false);
    expect(holdsWords("乐乐老师")(["老师说乐乐进步了"])).toBe(false);
  });
});

describe("the likeliest first", () => {
  const ranked = (query: string, texts: string[]) => {
    const some = holdsSome(partsOf(query));
    return bestFirst(texts.map((text) => ({ text, parts: some([text]) })).filter((m) => m.parts.length > 0));
  };

  it("a rare part before a common one, more parts before fewer, and the newest among equals", () => {
    // Newest first, as they are found.
    const found = ranked("robotics regional venue", ["regional trains", "regional news", "no bus", "a venue", "regional robotics"]);
    expect(found.map((m) => m.text)).toEqual(["regional robotics", "a venue", "regional trains", "regional news"]);
  });

  it("the same parts are the same worth, whatever order they come in", () => {
    expect(ranked("aa bb cc", ["cc aa bb 1", "aa bb cc 2", "bb cc aa 3"]).map((m) => m.text.at(-1))).toEqual(["1", "2", "3"]);
  });

  it("each with its parts the rarest first: the excerpt is cut around that one", () => {
    const [first] = ranked("robotics venue", ["robotics club", "robotics at the venue"]);
    expect(first).toEqual({ text: "robotics at the venue", parts: whole("venue", "robotics") });
  });

  it("nothing found is nothing", () => {
    expect(bestFirst([])).toEqual([]);
  });
});
