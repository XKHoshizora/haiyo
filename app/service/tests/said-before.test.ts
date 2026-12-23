import { describe, expect, it } from "vitest";
import { saidOnce } from "../src/agents/friends/said-before.ts";

const agent = (text: string) => ({ agent: true, text });
const person = (text: string) => ({ agent: false, text });
const GIFT = "礼物那边还差两件事：每人出多少、谁去买。";

describe("what several Agents of a group said before is not read again under every later line", () => {
  it("leaves out a reminder that stood under two earlier answers, whoever of the Agents says it, in other words too", () => {
    const lines = [
      agent(`可以大家凑钱送一只保温杯。\n\n${GIFT}`),
      person("猫为什么喜欢纸箱？"),
      agent("纸箱小，猫待在里面觉得安全。\n\n礼物那边还差两件事：每人出多少钱、谁去买。"),
      agent("还保暖，猫怕冷。礼物那边还是差两件事，每人出多少、谁去买！"),
      agent(`躲在里面方便偷袭，哈哈。\n\n${GIFT}`),
    ];
    expect(saidOnce(lines)).toEqual([lines[0]!.text, lines[1]!.text, lines[2]!.text, "还保暖，猫怕冷。", "躲在里面方便偷袭，哈哈。"]);
  });

  it("never touches a person's words, and does not count them", () => {
    expect(saidOnce([agent(GIFT), agent(GIFT), person(`好的。${GIFT}`)])[2]).toBe(`好的。${GIFT}`);
    expect(saidOnce([person(GIFT), person(GIFT), agent(`我来买。${GIFT}`)])[2]).toBe(`我来买。${GIFT}`);
  });

  it("leaves a line whole when nothing else would be left of it", () => {
    expect(saidOnce([agent(GIFT), agent(GIFT), agent(GIFT)])).toEqual([GIFT, GIFT, GIFT]);
  });

  it("does not look at short sentences, nor count one line's own repetitions", () => {
    const short = "真好。你们呢？";
    expect(saidOnce([agent(short), agent(short), agent(`${short}我去泡茶。`)])[2]).toBe(`${short}我去泡茶。`);
    expect(saidOnce([agent(GIFT + GIFT), agent(`我来买。${GIFT}`)])[1]).toBe(`我来买。${GIFT}`);
  });

  it("leaves a text whole that is being worked on: a draft, a list, code", () => {
    const draft = "亲爱的小林，祝你生日快乐呀。这一年谢谢你一直照顾大家。我们凑钱挑了一只保温杯。希望你每天都能喝上热水。";
    expect(saidOnce([agent(draft), agent(draft), agent(`改了结尾：${draft}你的朋友们敬上。`)])[2]).toBe(`改了结尾：${draft}你的朋友们敬上。`);
    const list = "- 周六上午十点在车站南口集合\n- 中午在湖边的餐厅吃饭";
    expect(saidOnce([agent(list), agent(list), agent(`${list}\n- 下午四点回来`)])[2]).toBe(`${list}\n- 下午四点回来`);
    const code = "```js\nconst total = prices.reduce((a, b) => a + b, 0);\nconsole.log(total);\n```";
    expect(saidOnce([agent(code), agent(code), agent(`加了一行。\n${code}`)])[2]).toBe(`加了一行。\n${code}`);
  });

  it("does the same in other languages", () => {
    const trip = "The trip still needs a date, a budget and the number of people.";
    expect(saidOnce([agent(`Sure. ${trip}`), agent(`Good idea! ${trip}`), agent(`Try the soup at noon. ${trip}`)])[2]).toBe("Try the soup at noon.");
    const party = "忘年会は人数と予算と日にちがまだです。";
    expect(saidOnce([agent(party), agent(`はい。${party}`), agent(`鍋がいいですね。${party}`)])[2]).toBe("鍋がいいですね。");
  });
});
