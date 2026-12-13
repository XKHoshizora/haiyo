import type { Answer } from "../../judge/client.ts";
import { NEW_MARK, NOBODY, PICK, pickQuestion, type JudgeRequest, type Option } from "./candidates.ts";

interface Seat {
  name: string;
  agent: boolean;
  joined: number;
}

/**
 * The last notice of one invitation stands for the whole invitation. At creation the group was empty
 * (from zero). On a pull each new stay begins at or after the seq just before the first arrival. A watcher
 * is not a member. Give the judge and the speaker the same fact, in the system's voice: nobody said it,
 * asked a question or supplied a line for the Agent to repeat.
 */
export function statementOf(members: readonly Seat[], from: number): string {
  const joined = members.filter((m) => m.agent && m.joined >= from).map((m) => m.name);
  const happened = from === 0 ? "这个群刚建好" : `刚加入这个群的 Agent 有${joined.join("、")}`;
  const seats = members.map((m) => `${m.name}（${m.agent ? "Agent" : "真人"}）`);
  return `（系统：${happened}。群成员有${seats.join("、")}。从那以后还没有人说话。）`;
}

/** A notice is a real latest message. It supplies no words to hush anyone or to remember about a person. */
export function noticeRequest(statement: string, options: readonly Option[]): JudgeRequest {
  return { state: `群聊记录：\n${NEW_MARK}${statement}`, questions: [pickQuestion(options)], flaggable: [] };
}

/** A partial choice cannot tell us the best option. Both questions require the same complete distribution;
 * only the ordinary pick offers nobody. Ties between Agents go to the lowest id (the order of optionsFor). */
export function topOption(options: readonly Option[], answer: Answer | undefined, nobody: boolean): { option: Option; p: number } | null {
  if (answer?.type !== "choice") return null;
  const probabilities = answer.probabilities;
  let sum = nobody ? probabilities.get(NOBODY) : 0;
  if (sum === undefined) return null;
  let best: { option: Option; p: number } | null = null;
  for (const option of options) {
    const p = probabilities.get(option.key);
    if (p === undefined) return null;
    sum += p;
    if (best === null || p > best.p) best = { option, p };
  }
  return sum >= 0.9 && sum <= 1.1 ? best : null;
}

/**
 * Only after nobody volunteered at creation, with no person in a speaking seat. This is a different
 * question: which of the maker's able Agents opens? One Choice, highest probability, NO threshold.
 * Do not break a tie by pick order or spend a call on a single possibility. Only when the decision
 * service cannot give us an answer do we use the maker's selection order, preserved by joined_seq.
 */
export async function chooseOpener(
  statement: string,
  options: readonly Option[],
  ask: ((request: JudgeRequest) => Promise<Map<string, Answer> | null>) | null,
): Promise<Option | null> {
  if (options.length < 2) return options[0] ?? null;
  if (ask) {
    const answers = await ask({
      state: `群聊记录：\n${NEW_MARK}${statement}\n下面这几位 AI 助手都属于建群的人。`,
      questions: [{
        key: "open",
        type: "choice",
        instructions: "群刚建好，群成员都是 AI 助手。下面哪一位最适合先开口？",
        options: Object.fromEntries(options.map((o) => [o.key, o.description])),
      }],
      flaggable: [],
    });
    const best = topOption(options, answers?.get("open"), false);
    if (best) return best.option;
  }
  return options.reduce((first, o) => o.joinedSeq < first.joinedSeq ? o : first);
}
