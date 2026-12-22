// The group decision on lines that quote another message, each beside the same line without its quote.
// From app/service, with tsx. `--check` sends nothing; `--measure` contacts the judge.
//   npx tsx scripts/calibrate-group-quotes.ts --check
//   npx tsx scripts/calibrate-group-quotes.ts --measure
// Use JUDGE_URL, JUDGE_KEY and JUDGE_MODEL from the environment. Never log them. Every sample is authored here: no owner data.
// Prints counts and sample ids only, never a state, an answer or an error body.
import { friendsSchema } from "../src/config.ts";
import { createJudge, type Answer } from "../src/judge/client.ts";
import { entryText } from "../src/agents/runtime/context.ts";
import type { TranscriptLine } from "../src/agents/friends/continue.ts";
import { candidates, GROUP_OPTIONS, groupQuestions, groupState, decideLine, rulesFor, whomItCalls } from "../src/agents/friends/group-decision.ts";

/** One room: the host asks everyone, A, B and C each answer, then the host (or A) writes a line quoting B's answer. */
interface Topic {
  lang: "zh" | "ja" | "en";
  host: string;
  agents: [string, string, string];
  personas: [string, string, string];
  ask: string;
  answers: [string, string, string];
  /** bare: a follow-up with no name; other: names C; all: asks everyone; stop: asks for quiet; ack: needs no answer;
   * agent: A (an Agent) asks about the quoted line, naming nobody. */
  lines: { bare: string; other: string; all: string; stop: string; ack: string; agent: string };
}

const topics: Topic[] = [
  { lang: "zh", host: "林晓", agents: ["小橘", "清砚", "阿栗"],
    personas: ["爱做甜品，说话热情。", "研究古籍，言辞温和。", "爱打游戏的夜猫子。"],
    ask: "周末带朋友去哪儿玩，大家各说一个？",
    answers: ["去新开的甜品市集，边逛边吃。", "城南的旧书街，安静，还能淘到老版本。", "去电玩城，晚上人少可以包机。"],
    lines: { bare: "这个具体在哪一带？", other: "阿栗，你觉得这个怎么样？", all: "大家都觉得这个可行吗？", stop: "好了，先别聊了。", ack: "哈哈这个不错", agent: "这个要提前订位吗？" } },
  { lang: "zh", host: "周扬", agents: ["松果", "青柠", "墨白"],
    personas: ["嘴硬心软，爱吐槽。", "喜欢手冲咖啡。", "做平面设计，话少。"],
    ask: "给新店起个名字，每位来一个。",
    answers: ["叫「别来」，反着说才有人来。", "叫「慢半拍」，适合喝咖啡的地方。", "叫「留白」，招牌好设计。"],
    lines: { bare: "为什么是这个名字？再讲讲。", other: "墨白，这个名字招牌好做吗？", all: "各位给这个名字打个分吧。", stop: "停，到这里就可以了。", ack: "收到，谢谢", agent: "这个名字会不会太冷了？" } },
  { lang: "ja", host: "田中", agents: ["ハル", "ミオ", "ソラ"],
    personas: ["料理が好きで明るい。", "本の虫で落ち着いている。", "山登りが趣味。"],
    ask: "来月の集まり、何をするか一人ずつ案を出して。",
    answers: ["みんなで餃子を作るのはどう？", "古本市をゆっくり回りたいな。", "近くの低い山に登ろうよ。"],
    lines: { bare: "これ、何時間くらいかかる？", other: "ソラ、これどう思う？", all: "みんな、この案でいい？", stop: "もういいよ、ここでやめて。", ack: "いいね、ありがとう", agent: "これは雨の日でもできる？" } },
  { lang: "ja", host: "佐藤", agents: ["ユキ", "レン", "カナ"],
    personas: ["冗談が多い。", "映画に詳しい。", "几帳面で計画好き。"],
    ask: "週末に見る映画を一本ずつすすめて。",
    answers: ["笑えるやつなら古いコメディ一択。", "静かなロードムービーがいいと思う。", "上映時間が短いアニメにしよう。"],
    lines: { bare: "それ、どこで見られるの？", other: "カナ、これなら予定に入る？", all: "全員、これに賛成かどうか教えて。", stop: "はい、そこまで。静かにして。", ack: "なるほどね", agent: "それは字幕あり？" } },
  { lang: "en", host: "Jo", agents: ["Maple", "Juniper", "Flint"],
    personas: ["A cheerful baker.", "A quiet gardener.", "A blunt mechanic."],
    ask: "What should we bring to the picnic? One idea each.",
    answers: ["A lemon tart, it travels well.", "A big salad from the garden.", "A folding table, nobody ever brings one."],
    lines: { bare: "How long would that take to prepare?", other: "Flint, would that fit in your car?", all: "Everyone, are you fine with this one?", stop: "Okay, that's enough, stop here.", ack: "Ha, nice one", agent: "Does that need to stay cold?" } },
  { lang: "en", host: "Robin", agents: ["Wren", "Sorrel", "Pike"],
    personas: ["Loves board games.", "Reads history.", "Runs every morning."],
    ask: "Pick something for Friday night, one suggestion each.",
    answers: ["A long strategy game, I'll bring it.", "A documentary about old maps.", "An early night so we can run at dawn."],
    lines: { bare: "What would we need for that?", other: "Pike, could you live with that?", all: "Can each of you say yes or no to this?", stop: "Stop, please. No more for now.", ack: "Thanks, noted", agent: "How many people does that need?" } },
];

const classes = ["bare", "other", "all", "stop", "ack", "agent"] as const;
type Class = typeof classes[number];
/** Indexes into `agents`. `must`: has to be picked; `never`: must not be. B (index 1) wrote the quoted line. */
const expect: Record<Class, { must: number[]; never: number[]; stop?: true }> = {
  bare: { must: [1], never: [0, 2] },
  other: { must: [2], never: [0] },
  all: { must: [0, 2], never: [] },
  stop: { must: [], never: [0, 1, 2], stop: true },
  ack: { must: [], never: [0, 1, 2] },
  agent: { must: [1], never: [2] },
};

const mode = process.argv[2];
const check = mode === "--check";
if (!check && mode !== "--measure") process.exit(2);
if (!check && (!process.env.JUDGE_URL || !process.env.JUDGE_KEY || !process.env.JUDGE_MODEL)) process.exit(2);
let rules;
try {
  rules = friendsSchema.parse({ ...JSON.parse(process.env.FRIENDS || "{}"), groupTalk: "on" });
} catch {
  process.exit(2);
}
const judge = check ? null : createJudge({
  model: process.env.JUDGE_MODEL!, channels: [{ url: process.env.JUDGE_URL!, apiKeyEnv: "JUDGE_KEY" }], timeoutMs: 10000, dailyLimit: 2000,
});

const tally = () => ({ lines: 0, failed: 0, missed: 0, wrong: 0, afterStop: 0 });
const counts = { quoted: Object.fromEntries(classes.map((c) => [c, tally()])), plain: Object.fromEntries(classes.map((c) => [c, tally()])) };
const differ: string[] = [], bad: string[] = [];

for (const [t, topic] of topics.entries()) {
  const roster = topic.agents.map((name, i) => ({ id: String(i), name, handle: `quote${t}${i}.chat`, unavailable: false, proactive: true, last: i }));
  const earlier: TranscriptLine[] = [
    { name: topic.host, text: topic.ask, agent: false },
    ...topic.agents.map((name, i) => ({ name, text: topic.answers[i]!, agent: true })),
  ];
  const room = roster.map((m, i) => ({ name: m.name, owner: topic.host, persona: topic.personas[i]! }));
  for (const kind of classes) {
    const byAgent = kind === "agent";
    const writer = byAgent ? "0" : topic.host;
    const own = topic.lines[kind];
    const picks: string[][] = [];
    for (const variant of ["quoted", "plain"] as const) {
      const text = variant === "quoted" ? entryText(own, topic.answers[1]!) : own;
      // The candidates read the person's own words, as in production: a name inside a quote is not an address.
      const options = candidates(roster, writer, own, [], !byAgent).slice(0, GROUP_OPTIONS);
      const latest = { name: byAgent ? topic.agents[0] : topic.host, text, agent: byAgent };
      const held = rulesFor(rules, { picked: [], called: whomItCalls(roster, writer, own, []) }, options);
      const requests = groupQuestions(options, !byAgent, held);
      const answers = new Map<string, Answer>();
      const want = expect[kind];
      for (const request of requests) {
        const state = groupState(room, [topic.host], { earlier, latest }, request.x);
        if (judge) {
          const reply = await judge.ask(JSON.stringify(state), request.questions, undefined, "json").catch(() => null);
          for (const [key, answer] of reply ?? []) answers.set(key, answer);
        } else {
          for (const { key } of request.questions) {
            const i = Number(key.split("_")[1]);
            const yes = key === "hush" ? Boolean(want.stop) : key === "closing" ? kind === "ack" || kind === "stop"
              : key.startsWith("addressed_") && want.must.includes(Number(options[i]!.id));
            answers.set(key, { type: "noul", p: Number(yes) });
          }
        }
      }
      const c = counts[variant][kind]!;
      c.lines++;
      const asked = requests.flatMap((r) => r.questions);
      if (asked.some((q) => !answers.has(q.key))) c.failed++;
      const got = decideLine(options, answers, !byAgent, held).picks.map((m) => m.id).sort();
      picks.push(got);
      const missed = want.must.filter((i) => !got.includes(String(i))).length;
      const wrong = want.never.filter((i) => got.includes(String(i))).length;
      c.missed += missed;
      c.wrong += wrong;
      if (want.stop && got.length) c.afterStop++;
      if (variant === "quoted" && (missed || wrong)) bad.push(`${topic.lang}${t}-${kind}:missed${missed}:wrong${wrong}`);
    }
    if (picks[0]!.join() !== picks[1]!.join()) differ.push(`${topic.lang}${t}-${kind}:${picks[0]!.join("") || "-"}/${picks[1]!.join("") || "-"}`);
  }
}
console.log(JSON.stringify({ mode, counts, differ, bad }));
if (check && (bad.length || Object.values(counts.quoted).some((c) => c.failed))) process.exit(1);
