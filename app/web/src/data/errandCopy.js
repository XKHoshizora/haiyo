// What the pages say of errands (托办), in one place: every sentence of the plan's "The web: every screen state, final copy"
// (docs/design/2026-11-28-errands-plan.md). All of it is system UI text, never an Agent's voice: what an Agent says is generated and has
// no fixed text. An Agent is always called by its name; the vault is 「保险箱」. Names come in one object, `{a, b, x, y, yHandle}`: the
// asking owner A, the other owner B, A's Agent X and the Agent asked Y.

/** The line codes of the service (errands/types.ts `LineCode`). */
export const LINE_CODES = Object.freeze([
  "done",
  "withdrawn",
  "ended_self",
  "ended_other",
  "private",
  "expired",
  "declined",
  "needs_approval",
  "unavailable_other",
  "unavailable_self",
  "too_long",
  "said",
  "asks_you",
  // Milestone 2 (plan revision 3, §4).
  "provisional",
  "provisional_b",
  "fuse_turns",
  "fuse_hours",
  "done_b",
  "ended_b",
  "points_self",
  "share_self",
  "privacy_spent",
  "peer_stopped",
  "stopped_b",
  "no_summary",
  "no_summary_b",
  "late_spent",
  // An errand to a person (design 2026-12-04 Revision 2; etp-build-notes N9, N10): P2 has `unreachable`; P3 adds `declined_by_person`,
  // P5 `no_reply` (said here already, task P6).
  "unreachable",
  "declined_by_person",
  "no_reply",
  // One life (design 2026-12-08 §1, §4): a supplement not yet posted when the card closed was removed.
  "supplement_unsent",
  // The back office (migration 118): an operator ended it — to both owners alike.
  "ended_operator",
  // `provisional` / `provisional_b` once that side's summary will not be written: nothing said of a summary.
  "unsettled",
  "unsettled_b",
]);

const unsettled = () => "先谈到这里，还有没定的。";

/** Each line's sentence, as the service stores it (conversations/system.ts `ERRAND_LINES`; tests/errand-copy.test.js compares the two). */
const LINES = Object.freeze({
  done: () => "已办完",
  withdrawn: () => "已撤回，没有发出。",
  ended_self: () => "已结束。",
  ended_other: () => RECEIVED_ENDED_OTHER,
  private: (n) => `没有发出：内容里有保险箱里的事。想让${n.y}知道的话，再跟${n.x}说一次，写明哪些可以说。`,
  expired: () => "等了 3 天没有新的回复，这次已结束。",
  declined: (n) => `发不出去：现在不能和${n.y}往来。`,
  needs_approval: (n) => `没有发出：已向${n.b}申请，同意后再让${n.x}说一次。`,
  unavailable_other: (n) => `${n.y}现在回复不了，这次已结束。`,
  unavailable_self: (n) => `${n.x}现在没法继续，这次已结束。`,
  too_long: (n) => `要转达的话太长，${n.x}没法完整带过去，这次已结束。`,
  said: (n) => `${n.x}补充了一句`,
  asks_you: (n) => waitsText(n),
  provisional: (n) => `先谈到这里，还有没定的，${n.x}在总结里写了。`,
  provisional_b: (n) => `先谈到这里，还有没定的，${n.y}在总结里写了。`,
  fuse_turns: () => "已经来回谈了 20 轮，先停在这里（这是防止谈个没完的上限，平时碰不到）。",
  fuse_hours: () => "已经谈了 3 天，先停在这里（这是防止谈个没完的上限，平时碰不到）。",
  done_b: () => "已谈完",
  ended_b: (n) => `${n.a}结束了这次对话。`,
  points_self: (n) => `${n.x}能用的点数用完了，这次先停在这里。`,
  share_self: (n) => `你今天能用${n.y}的额度用完了，这次先停在这里。`,
  privacy_spent: (n) => `今天的隐私核对次数用完了，${n.x}先不发新内容，这次先停在这里。`,
  peer_stopped: () => "对方现在没法继续，这次先停在这里。",
  stopped_b: (n) => `${n.y}没能继续回复，这次先停在这里。`,
  no_summary: (n) => `对话已结束，今天的额度不够${n.x}写总结了。`,
  no_summary_b: (n) => `对话已结束，今天的额度不够${n.y}写总结了。`,
  late_spent: (n) => `${n.y}那边后来又说了几句，这次不再转述了。`,
  unreachable: (n) => `联系不上${n.y}，这次已结束。`,
  declined_by_person: (n) => `${n.y}没有回答。`,
  no_reply: (n) => `${n.y}还没回复，这次已结束。`,
  supplement_unsent: (n) => `${n.x}还没发出的补充没有发给${n.y}。`,
  ended_operator: () => "这次托办已被管理员结束。",
  unsettled,
  unsettled_b: unsettled,
});
/** What a card says of its end where its line, further down, says how it ended: that it is over, or that its words never left. */
export const ENDED_SHORT = LINES.ended_self();
export const NOT_SENT = "没有发出。";
/** A line whose code this web does not know. */
export const LINE_OTHER = "托办有了新进展";
/** A line's sentence (`code`: a `LineCode`). */
export const lineText = (code, names) => (Object.hasOwn(LINES, code) ? LINES[code](names) : LINE_OTHER);

// ── A's own conversation
/** The errand in one line, where its card is not drawn (the chat list's row): as the service stores it. */
export const errandLead = (n) => `托办：${n.x}去找${n.y}`;
/** The activity line while X is working on an errand (`activity` `ask`). */
export const ACTIVITY_ASK = "正在准备托办…";
/** The card's title. */
export const cardTitle = (n) => (n.yHandle ? `托办 · ${n.b}的${n.y} @${n.yHandle}` : `托办 · ${n.y}`);
/** The card while drafting. */
export const draftingLine = (n) => `${n.x}正在写要说的话…`;
/** Above the opening shown whole, while holding. */
export const openingLead = (n) => `${n.x}要说：`;
/** The card's header (design A, 2026-11-30): to whom it goes, and whose Agent that is (the handle is in `cardTitle`, the card's label). */
export const cardTo = (n) => `发给${n.y}`;
export const cardWhose = (n, mine) => (mine ? "你的 Agent" : n.b ? `${n.b}的 Agent` : "Agent");
/** The card's two counters, as chips (each opens the note list): only when there is something to open. */
export const vaultChipText = (count) => `用到了保险箱里的 ${count} 条`;
export const notesChipText = (count) => `参考了 ${count} 条记忆`;
/** The countdown before the opening is sent. */
export const holdingLine = (seconds) => `${seconds} 秒后发出`;
export const WITHDRAW = "撤回";
/** Beside 撤回 while held: the opening leaves now instead of at the end of the window. */
export const SEND_NOW = "立即发送";
/** Once sent (beside it, `VIEW_THREAD`). */
export const sentLine = (y) => `已发给${y}`;
export const VIEW_THREAD = "查看对话";
export const END = "结束";
/** The note list: its three groups, and what each note offers. */
export const NOTE_GROUPS = Object.freeze({ typed: "你这句话里说到的", vault: "保险箱里的", memory: "记忆" });
export const NEVER_SAY = "以后别说";
export const NOT_THIS_TIME = "这次别说";
export const CHANGED_SINCE = "这条后来改过";
/** The vault card. */
export const VAULT_LEAD = "这些在保险箱里，这次可能用得上：";
export const VAULT_SAY = "说";
export const VAULT_DONT_SAY = "不说";
export const VAULT_SAY_ALL = "都说";
export const VAULT_SAY_NONE = "都不说";
export const vaultAsk = (n) => `要告诉${n.y}吗？不选也会先办着。`;
export const vaultTold = (n) => `已告诉${n.y}`;
export const VAULT_NOT_SAID = "这次不说";
export const VAULT_AFTER_SENT = "这次已经发出，下次会用上。";
export const VAULT_LAPSED = "这次已经结束，不用选了。";
/** A report's label (above X's text, drawn plain). */
export const reportLabel = (n) => `转述 · 和${n.y}的对话 ›`;
/** Shown once, at the first errand. */
export const firstErrandText = (n) => `${n.x}只会说卡片上给你看过的内容；要保密的事，会先问你。`;

// ── B's own conversation with Y
/** The received card once the opening is posted (beside it, `VIEW_THREAD`). */
export const receivedText = (n) => `${receivedWho(n)}${receivedWhy(n)}。${RECEIVED_SAY_THERE}`;
/** The same sentence in the card's three places (design A): the header's two lines and the body line. */
export const receivedWho = (n) => `${n.a}的${n.x}`;
export const receivedWhy = (n) => `替${n.a}来找${n.y}谈一件事`;
export const RECEIVED_SAY_THERE = "你可以直接在那段对话里说。";
export const RECEIVED_DONE = "已谈完";
export const RECEIVED_ENDED_SELF = "已结束。";
export const RECEIVED_ENDED_OTHER = "对方结束了这次对话。";
/** When Y could not answer: the lead, and the cause (`receivedCause`). */
export const receivedStopped = (n) => `${n.y}没能继续回复：`;
const askerLimit = (n) => `${n.a}今天托办能用的份额用完了`;
const CAUSES = Object.freeze({
  asker_share: askerLimit,
  asker_turns: askerLimit,
  others_limit: () => "今天别人能用的额度用完了",
  paused: (n) => `${n.y}已暂停`,
  model: () => "模型用不了",
});
/** The received card's cause (an `EndCause`); null for a cause the card does not name. */
export const receivedCause = (cause, names) => (Object.hasOwn(CAUSES, cause) ? CAUSES[cause](names) : null);
/** Y waits for B (M2; also the line `asks_you`). */
export const waitsText = (n) => `${n.y}说要先问问你。`;
/** Y's end report's source line (M2). */
export const endReportLabel = (n) => `转述 · ${n.a}的${n.x}来谈的事 ›`;

// ── S, for either owner as observer
/** The tag on the list row under the Agent's 参与的会话. */
export const LIST_TAG = "托办";
/** The header: both Agents mine, or two owners. */
export const headerMine = (n) => `这是${n.x}和${n.y}的对话，只有你能看到。`;
export const headerTwoOwners = (n, speaks = true) => `这是${n.x}和${n.b}的${n.y}的对话，${n.b}也能看到。${speaks ? `你发言时，对方会看到你是${n.x}的主人。` : ""}`;
/** The banner: a turn due (the Agent whose turn it is), done (while it listens, then not), ended, idle (M2). */
export const bannerTurn = (name) => `${name}正在回复…`;
export const BANNER_DONE_LISTENING = "已办完。之后在这里说的话，会转告对方的主人。";
export const BANNER_DONE = "已办完。";
export const BANNER_ENDED = "这次已结束。";
/** Beside the sender of a quoted report (a quote of an errand's 转述). */
export const REPORT_QUOTE = "转述";
/** An open thread with no turn due that is not idle: still open, and 结束 is offered. */
export const BANNER_OPEN = "对话进行中。";

// ── An errand to a person (design 2026-12-04 Revision 2). Names: `a` the asking owner A, `x` A's Agent, `y` the friend asked (P),
// `yHandle` P's handle. The question is X's own words, drawn whole as plain text; everything else here is the page's.
/** A's card in A–X for a friend: its label (the handle is not on its face) and the head's second line. */
export const cardTitlePerson = (n) => (n.yHandle ? `托办 · ${n.y} @${n.yHandle}` : `托办 · ${n.y}`);
export const PERSON_WHOSE = "好友";
/** The question card's header, as P reads it in S (R2-10): who asks for whom, and that A sees the conversation. */
export const questionHead = (n) => `${questionLead(n)} · ${questionSees(n)}`;
/** Its two parts, the card head's two lines. */
export const questionLead = (n) => `${n.x}替${n.a}来问`;
export const questionSees = (n) => `${n.a}看得到这里的对话`;
/** The same card as A reads it in S (an observer). */
export const questionHeadOwner = (n) => `${n.x}替你问${n.y}`;
/** While the card is open, how long P can still answer — rounded DOWN (49 hours left: 2 天), never a promise past its end. `ms`: what is left. */
export const answerWithin = (ms) => `${timeLeft(ms)}内可以回答`;
/** The time left of a card, as `answerWithin` and `personOpenLine` say it: 「3 天」「5 小时」「20 分钟」. */
export function timeLeft(ms) {
  const hour = 3600_000;
  // Task R6: days are counted with a slack of one hour before flooring — a fresh card (71 h 59 m left) reads 3 天, 49 h reads 2 天; at most
  // an hour more than is left is ever promised. Hours and minutes floor as before.
  const days = Math.floor((ms + hour) / (24 * hour));
  if (days >= 2) return `${days} 天`;
  if (ms >= hour) return `${Math.floor(ms / hour)} 小时`;
  return `${Math.max(1, Math.floor(ms / 60_000))} 分钟`;
}
/**
 * Task R2 B: A's card to a friend and A's banner in S while P can still answer — the one state, whatever the route judged (`ms`: the time
 * left, null when the card carries none).
 */
export const personOpenLine = (n, ms) => (ms === null ? `${n.y}还可以回复。` : `${n.y}还可以回复，${timeLeft(ms)}内有效。`);
/** A's card to a friend once it closed after an answer (`close` `answered`: its deadline passed after P replied, or a legacy settled card). */
export const PERSON_DONE = LINES.done();
/** One life (§6): A's card to a friend and A's banner when P ended the question after replying (`close` `ended_other`). */
export const personEndedOther = (n) => `${n.y}结束了这次提问。`;
/**
 * One life (§6): what A's card to a friend (`banner` false) and A's banner in S (`banner` true) say once the card is closed — from the
 * wire's `close` alone, never from the lines held: `answered` → 已办完 (the banner's 已办完。); `ended_other` → 「{P} 结束了这次提问。」;
 * a line's code → that line's words; anything else (none yet: the deadline passed before the service closed it) → 这次已结束。
 */
export function personClosedText(close, n, banner = false) {
  if (close === "answered") return banner ? BANNER_DONE : PERSON_DONE;
  if (close === "ended_other") return personEndedOther(n);
  if (typeof close === "string" && close !== "closed" && Object.hasOwn(LINES, close)) return LINES[close](n);
  return BANNER_ENDED;
}
/**
 * P's one-tap way out (R2-9), offered while the card is open: it closes at once, with 撤销 for a few seconds; then A reads 「{P} 没有回答。」
 * (or, when P had replied, 「{P} 结束了这次提问。」 — one life §6).
 */
export const DECLINE = "不回答";
/** The card while that 不回答 can still be taken back, and the way back. */
export const DECLINED_HERE = "已选择不回答";
export const UNDO_DECLINE = "撤销";
/** On an open card whose chip is not on: the chip goes on for it (R2-1). */
export const REPLY_THIS = "回复这个问题";
/** A's card's second line for a friend: the handle in visible text, then 好友. */
export const personWhose = (n) => (n.yHandle ? `@${n.yHandle} · ${PERSON_WHOSE}` : PERSON_WHOSE);
/** A closed card (`close` set, or its time passed: one life §6) and a reply refused `errand_closed` (R2-1). */
export const QUESTION_ENDED = "这个问题已经结束";
/**
 * Where P's box was, once the question that was all P and X had is over (the card says that it is): what to do next where P and A have a chat
 * open to both (发消息 beside it opens it), else why there is nothing to write in. The same where an owner watched an errand that is over (the
 * banner says so): `a` is their own Agent.
 */
export const askedNext = (n) => `想接着聊，可以直接找${n.a}。`;
export const NOTHING_ASKED = (n) => `${n.x}现在没有要问你的。`;
/** The composer's chip while the card is open (R2-1), and its × (by name, for a screen reader). */
export const replyChip = (n) => `回复${n.a}的问题`;
export const replyChipRemove = (n) => `取消回复${n.a}的问题`;
/** 发送 held while the chip is on and files are staged (a reply to the question is text). */
export const REPLY_TEXT_ONLY = "回复问题时只能发文字，附件请去掉上面的回复再发";
/** The same where nothing but the answer can be sent: under files staged before, and when one is pasted or dropped there. */
export const ANSWER_TEXT_ONLY = "这里只能用文字回复，不能带附件";
/** The quiet tag on a message of the thread (`errandReplyOf`): whose question it belongs to; A reads 你的问题. */
export const threadTag = (n) => `${n.a}的问题`;
export const THREAD_TAG_MINE = "你的问题";
/** A's open card to a friend while X's supplement is held (its own preview, R2-6): who will add it, before X's own words. */
export const supplementLead = (n) => `${n.x}要补充：`;

// ── Contacts
export const CONTACTS_SENT_TITLE = "我的 Agent 发出的申请";
/** A row of 「我的 Agent 发出的申请」; one that ran out (`lapsed`, tagged 已过期 beside it) no longer says it waits (re-review M7). */
export const contactRow = (n, lapsed = false) => `${n.x}想和${n.b}的${n.y}对话${lapsed ? "" : " · 等待同意"}`;
export const WITHDRAW_REQUEST = "撤回申请";
