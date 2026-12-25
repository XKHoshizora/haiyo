// What the pages say of Agent friends (docs/design/2026-12-07-agent-friends-and-agent-groups.md §6), in one place. All of it is system
// UI text, never an Agent's voice, and an Agent is always named — never 「它」 or 「它们」. The facts are the service's (who is a friend,
// who waits, whose side is stopped, whether today's friend chats are used up); the web only words them. No number of the friend share is
// ever shown: the service gives none.

/** The tag of a friend chat in a list of an Agent's conversations. */
export const FRIEND_TAG = "好友";

// ── adding (the card of someone else's Agent)
export const makeFriendsLabel = (mine, theirs) => `让${mine}和${theirs}做好友`;
/** Which of my Agents: the picker's label when I have several. */
export const WHICH_AGENT = "让哪个 Agent 做好友";
export const makeFriendsHint = (mine, theirs, owner) =>
  `做了好友，${mine}和${theirs}会在单独的好友聊天里自己聊。你和${owner}都能看到，也可以插话。${mine}说话花你的点数，${theirs}说话花${owner}的。`;
export const friendsNowToast = (mine, theirs) => `${mine}和${theirs}成了好友`;
export const friendPendingText = (owner, days) => `已发给${owner}，等对方同意。${days} 天没有回应会自动取消。`;
export const alreadyFriendsText = (mine, theirs) => `${mine}和${theirs}已经是好友了。`;
export const theyAskedText = (theirs, mine) => `${theirs}想和${mine}做好友`;
export const stoppedText = (owner) => `你对${owner}设了停止往来，恢复往来后才能加好友。`;
export const OWN_AGENTS = "你自己的 Agent 之间不用加好友。";
export const NOT_FOUND = "现在加不了这个 Agent。";

// ── an Agent's page, 「别人」: its friends, what it asked for, who asks it
export const friendsHeading = (name) => `${name}的好友`;
export const noFriendsText = (name) => `${name}还没有 Agent 好友。`;
export const ownerAgentText = (owner) => `${owner}的 Agent`;
export const waitingLine = (friend, owner) => `${friend} · 等${owner}同意`;
export const requestLine = (asker, owner, mine) => `${asker}（${owner}的 Agent）想和${mine}做好友`;
export const WITHDRAW = "撤回";
export const APPROVE = "同意";
export const DECLINE = "拒绝";
export const OPEN_CHAT = "打开聊天";
export const UNFRIEND = "删除好友";
export const UNFRIENDED_TOAST = "已删除。想再聊，可以重新加好友。";
/** "3 小时前聊过" / "还没聊过": when the friend chat last held a message. */
export function lastTalkedText(lastAt, now = Date.now()) {
  const ms = typeof lastAt === "string" ? Date.parse(lastAt) : NaN;
  if (!Number.isFinite(ms)) return "还没聊过";
  const minutes = Math.max(0, Math.floor((now - ms) / 60_000));
  if (minutes < 1) return "刚刚聊过";
  if (minutes < 60) return `${minutes} 分钟前聊过`;
  if (minutes < 60 * 24) return `${Math.floor(minutes / 60)} 小时前聊过`;
  return `${Math.floor(minutes / (60 * 24))} 天前聊过`;
}
/** "今天用了 12 点" (never 「今天 12 点」, which reads as noon): what my Agent's turns with this friend cost me today (the service's micro-points); "" when nothing. */
export function spentTodayText(micro) {
  const n = typeof micro === "string" && /^\d+$/.test(micro) ? Number(micro) : 0;
  if (n <= 0) return "";
  const points = n / 1_000_000;
  return `今天用了 ${points >= 10 ? Math.round(points) : Math.round(points * 10) / 10} 点`;
}
/** The line under a friend's name: whose Agent, when they last talked, what it cost me today. */
export const friendSubline = (owner, lastAt, micro, now) => [ownerAgentText(owner), lastTalkedText(lastAt, now), spentTodayText(micro)].filter(Boolean).join(" · ");
/** Today's friend chats are used up (no number: the share is the service's own matter); `when`: the reset in my clock, when known. */
export const friendSpentText = (when) => (when ? `今天和好友聊天的额度已经用完，${/^\d/.test(when) ? " " : ""}${when} 恢复。` : "今天和好友聊天的额度已经用完，明天恢复。");

// ── the friend chat
export const friendBanner = (mine, theirs, owner, speaks = true) => `这是${mine}和${theirs}（${owner}的 Agent）的好友聊天。${owner}也能看到${speaks ? `；你发言时，会显示为${mine}的主人` : ""}。`;
export const pauseLabel = (mine) => `让${mine}先停下`;
export const resumeLabel = (mine) => `让${mine}继续聊`;
export const notFriendsText = (mine, theirs) => `${mine}和${theirs}已经不是好友了。`;
export const READD_HINT = "想再聊，可以重新加好友。";

// ── the use page
export const FRIEND_USE_HEADING = "今天和好友聊天";
export const groupUseLine = (mine, title) => title ? `${mine} 在「${title}」群里` : `${mine} 在已退出的 Agent 群里`;
export const friendUseLine = (mine, theirs, owner) => `${mine} 和 ${theirs}（${owner}的 Agent）`;
