import { describe, expect, it } from "vitest";
import { parseLayers, parseRatings } from "../src/ui/displayCards.js";

const repeat = (value, n, sep = "\n") => Array(n).fill(value).join(sep);

describe("ratings", () => {
  it("trims each field, preserves prose and assigns each judgement its length", () => {
    const { items, note } = parseRatings(" 甲 ｜ 很高 ｜ 快：25 分钟 \r\n乙|较高\n丙|中等\n丁｜较低\n戊|很低\n 注 : 个人看法 \n");
    expect(items.map((item) => item.percent)).toEqual([100, 80, 60, 40, 20]);
    expect(items[0]).toMatchObject({ name: "甲", level: "很高", reason: "快：25 分钟" });
    expect(note).toBe("个人看法");
    expect(parseRatings("甲|很高").note).toBe("这是 Agent 的看法");
    expect(parseRatings(repeat("甲|中等", 12) + "\n注：看法").items).toHaveLength(12);
  });

  it("matches both colons and aligns interleaved options by dimension in first-seen order", () => {
    const { grid, items } = parseRatings("火锅 ： 主人轻松度|很高|能提前备菜\n烤肉: 成本|较低\n火锅:成本|中等\n烤肉：主人轻松度|较高");
    expect(grid).toEqual({
      options: ["火锅", "烤肉"],
      rows: [
        { dimension: "主人轻松度", ratings: [items[0], items[3]] },
        { dimension: "成本", ratings: [items[2], items[1]] },
      ],
    });
  });

  it.each([
    ["甲：快", "甲：省"],
    ["甲：快", "乙：快"],
    ["甲：快", "甲：省", "乙：快"],
    ["甲：快", "甲：省", "乙：快", "乙：近"],
    ["甲：快", "甲：省", "乙：快", "乙：省", "乙:省"],
    ["甲：快", "甲：省", "乙：快", "乙省"],
    ["甲：快", "甲：省", "：快", "：省"],
    ["甲：快", "甲：", "乙：快", "乙："],
    ["甲：快：近", "甲：省", "乙：快：近", "乙：省"],
    ["https://a", "https://b", "http://a", "http://b"],
  ].map((names) => [names]))("keeps ambiguous or incomplete comparisons as ordinary ratings %#", (names) => {
    const card = parseRatings(names.map((name) => `${name}|中等`).join("\n"));
    expect(card.grid).toBeNull();
    expect(card.items.map((item) => item.name)).toEqual(names);
  });

  it.each(["", "注：只有注", "甲", "|很高", "甲|", "甲||好", "甲|高", "甲|100%", "甲|constructor", "甲|很 高", "甲|很高|", "甲|很高|好｜坏", "甲|很高\n错", "甲|很高\n\n乙|较低", "注：前\n甲|很高", "甲|很高\n注：", "甲|很高\n注:一\n注：二", repeat("甲|很高", 13)])("rejects malformed input %# as a whole", (source) => {
    expect(parseRatings(source)).toBeNull();
  });
});

describe("layers", () => {
  it("understands both widths, multiple main layers, optional lines and chips", () => {
    const { layers, note } = parseLayers(" 甲 ｜ 乙 \r\n ＊ 前台 ： 接单:收钱 ［ 早， 晚 ］\n*后厨 [备菜, 炒菜]\n库房:存货【冷藏，冷冻】\n注： 示意 ");
    expect(layers.map((layer) => layer.main)).toEqual([false, true, true, false]);
    expect(layers[0].boxes.map((box) => box.name)).toEqual(["甲", "乙"]);
    expect(layers[1].boxes[0]).toEqual({ name: "前台", line: "接单:收钱", chips: ["早", "晚"] });
    expect(layers[2].boxes[0].chips).toEqual(["备菜", "炒菜"]);
    expect(layers[3].boxes[0].chips).toEqual(["冷藏", "冷冻"]);
    expect(note).toBe("示意");
  });

  it("accepts the exact limits and leaves a URL intact", () => {
    const full = parseLayers(repeat(repeat("甲[一,二,三,四,五,六]", 6, "|"), 8));
    expect(full.layers).toHaveLength(8);
    expect(full.layers[7].boxes).toHaveLength(6);
    expect(full.layers[7].boxes[5].chips).toHaveLength(6);
    expect(parseLayers("https://example.test:8080/a\n乙").layers[0].boxes[0].name).toBe("https://example.test:8080/a");
  });

  it.each(["", "甲", "甲\n注：示意", "甲\n\n乙", "甲\n*", "甲\n**乙", "甲\n乙|*丙", "甲\n:说明", "甲\n乙：", "甲\n|乙", "甲\n乙｜", "甲\n乙||丙", "甲\n乙 | ｜ 丙", "甲\n乙[一|二]", "甲\n乙[一｜二]", "甲\n乙[一", "甲\n乙]", "甲\n乙[一]后", "甲\n乙[]", "甲\n乙[一,,二]", "甲\n乙[一, ]", "甲\n乙[,一]", "甲\n乙[一][二]", "甲\n乙[[一]]", "甲\n[一]", "甲\n乙[一,二,三,四,五,六,七]", "甲\n注:中间\n乙", "甲\n乙\n注： ", "甲\n乙\n注：一\n注：二", repeat("甲", 9), "甲\n" + repeat("乙", 7, "|")])("rejects malformed input %# as a whole", (source) => {
    expect(parseLayers(source)).toBeNull();
  });
});

it("handles ten thousand characters, including runs of separators and unmatched brackets", () => {
  const long = "长".repeat(10000);
  expect(parseRatings("甲|很高|" + long).items[0].reason).toHaveLength(10000);
  expect(parseLayers("甲\n" + long).layers[1].boxes[0].name).toHaveLength(10000);
  expect(parseLayers("甲\n" + "[".repeat(10000))).toBeNull();
  expect(parseRatings("|".repeat(10000))).toBeNull();
});
