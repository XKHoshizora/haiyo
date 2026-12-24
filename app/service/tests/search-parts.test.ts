import { describe, expect, it } from "vitest";
import { bestFirst, filesHolding, holdsNear, holdsSome, holdsWords, partsOf, placeOf, ranking, withOldest } from "../src/messages/search.ts";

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

  // (Forty-eight, not twelve: the subject of a question asked in one sentence stands near its end.)
  it("48 at most, the words before the pairs", () => {
    const run = Array.from({ length: 60 }, (_, i) => String.fromCodePoint(0x4e00 + i)).join("");
    const parts = partsOf(`${run} venue`);
    expect(parts).toHaveLength(48);
    expect(parts.slice(0, 3)).toEqual([...whole(run, "venue"), ...pairs(run.slice(0, 2))]);
  });
});

describe("whether a text holds a word", () => {
  it.each([
    ["AI art", "Train departs at five."],
    ["go live", "Mango delivery delayed."],
    ["go go", "It was long ago."],
    ["art fair", "Party at the affair"],
  ])("Latin letters begin where a word begins, and a short word ends there too: `%s` is not in `%s`", (query, text) => {
    expect(holdsWords(query)([text])).toBe(false);
    expect(holdsNear(query)([text])).toBeNull();
  });

  it.each([
    ["AI art", "Modern art, made by an ai"],
    ["go go", "Let's go"],
    ["robot venue", "Robotics: which venues?"],
    ["8 fri", "Fri. 8pm"],
    ["师傅 水管", "老师傅来修水管了"],
    ["iphone 壳", "我的iPhone保护壳"],
  ])("`%s` is in `%s`", (query, text) => {
    expect(holdsWords(query)([text])).toBe(true);
  });

  it("where it stands is by the same rule, on the text as it is written", () => {
    expect(placeOf("Party art", "ART")).toBe(6);
    expect(placeOf("Party", "art")).toBe(-1);
    expect(placeOf("去İstanbul", "istanbul")).toBe(1);
  });
});

describe("an album's files", () => {
  const named = (...names: string[]) => names.map((name) => ({ id: name, name }));

  it("the one that holds the words as they are written first, then those that hold most of them, equal ones as they were sent", () => {
    expect(filesHolding(named("medical-budget.txt", "spring budget.txt", "a.png"), "spring budget", ["spring", "budget"])).toEqual(["spring budget.txt", "medical-budget.txt"]);
    expect(filesHolding(named("東京.txt", "大阪.txt", "奈良.txt", "京都.txt"), "京都 txt", ["京都", "txt"])).toEqual(["京都.txt", "東京.txt", "大阪.txt", "奈良.txt"]);
    expect(filesHolding(named("departs.txt"), "art ai", ["art", "ai"])).toEqual([]);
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

  /** `texts`, the newest first, as a search for `query` that finds nobody who wrote it so would order them. */
  const near = (query: string, texts: string[]): string[] => {
    const held = holdsNear(query);
    return bestFirst(texts.flatMap((text) => { const now = held([text]); return now ? [{ text, ...now }] : []; })).map((m) => m.text);
  };

  it.each([
    ["你还记得我上次说的滑雪场吗", "滑雪场叫白马八方尾根。", ["理发店", "面包店", "书店", "健身房", "咖啡馆", "电影院", "停车场", "游泳馆"].map((x) => `你还记得我上次说的${x}吗`)],
    ["前に話した美容院の名前は？", "美容院はアオイだよ。", ["映画", "本", "店", "薬", "猫", "宿", "駅", "曲"].map((x) => `前に話した${x}の名前は？`)],
    ["What was the name of my dentist?", "Dentist: Dr. Lin.", ["plumber", "hotel", "teacher", "doctor", "street", "bakery", "gym", "landlord"].map((x) => `What was the name of my ${x}?`)],
  ])("the words of the question itself count for nothing when many a question has them: %s", (query, answer, questions) => {
    expect(near(query, [...questions, answer])[0]).toBe(answer);
  });

  it.each([
    ["你还记得我上个星期跟你说的那家烤鸭店在哪吗", "烤鸭店在前门。"],
    ["この前教えてくれた駅前の美容院の名前は？", "美容院はアオイだよ。"],
    ["Can you remind me what we agreed to pay for our trip to Paris?", "Paris budget: €800."],
  ])("the last words of a long question are looked for too: %s", (query, answer) => {
    expect(near(query, [answer])).toEqual([answer]);
  });

  it("one that holds every word, those of one sign too, before all that hold only some", () => {
    expect(near("周五 8", [...Array.from({ length: 9 }, () => "周五要开会"), "8点，周五见"])[0]).toBe("8点，周五见");
  });

  it("the last place is the oldest's of those that match as well as the best does, when they are more than there are places", () => {
    const list = ["e", "d", "c", "b", "a"];
    expect(withOldest(list, 3, 5)).toEqual(["e", "d", "a"]);
    // (Not one that matches less well, however old; and none is pushed out when there is room, or one place alone.)
    expect(withOldest(list, 3, 4)).toEqual(["e", "d", "b"]);
    expect(withOldest(list, 3, 3)).toEqual(["e", "d", "c"]);
    expect(withOldest(list, 3, 1)).toEqual(["e", "d", "c"]);
    expect(withOldest(list, 9, 5)).toEqual(list);
    expect(withOldest(list, 1, 5)).toEqual(["e"]);
    const held = holdsNear("robotics venue");
    const found = ["no venue", "robotics club", "the venue for robotics", "venue, then robotics"].flatMap((text) => { const now = held([text]); return now ? [{ text, ...now }] : []; });
    const { ordered, alike } = ranking(found)(found);
    expect([ordered.map((m) => m.text), alike]).toEqual([["the venue for robotics", "venue, then robotics", "no venue", "robotics club"], 2]);
  });

  it("nothing found is nothing", () => {
    expect(bestFirst([])).toEqual([]);
    expect(ranking([])([])).toEqual({ ordered: [], alike: 0 });
  });
});
