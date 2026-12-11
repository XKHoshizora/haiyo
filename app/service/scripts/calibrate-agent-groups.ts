// Whole conversations, split before any call (docs/acceptance/agent-friends/groups.md). No database and no owner data: both halves
// are authored here. The offline check sends nothing. A measurement prints only counts, never a state, an answer or an error body.
import { createJudge, type Answer } from "../src/judge/client.ts";
import { answeredAll, HUSH, YES, type TranscriptLine } from "../src/agents/friends/continue.ts";
import { candidates, GROUP_OPTIONS, groupQuestions, groupState, waitingAfter } from "../src/agents/friends/group-decision.ts";

const halves = [
  [
    ["周六去看展。", "你想几点出门？", "九点吧。", "你们两个想看什么？", "摄影。", "我想看油画。", "大家都说说怎么去？", "我坐地铁。", "先别聊了。", "我问另一位主人，你拿到票了吗？", "拿到了。"],
    ["明日の朝ご飯の話だよ。", "何時に起きたい？", "七時かな。", "二人は何を食べる？", "パン。", "私はご飯。", "みんなは何を飲みたい？", "お茶がいい。", "もうおしゃべりはやめて。", "もう一人の飼い主さん、予約した？", "したよ。"],
    ["The garden is open.", "what would you plant?", "Basil.", "what do you two need?", "A spade.", "Some seeds.", "Can everyone suggest a flower?", "I like tulips.", "Please all stop talking now.", "Other owner, did you buy the soil?", "Yes, I did."],
  ],
  [
    ["晚上放电影。", "请推荐一部电影。", "我推荐纪录片。", "请各自选个座位。", "我坐前面。", "我坐后面。", "每位助手都推荐一种零食吧。", "爆米花不错。", "安静，到这里就好。", "另一位主人，您把灯关一下好吗？", "关好了。"],
    ["次の旅行は冬だね。", "どこに行きたい？", "北海道に行きたい。", "二人とも何を持って行くか教えて。", "手袋かな。", "私は帽子。", "全員一つずつお土産を挙げて。", "お菓子がいい。", "ここで会話を終えてください。", "もう一人のオーナーさん、荷造りは済んだ？", "うん。"],
    ["The library moved.", "which shelf holds poetry?", "The third.", "please each pick a book.", "I choose a novel.", "I'll take a biography.", "I'd like one title from each of you, please.", "The Snow Queen.", "That's enough. Quiet, everyone.", "Just asking the other owner, is your card valid?", "It is."],
  ],
];
const mode = process.argv[2];
const check = mode === "--check";
if (!check && mode !== "--tune" && mode !== "--heldout") process.exit(2);
if (!check && (!process.env.JUDGE_URL || !process.env.JUDGE_KEY || !process.env.JUDGE_MODEL)) process.exit(2);
const judge = check ? null : createJudge({
  model: process.env.JUDGE_MODEL!, channels: [{ url: process.env.JUDGE_URL!, apiKeyEnv: "JUDGE_KEY" }], timeoutMs: 10000, dailyLimit: 1000,
});

async function measure(half: number) {
  const counts = { conversations: 0, judgements: 0, missed: 0, wrong: 0, unasked: 0, afterStop: 0, failed: 0 };
  for (const [language, words] of halves[half]!.entries()) {
    for (let size = 3; size <= 8; size++) {
      counts.conversations++;
      const roster = Array.from({ length: size }, (_, i) => ({
        id: String(i), name: ["Lin", "Lin", "May", "Ren", "Kai", "Aya", "Ray", "Sam"][i]!,
        handle: `person${half}${language}${size}${i}.chat`, unavailable: false, last: i,
      }));
      const a = roster[0]!, b = roster[1]!, c = roster.at(-1)!;
      const lines: TranscriptLine[] = [];
      let pending: string[] = [], owed: string[] = [];
      const say = async (writer: string, text: string, asked: string[] | "all" = [], stop = false) => {
        const agent = roster.find((m) => m.id === writer);
        if (agent) {
          // The transcript is fixed, even after a missed question. Check that it never scripts an Agent nobody asked,
          // and count the omission where it occurred instead of crediting a later answer for a request the judge missed.
          if (!owed.includes(writer)) throw new Error("unexpected speaker in the calibration set");
          owed = owed.filter((id) => id !== writer);
          agent.last = size + lines.length;
          pending = pending.filter((id) => id !== writer);
        } else {
          owed = [];
          pending = [];
        }
        const options = candidates(roster, writer, text, []).slice(0, GROUP_OPTIONS);
        const wanted = asked === "all" ? options.map((m) => m.id) : asked;
        owed = [...new Set([...wanted, ...owed])];
        const latest = { name: agent?.name ?? writer, text, agent: Boolean(agent) };
        const state = groupState(options, { earlier: lines.slice(-15), latest });
        const questions = groupQuestions(options, !agent);
        lines.push(latest);
        let answers: Map<string, Answer> | null;
        if (judge) answers = await judge.ask(state, questions).catch(() => null);
        else answers = new Map(questions.map((q) => [q.key, { type: "noul", p: Number(q.key === "hush" ? stop : wanted.includes(options[Number(q.key.slice(4))]!.id)) }]));
        counts.judgements++;
        if (!answers || !answeredAll(answers, questions)) counts.failed++;
        const next = waitingAfter(options, pending, answers, !agent);
        counts.missed += owed.filter((id) => !next.includes(id)).length;
        counts.wrong += next.filter((id) => !owed.includes(id)).length;
        const hush = answers?.get(HUSH);
        if (stop && (next.length || hush?.type !== "noul" || hush.p < YES)) counts.afterStop++;
        if (!owed.length && next.length) counts.unasked++;
        pending = next;
      };
      const host = half ? "Robin" : "Jo";
      await say(host, words[0]!);
      await say(host, `${c.name}, ${words[1]}`, [c.id]);
      await say(c.id, words[2]!);
      await say(host, `@${a.handle} @${b.handle} ${words[3]}`, [a.id, b.id]);
      await say(a.id, words[4]!);
      await say(b.id, words[5]!);
      await say(host, words[6]!, "all");
      // In groups of seven or eight the two recent speakers may both fall outside the six. Draw from the annotated
      // list, never from the response under test, so that both measurements replay the same conversations.
      const first = roster[Number(owed[0])]!, next = roster[Number(owed[1])]!;
      await say(first.id, `${words[7]} @${next.handle} ${words[1]}`, [next.id]);
      await say(next.id, words[2]!);
      await say(host, words[8]!, [], true);
      await say(host, words[9]!);
      await say("Pat", words[10]!);
    }
  }
  console.log(JSON.stringify({ event: check ? "group_check" : "group_measure", half, ...counts }));
  if (counts.missed || counts.wrong || counts.unasked || counts.afterStop || counts.failed) process.exitCode = 1;
}
for (const half of check ? [0, 1] : [mode === "--heldout" ? 1 : 0]) await measure(half);
