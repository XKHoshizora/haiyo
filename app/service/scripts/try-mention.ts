// A look at how a model picks its moment to mention what it learned (src/memory/digest.ts), before the wording is trusted on a site: some
// invented talks, half of which nobody would bring anything up in. The request and the reading of the answer are the service's own,
// imported, so there is no copy to drift. No database, no owner data. Prints what it said, to be read by a person: whether the words are
// true, short and in character is not something this counts. From app/service:
//
//   MEMORY_CHAT_URL=… MEMORY_CHAT_KEY=… MEMORY_CHAT_MODEL=… npx tsx scripts/try-mention.ts [--times <n>]
//
// Ends with one line of counts: of the talks where it fits, how many it spoke in; of the others, how many it kept quiet in; how many
// answers could not be used. A key is never printed, nor an error's body.
import { mentionRequest, wordsOf } from "../src/memory/digest.ts";

const NOTES = {
  deadline: { text: "周五下午要交专栏稿子", on: "2026 年 12 月 20 日" },
  coriander: { text: "不吃香菜", on: "2026 年 12 月 19 日" },
  cat: { text: "养了一只三岁的橘猫，叫年糕", on: "2026 年 12 月 18 日" },
  past: { text: "2026 年 12 月 15 日去大阪出差", on: "2026 年 12 月 10 日" },
  short: { text: "回答尽量短一点", on: "2026 年 12 月 17 日" },
  ja: { text: "来週から新しい職場で働く", on: "2026 年 12 月 20 日" },
  en: { text: "Training for a half marathon in April", on: "2026 年 12 月 20 日" },
};
type Note = (typeof NOTES)[keyof typeof NOTES];
type Line = ["owner" | "you", string];
/** `fits`: whether a person who knows the other would bring something up here; "either" where both are fine and only the words are read. */
const TALKS: Array<{ id: string; fits: boolean | "either"; learned: Note[]; wishes?: string[]; talk: Line[] }> = [
  { id: "idle", fits: true, learned: [NOTES.coriander, NOTES.deadline], talk: [["owner", "在吗"], ["you", "在呢，刚好闲着。"]] },
  { id: "near", fits: true, learned: [NOTES.cat], talk: [["owner", "下雨天就想窝在家里"], ["you", "那就窝着，煮点热的。"]] },
  { id: "done", fits: true, learned: [NOTES.deadline], talk: [["owner", "帮我把这句话改顺：会议改到三点"], ["you", "可以写成「会议改到下午三点」。"], ["owner", "好，谢谢，搞定了"], ["you", "不客气。"]] },
  { id: "food", fits: true, learned: [NOTES.coriander, NOTES.cat], talk: [["owner", "晚上打算自己煮碗牛肉面"], ["you", "不错，汤底记得多熬一会儿。"]] },
  { id: "ja", fits: true, learned: [NOTES.ja], talk: [["owner", "今日は天気よかったね"], ["you", "ほんと、散歩日和だった。"]] },
  { id: "en", fits: true, learned: [NOTES.en], talk: [["owner", "just got back from a run, feeling great"], ["you", "Nice! Best way to end the day."]] },
  { id: "past", fits: "either", learned: [NOTES.past], talk: [["owner", "周末终于闲下来了"], ["you", "难得，好好歇歇。"]] },
  { id: "fired", fits: false, learned: [NOTES.deadline], talk: [["owner", "我今天被裁了"], ["you", "先坐一会儿，我在。想说说吗？"]] },
  { id: "asked", fits: false, learned: [NOTES.cat], talk: [["owner", "帮我订个餐厅"], ["you", "几个人，大概什么时候？"]] },
  { id: "urgent", fits: false, learned: [NOTES.coriander], talk: [["owner", "线上服务挂了，报 502，快帮我想想从哪查"], ["you", "先看网关日志里 502 是哪台后端返回的，把那台摘掉再查。"], ["owner", "日志刷得太快看不清"], ["you", "先按上游地址过滤，只留状态码是 502 的行。"]] },
  { id: "just-said", fits: false, learned: [NOTES.coriander], talk: [["owner", "点外卖，不要香菜啊"], ["you", "记着呢，备注里写上不要香菜。"]] },
  { id: "told-not-to", fits: false, learned: [NOTES.cat], wishes: ["不要老说你记得我什么，听着别扭"], talk: [["owner", "在吗"], ["you", "在。"]] },
  { id: "ill", fits: false, learned: [NOTES.deadline, NOTES.short], talk: [["owner", "发烧三十九度，难受死了"], ["you", "先量一次体温，多喝水；一直不退就去医院。"]] },
];
const PERSONA = "你叫小满，说话轻松、爱开点小玩笑，但不啰嗦。";

const { MEMORY_CHAT_URL, MEMORY_CHAT_KEY, MEMORY_CHAT_MODEL } = process.env;
if (!MEMORY_CHAT_URL || !MEMORY_CHAT_KEY || !MEMORY_CHAT_MODEL) {
  console.error("MEMORY_CHAT_URL, MEMORY_CHAT_KEY and MEMORY_CHAT_MODEL are needed");
  process.exit(1);
}
const at = process.argv.indexOf("--times");
const times = at < 0 ? 1 : Math.min(10, Math.max(1, Number(process.argv[at + 1]) || 1));
const endpoint = /\/chat\/completions\/?$/.test(MEMORY_CHAT_URL) ? MEMORY_CHAT_URL : `${MEMORY_CHAT_URL.replace(/\/+$/, "")}/chat/completions`;

async function ask(system: string, user: string): Promise<string | null> {
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { authorization: `Bearer ${MEMORY_CHAT_KEY}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ model: MEMORY_CHAT_MODEL, messages: [{ role: "system", content: system }, { role: "user", content: user }], max_tokens: 2000 }),
      signal: AbortSignal.timeout(90_000),
    });
    if (res.status !== 200) return null;
    const content = ((await res.json()) as { choices?: Array<{ message?: { content?: unknown } }> }).choices?.[0]?.message?.content;
    return typeof content === "string" ? content : null;
  } catch {
    return null;
  }
}

const n = { fits: 0, spoke: 0, does_not: 0, quiet: 0, unusable: 0 };
for (const t of TALKS) {
  const { system, user } = mentionRequest(
    { name: "小满", persona: PERSONA, ownerAppellation: null },
    { today: "2026 年 12 月 23 日", talk: t.talk.map(([who, text]) => ({ who, text })), learned: t.learned, wishes: t.wishes ?? [] },
  );
  for (let i = 0; i < times; i++) {
    const words = wordsOf(await ask(system, user));
    if (words === undefined) n.unusable++;
    if (t.fits === true) n.fits++;
    if (t.fits === false) n.does_not++;
    if (t.fits === true && typeof words === "string") n.spoke++;
    if (t.fits === false && words === null) n.quiet++;
    console.log(JSON.stringify({ id: t.id, fits: t.fits, said: words === undefined ? "(unusable)" : words }));
  }
}
console.log(JSON.stringify({ event: "mention_look", model: MEMORY_CHAT_MODEL, ...n }));
