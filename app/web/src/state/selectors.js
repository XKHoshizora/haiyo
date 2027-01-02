import { displayFences, displayPreview } from "../../../shared/display-fences.mjs";
import { isPast } from "../data/deadline.js";
import { ME } from "../data/identities.js";
import { keptDrafts } from "../data/model.js";
import { previewOfMarkdown } from "../ui/markdownPreview.js";
import { drawnText } from "../ui/drawnText.js";
import { accountHold, PROPOSAL_ONLY, withForwardLabel, withPictureLabel } from "../data/viewmodel.js";
import { agentContactsOf, blockedHere, directConvWith, errandBanner, errandOver, friendChatOf, incomingRequests, isObserved, pictureConv, socialEnds } from "./social.js";
import { notFriendsText, READD_HINT } from "../data/friendCopy.js";
import { ownName, remarkOf, shownName } from "../data/remarks.js";
import { QUESTION_ENDED } from "../data/errandCopy.js";
import { noticeWords } from "./notices.js";

export const entity = (state, id) => state.people[id] || state.agents[id] || null;
/** Any Agent: mine, or someone else's in a group I am in. */
export const isAgent = (state, id) => Boolean(state.agents[id]);

/** One of my own Agents (never someone else's). */
export const isMyAgent = (state, id) => Boolean(state.agents[id]?.mine);
/** An Agent's owner ("me" for mine; null when nobody said), anyone else themselves. Unknown by name: nameOf says 未知. */
export const ownerOf = (state, id) => (state.agents[id] ? state.agents[id].ownerId ?? null : id);

const createdAtOf = (agent) => {
  const ms = Date.parse(agent.createdAt ?? "");
  return Number.isFinite(ms) ? ms : Number.MAX_SAFE_INTEGER;
};

/** My Agents (only mine: someone else's in a group never), in the list's order: oldest first, the deleted ones last. */
export function myAgents(state) {
  return Object.values(state.agents)
    .filter((a) => a.mine)
    .sort((a, b) => Number(a.deleted) - Number(b.deleted) || createdAtOf(a) - createdAtOf(b));
}

/**
 * The revision of an Agent's look (形象) I may see now, 0 for none: what the data layer last heard (`lookRevisions`), else `said` — the
 * answer in a page's hand that named it (a search's card), absent as 0.
 */
export function lookRevisionFor(state, agentId, said = 0) {
  const held = state.lookRevisions?.[agentId];
  const value = held === undefined ? said : held;
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export const nameOf = (state, id) => entity(state, id)?.name || "未知";
/**
 * The own name of `p` — a card or a row the service answered ({id, displayName}) and a page keeps —, the newest word on it: as the store holds
 * them when it does (a rename's push reaches it, and so does every answer that names them: data/order.js `holdNames`), else as `p` says.
 */
export const ownNameOf = (state, p) => entity(state, p?.id)?.displayName || p?.displayName || entity(state, p?.id)?.name || "";
/** The account name of such a `p`, with its @, the newest word on it too. */
export const accountOf = (state, p) => entity(state, p.id)?.handle || `@${p.handle}`;
/** My 备注名 for such a `p` (`remark?`), the newest word on it too: as the store holds them, else as I set it since `p` was answered, else as `p` says; null: none. */
export const remarkFor = (state, p) => {
  const held = entity(state, p?.id);
  if (held) return remarkOf(held);
  const set = state.remarks?.[p?.id];
  return set === undefined ? remarkOf(p) : set;
};
/** The name I am shown for such a `p`: my 备注名 for them (`remarkFor`), else their own (`ownNameOf`). */
export const shownNameOf = (state, p) => (p ? (remarkFor(state, p) ?? ownNameOf(state, p)) : "");
/** The name I am shown for the owner of `agent`, an Agent's card or row as the service answered it (`ownerId`, `ownerName`); "" when nothing says one. */
export const ownerNameOf = (state, agent) => shownNameOf(state, { id: agent.ownerId ?? state.agents[agent.id]?.ownerId, displayName: agent.ownerName });
/** What stands for an erased account, and after the name of somebody who has left, in what a card says (app/service/src/messages/polls.ts). */
const ERASED = "已注销用户", LEFT = "（已退群）";
/** Whom a card names by `id`, as this page holds them; and whether their account is erased, as the card (`said`) or this page knows: either may be the older. */
const heldBy = (state, id) => entity(state, id === state.account?.id ? ME : id);
const isErased = (p, said) => said === ERASED || p?.erased === true;
/** The name I am shown now for principal `id`, whom a card called `said` as it was read. */
export function calledNow(state, id, said) {
  const p = heldBy(state, id);
  return isErased(p, said) ? ERASED : p?.name ?? said;
}
/**
 * A poll's `voters` ({id, name}: `name` what they were called as the card was read, never by my 备注名) with the name I am shown for each now. What the
 * card says behind a name stays: who left the group, and the account name where two are called alike — also two whom I am shown alike only
 * now. One this page does not hold stays as the card says; an erased account has no name left. `named`: `ownName` for words that leave my screen.
 */
export function votersNow(state, voters, named = shownName) {
  const held = voters.map((v) => heldBy(state, v.id));
  const erased = voters.map((v, i) => isErased(held[i], v.name));
  const names = held.map((p, i) => (p && !erased[i] ? named(p) : null));
  return voters.map((v, i) => {
    if (erased[i]) return { ...v, name: ERASED };
    if (names[i] === null) return v;
    const { handle } = held[i];
    const alike = names.filter((name) => name === names[i]).length > 1 || ((named === ownName || !remarkOf(held[i])) && v.name.includes(` ${handle}`));
    return { ...v, name: `${names[i]}${alike ? ` ${handle}` : ""}${v.name.endsWith(LEFT) ? LEFT : ""}` };
  });
}
// A message's sender (or a quote's) whom nobody has named here: they left before this client saw them.
export const senderName = (state, id) => entity(state, id)?.name || "已退出的成员";
export const TYPE_LABEL = { human: "私聊", agent: "私聊", group: "群聊", social: "Agent 对话" };

export function otherMember(conv) {
  return conv.members.find((id) => id !== ME);
}

export function convTitle(state, conv) {
  if (conv.title) return conv.title;
  // A social conversation: the Agent I talk to (a visitor's), or the two ends I watch (an observing owner's).
  if (conv.type === "social") {
    const { agentId, otherId } = socialEnds(state, conv);
    if (conv.myRole === "observer") return `${nameOf(state, agentId)}和${nameOf(state, otherId)}`;
    return nameOf(state, agentId ?? otherId);
  }
  return nameOf(state, otherMember(conv));
}

/**
 * The account names that tell my chats apart where their names do not (several friends may bear one): `{conversationId: "@account"}`, for
 * each chat with one person or Agent whose name another chat of mine (of `among`) is shown by too. A search's rows say it under the name.
 */
export function accountNames(state, among = listedConvs(state)) {
  const convs = among.map((conv) => pictureConv(state, conv));
  const times = {};
  for (const conv of convs) times[convTitle(state, conv)] = (times[convTitle(state, conv)] ?? 0) + 1;
  const alike = convs.filter((conv) => conv.type !== "group" && times[convTitle(state, conv)] > 1);
  return Object.fromEntries(alike.map((conv) => [conv.id, entity(state, otherMember(conv))?.handle]));
}

/**
 * What I typed in each chat and have not sent (its composer's draft, and the words put back for a composer not opened since), on one line as
 * it is drawn: `{conversationId: text}`, only where there are words. It is on this device alone.
 */
export function draftLines(state) {
  const lines = {};
  for (const [id, draft] of Object.entries(keptDrafts(state))) {
    const line = drawnTextOf(state, { ...(typeof draft === "string" ? { text: draft } : draft), from: ME }).trim();
    if (line) lines[id] = line;
  }
  return lines;
}

const unsentMessages = (state) => Object.values(state.convs).flatMap((c) => c.messages.filter((m) => m.seq === null && Boolean(m.clientTxn)));
/** Whether a file of mine is not sent, in whatever chat: added to a composer, or of a message still on its way or not delivered. */
export const hasUnsentFiles = (state) =>
  Object.values(state.staged ?? {}).some((s) => s.count > 0) || unsentMessages(state).some((m) => Boolean(m.attachment || m.attachments));
/**
 * Whether anything I wrote is not sent: words in a composer, a file added to one, a message still on its way or not delivered. It is on this
 * device alone, and goes with a sign-out.
 */
export const hasUnsent = (state) => Object.keys(draftLines(state)).length > 0 || hasUnsentFiles(state) || unsentMessages(state).length > 0;

/** The chat header's line: an Agent conversation says what it is; any other has none (null). */
export function convSubtitle(state, conv) {
  // (A deleted Agent's line says what the conversation is now — read only — and no model: it can no longer reply, so its model is of no use there.)
  if (conv.type === "agent") return agentDeleted(state, conv) ? "你的 Agent · 已删除，只能查看" : "你的 Agent · 专属会话";
  if (conv.social?.kind === "group" && conv.type !== "group") {
    const agents = conv.social.agents.length;
    const people = conv.members.length - agents;
    return `${people > 0 ? `${people} 人 · ` : ""}${agents} 位 Agent`;
  }
  if (conv.type === "social") return conv.myRole === "observer" ? "旁观的对话" : "Agent 对话";
  // (Nobody is labelled a person: a direct chat has no line, a group has its counts, `groupCounts`.)
  return null;
}

/** A group's people and Agents, counted for the header (`HeadCounts`): `{people, agents}`; null for any other conversation. */
export function groupCounts(state, conv) {
  if (conv.type !== "group") return null;
  const agents = conv.members.filter((id) => isAgent(state, id)).length;
  return { people: conv.members.length - agents, agents };
}

/** A deleted Agent's conversation: read only, said in the frozen-conversation style. */
export const AGENT_DELETED_TEXT = "这个 Agent 已删除，聊天记录仍可查看。";

/** Whether the Agent of an Agent conversation is deleted (by its record, the conversation's flags or the service's hold). */
export const agentDeleted = (state, conv) =>
  conv.type === "agent" && Boolean(conv.hold?.kind === "agentDeleted" || conv.agent?.deleted || state.agents[conv.agentId]?.deleted);

// null when publishing is allowed, otherwise the user-facing reason (the service's verdict, see viewmodel.js `hold`).
// A deleted Agent's conversation reads as such as soon as anything here knows it (its record may arrive first).
export function publishBlock(state, conv) {
  // A social conversation says why it cannot be written in by the reason the service gave, once (the shared `hold` is for the others).
  if (conv.type === "social") return socialBlock(state, conv);
  if (agentDeleted(state, conv)) return { kind: "agentDeleted", reason: "agent_deleted", text: AGENT_DELETED_TEXT, pending: [], canRestore: false };
  return conv.hold ?? null;
}

/** My own chat with the person or the Agent of mine `id`, where I can write to them now; else null (no friend of mine any more, one I blocked, an Agent deleted, nobody). */
export function openChatWith(state, id) {
  const chat = id ? directConvWith(state, id) ?? Object.values(state.convs).find((c) => c.type === "agent" && c.agentId === id) : null;
  return chat && publishBlock(state, chat) === null ? chat : null;
}

/** Who an id means in text the wire gives (a message, a quote, a whisper hit: ids as the service sends them, mine included): the entity, as the page knows it. */
const knownByWire = (state) => (id) => entity(state, id === state.account?.id ? ME : id);

/** Whether an Agent wrote the words of `msg`, which are then drawn as an Agent's: it sent them, or they say so themselves (`agentText`: what somebody forwarded of an Agent's). */
export const saidByAgent = (state, msg) => msg.agentText === true || (msg.from !== ME && isAgent(state, msg.from));

/**
 * A message's words in the form they are drawn (ui/drawnText.js): the one function of the quote under a reply, the reply chip, the chat
 * list's line and a whisper's hit — what is drawn on MY screen, a mention by my 备注名 for them. `msg`: `{text, mentions, from}` (a quote's
 * own `from` is the sender too); a text that is not a message (a hit, what a model found) has no `from` and sets `agentText: true` to be
 * drawn as an Agent's is.
 */
export const drawnTextOf = (state, msg) =>
  displayPreview(drawnText({ text: msg.text, mentions: msg.mentions, fromAgent: saidByAgent(state, msg), known: knownByWire(state) })).text;

/**
 * A message's words as they leave my screen (复制: they may be pasted where others read them): `drawnTextOf`, but display fences in full and a mention by the name
 * everyone else reads — their own (`displayName`), never my 备注名 for them.
 */
export const copiedTextOf = (state, msg) => {
  const known = knownByWire(state);
  // A mention in a display fence is literal source, just as it is in the bubble.
  let mentions = msg.mentions;
  if (Array.isArray(mentions) && mentions.length) {
    for (const { start, end } of displayFences(msg.text)) {
      mentions = mentions.filter((m) => m && (m.start + m.length <= start || m.start >= end));
    }
  }
  return drawnText({
    text: msg.text,
    mentions,
    fromAgent: saidByAgent(state, msg),
    known: (id) => {
      const who = known(id);
      return who ? { displayName: ownName(who), name: ownName(who) } : null;
    },
  });
};

/** Whether message `seq` of a conversation is out of my sight: taken back, removed, cleared by me, or the conversation is not mine any more. */
export function messageGone(state, conversationId, seq) {
  const conv = state.convs[conversationId];
  if (!conv || seq <= conv.clearedSeq || state.recalls?.[conversationId]?.has(seq)) return true;
  return Boolean([...conv.messages, ...(conv.window?.messages ?? [])].find((m) => m.seq === seq)?.removed);
}

/** An album's label in a one-line preview: 「[3 张图片]」 (all pictures), 「[3 个文件]」 (none), 「[3 个附件]」 (both). */
export function albumLabel(files) {
  const images = files.filter((f) => f.inline).length;
  if (images === files.length) return `[${files.length} 张图片]`;
  return images === 0 ? `[${files.length} 个文件]` : `[${files.length} 个附件]`;
}

/**
 * The chat list's one line for a conversation: draw the very message that gave the row its time and place (data/viewmodel.js).
 * An Agent's text is Markdown: its markers are taken out (ui/markdownPreview.js). A person's text is shown as written.
 */
export function lastPreview(state, conv) {
  const last = conv.rowMessage;
  // (Cleared and nothing said since: an empty line, as high as one with words.)
  if (!last) return conv.clearedSeq ? "\u00a0" : "暂无消息";
  if (last.recalled) return last.text;
  // (Its words as drawn, a mention as @name; an Agent's text is Markdown: its markers are taken out too. A notice: what the chat says of it.)
  const drawn = last.kind === "system" ? noticeWords(state, conv, last) : typeof last.text === "string" ? drawnTextOf(state, last) : last.text;
  let body = last.kind !== "system" && saidByAgent(state, last) && typeof drawn === "string" ? previewOfMarkdown(drawn) : drawn;
  if (last.kind === "image") body = "[图片]";
  if (last.kind === "file") body = "[文件]";
  // Several files in one message: how many and of what kind, then its caption (as drawn: a mention is @name).
  if (last.kind === "album") body = `${albumLabel(last.attachments)}${last.caption ? drawnTextOf(state, { ...last, text: last.caption }) : ""}`;
  // An Agent's reply that carries a picture: 「[图片] {its words}」, the picture alone 「[图片]」 (the push's line says the same).
  if (last.kind === "text" && last.picture) body = withPictureLabel(body);
  // An Agent's reply that is only the files it wrote (`files`) has no words of its own: 「[文件]」, as a file's line.
  if (last.kind === "text" && last.files && !body) body = "[文件]";
  // A reply that is only a persona proposal has no text of its own.
  if (last.kind === "text" && last.proposal && !body) body = PROPOSAL_ONLY;
  if (last.card?.preview) body = last.card.preview;
  // Forwarded from another chat, whatever it is: 「[转发] …」 (a record's line is its own text).
  if (last.forwarded) body = withForwardLabel(body);
  const group = conv.type === "group" || conv.type === "social";
  if (group && last.from === ME) return `你：${body}`;
  if (group && last.from) return `${senderName(state, last.from)}：${body}`;
  return body;
}

/**
 * A conversation that asks for no attention: one that can no longer receive messages — a deleted Agent's (its history stays readable). Read from
 * the conversation's own sync entry (`agent.deleted`, or the hold the service sends), never from the Agent's record, which arrives later: the display and the
 * tab bar's number are the same at first paint and after the Agents load. (A reply that arrived just before the deletion is no longer signalled in the list
 * or the number; it still reads as new inside the chat. Said to the owner in the lane report.)
 */
export const quiet = (state, conv) => conv.type === "agent" && (conv.hold?.kind === "agentDeleted" || conv.agent?.deleted === true);

/** Whether the Agent of my own chat with it is paused: its record says so once it is read, until then the conversation's entry. */
export const agentPaused = (state, conv) => conv.type === "agent" && Boolean((state.agents[conv.agentId] ?? conv.agent)?.paused);

/** An owner can watch either kind of group. Pair observers still have their inside count, but no row here and no contribution to the icon. */
const asksForMe = (state, conv) => Boolean(conv) && conv.myRole !== "observer" && !quiet(state, conv);

/** One rule for a row's number, the unread filter and the tab. A chat I marked unread by hand (标为未读) reads as one with an unread message,
 * whatever my seat in it. */
export const listUnread = (state, conv) => Math.max(asksForMe(state, conv) ? conv.unread || 0 : 0, conv?.marked ? 1 : 0);

export function unreadTotal(state) {
  return state.order.reduce((n, id) => {
    const conv = state.convs[id];
    // (Off my list, 不显示该聊天: a number nobody could find the chat of.)
    if (!conv || conv.offList) return n;
    // The unread filter still finds the row with a dot. Only the tab and the icon count calls alone.
    if (conv.muted) return n + (asksForMe(state, conv) ? conv.unreadMentions ?? 0 : 0);
    return n + listUnread(state, conv);
  }, 0);
}

/**
 * What waits for my answer in 通讯录's number: the friend requests sent to me, and the requests waiting on my own Agents (none while the
 * site's Agent social switch is off: `agentContactsOf`). Requests I sent are not mine to answer. One whose deadline has passed is not counted
 * (data/deadline.js `isPast`, the rule of its 已过期 too): there is nothing in it to answer any more.
 */
export function waitingForMe(state, now = Date.now()) {
  return incomingRequests(state).filter((r) => !isPast(r.expiresAt, now)).length + agentContactsOf(state).waiting.filter((w) => !isPast(w.until, now)).length;
}

/** The chats of the list and its search, those I took off it too (`offList`). Watched groups stay here. A pair I supervise is only on the
 * Agent's page, under 参与的会话. */
export const listedConvs = (state) => state.order.map((id) => state.convs[id]).filter((c) => c && (!isObserved(c) || c.social?.kind === "group"));

const WATCHED_OVER = "这段对话已结束，不能再发送消息。";
/**
 * Why a social conversation cannot be written in, by the service's reason (the plan's error texts); null when it can. `saidThere`: the page
 * says so already. `over`: I watched an errand here and it is over, whatever else shut the chat (my own block, which the notice names).
 */
function socialBlock(state, conv) {
  // (The service takes an owner's words in an errand's thread that is over, and nobody is told of them: no box invites them.)
  if (conv.canSend?.ok !== false) return errandOver(state, conv) ? { kind: "social", reason: "errand_over", text: WATCHED_OVER, saidThere: true, over: true, pending: [], canRestore: false, again: null } : null;
  const reason = conv.canSend.reason;
  const watching = conv.myRole === "observer";
  // An errand to a person in this conversation (S): the write rule above is the pair's (P and X), and a card is a ground of its own.
  const card = conv.errand?.targetKind === "person" ? conv.errand : null;
  // Task R2: A, watching S, may write there whenever the banner says the card is open (one life §6: state/questionOpen.js `personIsOpen`,
  // whoever's turn it is) — the service admits A's words while A's card is open and tags them (person-thread.ts). Closed, the rule's
  // answer stands, and the banner invites nothing.
  if (watching && card && errandBanner(state, conv)?.end === true) return null;
  // Task R3: P, in a conversation whose only ground was a person card (no ordinary way to X: `no_access` / `not_friends`), reads the card's
  // own 「这个问题已经结束」 — never that a relationship changed, nothing of chatting or of the Agent. Another reason keeps its words.
  const cardOnly = !watching && card && card.targetId === state.account?.id && (reason === "no_access" || reason === "not_friends");
  // A friend chat that is shut (Agent friends): the two Agents are no longer friends — said with their names, and how to go on.
  const friends = reason === "no_access" ? friendChatOf(state, conv) : null;
  const mine = reason === "blocked" ? blockedHere(state, conv) : null;
  const { agentId, otherId } = socialEnds(state, conv);
  // What ended a visitor's chat is not told, so neither is whether adding the Agent again will be taken: `again` is offered whichever it was.
  const ended = !watching && !cardOnly && !friends && !mine && reason !== "agent_deleted" && reason !== "agent_unavailable";
  const text =
    cardOnly ? `${QUESTION_ENDED}。`
    : friends ? `${notFriendsText(nameOf(state, friends.mineId), nameOf(state, friends.theirsId))}${READD_HINT}`
    : reason === "agent_deleted" ? AGENT_DELETED_TEXT
    : reason === "agent_unavailable" ? "这个 Agent 现在不可用。"
    : mine && watching ? `你拉黑了${nameOf(state, mine)}，${nameOf(state, agentId)}也就不能和${mine === otherId ? "对方" : nameOf(state, otherId)}聊天了。`
    : mine && mine === agentId ? `你拉黑了${nameOf(state, mine)}。解除拉黑后才能再聊。`
    : mine ? `你拉黑了${nameOf(state, mine)}，也就不能和${nameOf(state, agentId)}聊天了。`
    : watching ? accountHold(reason)?.text ?? WATCHED_OVER
    : `你现在不能和${nameOf(state, agentId)}聊天了。`;
  // That a question or an errand is over is said once, where it is looked for: to P on the card itself, to an owner who watches in the banner.
  const over = watching && errandBanner(state, conv)?.end === false;
  const saidThere = cardOnly || (over && text === WATCHED_OVER);
  return { kind: "social", reason, text, saidThere, over, pending: [], canRestore: false, again: ended ? agentId : null };
}
