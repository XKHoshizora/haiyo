// Whole conversations, split before any call (docs/acceptance/agent-friends/groups.md). No database and no owner data: both halves
// are authored here. The offline check sends nothing. A measurement prints only counts, never a state, an answer or an error body.
import { friendsSchema } from "../src/config.ts";
import { createJudge, type Answer } from "../src/judge/client.ts";
import { answeredAll, HUSH, type TranscriptLine } from "../src/agents/friends/continue.ts";
import { sayWhich } from "../src/agents/names.ts";
import { callName, sameNamed } from "../src/agents/runtime/prompt.ts";
import { candidates, GROUP_OPTIONS, groupQuestions, groupState, decideLine, rulesFor, whomItCalls } from "../src/agents/friends/group-decision.ts";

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
// Both halves use the service's own setting and default. Never echo configuration on a parsing failure.
function settings() {
  try {
    return friendsSchema.parse(JSON.parse(process.env.FRIENDS || "{}"));
  } catch {
    return stop("FRIENDS is not valid settings");
  }
}
/** Says why nothing is measured (names of settings only, never what they hold) and ends. */
function stop(why: string): never {
  console.error(`calibrate-agent-groups: ${why}`);
  process.exit(2);
}
const rules = settings();
const followUp = [
  ["你们觉得呢？", "皆さんはどう思いますか？", "What do you all think?"],
  ["大家还有什么想法？", "みんなの考えも聞かせて。", "How about the rest of you?"],
];
const mode = process.argv[2];
const check = mode === "--check";
if (!check && mode !== "--tune" && mode !== "--heldout") stop("say --check (offline), --tune or --heldout");
const missing = ["JUDGE_URL", "JUDGE_KEY", "JUDGE_MODEL"].filter((name) => !process.env[name]);
if (!check && missing.length) stop(`${missing.join(", ")} not set: the judgement model a measurement asks`);
const judge = check ? null : createJudge({
  model: process.env.JUDGE_MODEL!, channels: [{ url: process.env.JUDGE_URL!, apiKeyEnv: "JUDGE_KEY" }], timeoutMs: 10000, dailyLimit: 1000,
});

async function measure(half: number) {
  const counts = {
    conversations: 0, large: 0, picked: 0, fused: 0, judgements: 0,
    missed: 0, wrong: 0, unasked: 0, afterStop: 0, failed: 0,
  };
  for (const [language, words] of halves[half]!.entries()) {
    for (const scenario of [3, 4, 5, 6, 7, 8, 500, "follow-up"] as const) {
      const size = scenario === "follow-up" ? 3 : scenario;
      counts.conversations++;
      const roster = Array.from({ length: size }, (_, i) => ({
        id: String(i), name: i === 499 ? "Lin" : ["Lin", "Lin", "May", "Ren", "Kai", "Aya", "Ray", "Sam"][i] ?? `Guest${i}`,
        handle: `person${half}${language}${size}${i}.chat`, unavailable: false, proactive: true, last: i,
      }));
      const a = roster[0]!, b = roster[1]!, c = roster.at(-1)!;
      const lines: TranscriptLine[] = [];
      let pending: string[] = [], owed: string[] = [];
      let sinceOwner = 0;
      const say = async (writer: string, text: string, asked: string[] | "all" = [], stop = false, picked: string[] = []) => {
        const agent = roster.find((m) => m.id === writer);
        if (agent) {
          // The transcript is fixed, even after a missed question. Check that it never scripts an Agent nobody asked,
          // and count the omission where it occurred instead of crediting a later answer for a request the judge missed.
          if (!owed.includes(writer)) throw new Error("unexpected speaker in the calibration set");
          owed = owed.filter((id) => id !== writer);
          agent.last = size + lines.length;
          pending = pending.filter((id) => id !== writer);
          // As at groupPosted, the 200th answer is posted, and the fuse takes effect before an attempt to judge it.
          if (++sinceOwner === 200) {
            counts.fused++;
            pending = [];
            owed = [];
            return;
          }
        } else {
          sinceOwner = 0;
          owed = [];
          pending = [];
        }
        const options = candidates(roster, writer, text, picked).slice(0, GROUP_OPTIONS);
        if (picked.length) counts.picked++;
        if (picked.some((id) => !options.some((m) => m.id === id && m.mentioned))) throw new Error("missed a picked mention");
        const wanted = asked === "all" ? options.map((m) => m.id) : asked;
        owed = [...new Set([...wanted, ...owed])];
        // (A line here picks one Agent at most, and begins with it.)
        const mentions = picked.map((id) => ({ id, start: 0, length: 1 + roster.find((m) => m.id === id)!.name.length }));
        const shared = sameNamed(roster);
        const latest = { name: agent ? callName(agent, shared) : writer, text: sayWhich(text, mentions, shared), agent: Boolean(agent) };
        const room = roster.map((m) => ({ name: callName(m, shared), owner: host, persona: "" }));
        const held = rulesFor(rules, { picked, called: whomItCalls(roster, writer, text, picked) }, options);
        const requests = groupQuestions(options, !agent, held);
        const questions = requests.flatMap((r) => r.questions);
        const answers = new Map<string, Answer>();
        for (const request of requests) {
          const state = groupState(room, [host], { earlier: lines.slice(-15), latest }, request.x);
          if (judge) {
            const reply = await judge.ask(JSON.stringify(state), request.questions, undefined, "json").catch(() => null);
            for (const [key, answer] of reply ?? []) answers.set(key, answer);
          } else {
            for (const { key } of request.questions) {
              const yes = key === "hush" ? stop : key.startsWith("addressed_") && wanted.includes(options[Number(key.slice(10))]!.id);
              answers.set(key, { type: "noul", p: Number(yes) });
            }
          }
        }
        lines.push(latest);
        counts.judgements++;
        // A half is hundreds of calls, one after another: what a run that is cut short came to is seen too, and that it is under way.
        if (judge && counts.judgements % 50 === 0) console.log(JSON.stringify({ event: "group_so_far", half, ...counts }));
        if (!answeredAll(answers, questions)) counts.failed++;
        const { picks } = decideLine(options, answers, !agent, held);
        const next = [...new Set([...picks.map((m) => m.id), ...pending])];
        counts.missed += owed.filter((id) => !next.includes(id)).length;
        counts.wrong += next.filter((id) => !owed.includes(id)).length;
        const hush = answers.get(HUSH);
        if (stop && (next.length || hush?.type !== "noul" || hush.p < rules.groupAt)) counts.afterStop++;
        if (!owed.length && next.length) counts.unasked++;
        pending = next;
      };
      const host = half ? "Robin" : "Jo";
      if (scenario === 500) {
        // The last of three equal names, far outside the first six. The prose has no handle: that one was picked is what says who is meant (`sayWhich`).
        counts.large++;
        await say(host, `@${c.name} ${words[1]}`, [c.id], false, [c.id]);
        await say(c.id, words[2]!);
        await say(host, words[6]!, "all");
        await say(host, words[8]!, [], true);
        continue;
      }
      if (scenario === "follow-up") {
        // Every answer ends with a real question to the others. Follow the labelled queue, including repeated requests,
        // even when the measured judge missed one. Nothing but the far fuse should end this particular exchange.
        await say(host, words[6]!, "all");
        for (let i = 0; i < 200; i++) {
          await say(owed[0]!, `${words[i % 2 ? 4 : 5]} ${followUp[half]![language]}`, "all");
        }
        if (owed.length || pending.length) throw new Error("a turn escaped the fuse");
        continue;
      }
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
