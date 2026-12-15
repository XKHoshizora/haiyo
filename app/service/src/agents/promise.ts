import type { Config } from "../config.ts";
import { askFriendJudge, reserveFriendCalls, type FriendJudgeDeps } from "./friends/judge.ts";

/**
 * The question measured on the three languages (docs/design/2026-12-15-said-it-would.md, unkept_b).
 * Keep the question, criteria, table and state together: a different rendering of an ability, or the
 * model's whole conversation in place of the last message, would no longer be what was measured.
 */
const TOOL: Readonly<Record<string, string>> = { generate_image: "画图", search_web: "联网搜索", search_messages: "查聊天记录", send_file: "写文件并发送", read_file: "读文件", current_time: "看时间" };
const stateOf = (s: { tools: string[]; owner: string; reply: string }) => ({ agent_can: s.tools.map((t) => TOOL[t] ?? t), person_said: s.owner, agent_reply: s.reply, tools_used_in_this_reply: [] });
const unkept = {
  key: "unkept_b", type: "noul", instructions: "Does `agent_reply` say the assistant is going to do, right now, something that needs one of the abilities in `agent_can` — and end without having done it?",
  criteria: { true: "it announces the action as happening now (I'll draw it now, let me look that up, generating…) and stops there", false: "it asks the person something first, answers directly, declines, speaks of later or on request, refers to something already done before, or the action is not among its abilities" },
} as const;

/**
 * Like a reply's guard, count the question on the speaker's owner and the site before sending it.
 * A refused count or a stop while waiting for the day lock leaves the judge alone. Once asked, even a
 * failed call costs that unit. This check can only give the Agent another turn: no answer can veto a post.
 */
export async function unkeptPromise(
  deps: FriendJudgeDeps & { config: Pick<Config, "reply"> },
  ownerId: string,
  state: Parameters<typeof stateOf>[0],
  stop: AbortSignal,
  stopped: () => boolean,
  asked: () => void,
): Promise<boolean> {
  const { unkeptPromise: mode, unkeptPromiseAt: at } = deps.config.reply;
  if (mode === "off" || at === null || stop.aborted || stopped()) return false;
  if (await reserveFriendCalls(deps, ownerId, 1, "guard")) return false;
  if (stop.aborted || stopped()) return false;
  asked();
  const answer = (await askFriendJudge(deps, stateOf(state), [unkept], stop))?.get(unkept.key);
  return mode === "on" && answer?.type === "noul" && answer.p >= at;
}
