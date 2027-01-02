// Humans-only reads of the social state (people, relations, blocks) the contact and group pages share.
import { namedIn } from "../../../shared/plain-name.mjs";
import { isPast } from "../data/deadline.js";
import { ME } from "../data/identities.js";
import { byShownName } from "./nameOrder.js";
import { nameOf, publishBlock } from "./selectors.js";
import { questionIsOpen } from "./questionOpen.js";
import { serverNow } from "../api/serverClock.js";
import { friendBanner } from "../data/friendCopy.js";
import { BANNER_DONE, BANNER_DONE_LISTENING, BANNER_ENDED, BANNER_OPEN, bannerTurn, headerMine, headerTwoOwners, personClosedText, personOpenLine } from "../data/errandCopy.js";

const FROM_ME = `${ME}|`;
const TO_ME = `|${ME}`;

const withStatus = (state, status, mine) =>
  Object.entries(state.relations)
    .filter(([key, rel]) => rel.status === status && (mine ? key.startsWith(FROM_ME) : key.endsWith(TO_ME)))
    .map(([key, rel]) => ({ id: mine ? key.slice(FROM_ME.length) : key.slice(0, -TO_ME.length), ...rel }));

/** Ids of my friends, in the service's order (by account name). */
export const friendIds = (state) => withStatus(state, "established", true).map((f) => f.id);
/** Requests sent to me: {id (the sender), requestId, createdAt, expiresAt, at, note? (the sentence sent with it)}. */
export const incomingRequests = (state) => withStatus(state, "incoming", false);
/** Requests I sent: {id (the recipient), requestId, createdAt, expiresAt, at, note?}. */
export const outgoingRequests = (state) => withStatus(state, "pending", true);

/** "friend" | "incoming" | "outgoing" | null: how the person stands to me at `now`. A request past its deadline is nothing between us any more. */
export function relationOf(state, id, now = Date.now()) {
  const mine = state.relations[`${ME}|${id}`];
  if (mine?.status === "established") return "friend";
  if (mine) return isPast(mine.expiresAt, now) ? null : "outgoing";
  const theirs = state.relations[`${id}|${ME}`];
  return theirs && !isPast(theirs.expiresAt, now) ? "incoming" : null;
}
/** The request between us, also one nobody answered in time (the service lists it for a while longer); null when there is none. */
export function requestWith(state, id) {
  const mine = state.relations[`${ME}|${id}`];
  if (mine) return mine.status === "established" ? null : { ...mine, mine: true };
  const theirs = state.relations[`${id}|${ME}`];
  return theirs ? { ...theirs, mine: false } : null;
}

export const iBlocked = (state, id) => state.blocks.some((b) => b.by === ME && b.target === id);

/** The direct conversation with a friend (it exists once you are friends), or undefined. */
export const directConvWith = (state, id) => Object.values(state.convs).find((c) => c.type === "human" && c.peerId === id);

/** Why nobody can write to the person `id` now (their account deleted, or not to be used for now), as my direct chat with them is told; "" when it is not so, or there is no such chat. */
export const accountLine = (state, id) => directConvWith(state, id)?.hold?.account ?? "";

/**
 * Whether the service would take my report of the person `id` (service: social/content-reports.ts), as far as this page knows: we are friends,
 * one of us asked, or we are in a conversation together.
 */
export const dealtWith = (state, id) => relationOf(state, id) !== null || requestWith(state, id) !== null || Object.values(state.convs).some((c) => c.members.includes(id));

/** Whether a group of `count` speakers holds all it may (service: conversations/groups.ts `MAX_GROUP_MEMBERS`). */
export const groupFull = (count) => count >= 500;

/** Whether who is in a group can be changed now: one begun with Agents takes nobody in, and is renamed by nobody, while the site has such
 * groups off (the service answers 404 to everything but leaving). */
export const groupTakesChanges = (state, conv) => conv.social?.kind !== "group" || Boolean(state.social?.groups);

/** Whether I may speak to everybody in a group at once (@所有人, 群公告): its creator may, where they can write at all. Who only watches an ordinary
 * group cannot; in one begun with Agents they can. */
export const speaksToAll = (state, conv) =>
  conv.admin === ME && !conv.closed && groupTakesChanges(state, conv) && (conv.myRole === "speaker" || conv.social?.kind === "group");

/** Whether my friends are known: they come a moment after the first sync (/api/social). Until then nobody is said to be missing. */
export const friendsRead = (state) => state.loaded && state.socialLoaded;

/** My friends as a list to choose from has them: those known by name, in 通讯录's order. */
export const friendsByName = (state) => byShownName(state, friendIds(state).filter((id) => state.people[id]));

/** My friends who can be put in a group: not blocked by me, not in `exclude`. */
export const eligibleFriends = (state, exclude = []) => friendsByName(state).filter((id) => !iBlocked(state, id) && !exclude.includes(id));

/** Local filter by name — the one I am shown (my 备注名 for them) or their own — or account name (@handle). */
export const matchesPerson = (person, query) => {
  const q = query.trim().toLowerCase().replace(/^@/, "");
  return !q || [person.name, person.displayName ?? "", person.handle].some((text) => namedIn(text.toLowerCase(), q));
};

// ── Agent social (ring 1): every read below is of what the service said; none shows anything while the site's switch is off.

/** Whether the site's Agent social switch is on (nothing of it is drawn, and no route of it called, otherwise). */
export const socialOn = (state) => state.social?.enabled === true;

/** `GET /api/agent-contacts` as held: `{mine, waiting}` (empty before it came, or while the switch is off). */
export function agentContactsOf(state) {
  if (!socialOn(state) || !state.agentContacts) return { mine: [], waiting: [] };
  return { mine: state.agentContacts.mine ?? [], waiting: state.agentContacts.waiting ?? [] };
}

/** How long a friend request nobody answered is listed after its deadline, read as 已过期 (service: social/friends.ts `LAPSED_SHOWN_DAYS`). */
const LAPSED_SHOWN_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The requests held here that the service lists no more at `now` (data/deadline.js `isPast`), each as a key naming the request and its
 * deadline: a friend request `LAPSED_SHOWN_MS` after it; the requests waiting on my Agents and my own asks of someone's Agent, of which it
 * lists the open ones only, once it has passed. Such a one is held only until the next fetch (which the shell asks for: AppShell
 * `RefetchLapsed`).
 */
export function lapsedRequests(state, now) {
  const keys = [...incomingRequests(state), ...outgoingRequests(state)].filter((r) => isPast(r.expiresAt, now - LAPSED_SHOWN_MS)).map((r) => `friend:${r.requestId}:${r.expiresAt}`);
  const { mine, waiting } = agentContactsOf(state);
  for (const w of waiting) if (isPast(w.until, now)) keys.push(`waiting:${w.agentId}:${w.subject?.id}:${w.until}`);
  for (const m of mine) {
    if (m.state !== "requested" || !isPast(m.until, now)) continue;
    // (My Agents' requests, 托办: by the Agent asked and the Agent of mine that asked; my own asks as before.)
    keys.push(isAgentsRow(state, m) ? `asked:${m.agentId}:${m.subjectId}:${m.until}` : `asked:${m.agentId}:${m.until}`);
  }
  return keys;
}

/** A row of `mine` that is one of my Agents' (plan A13b: it names the Agent, `subjectId`), not my own. */
const isAgentsRow = (state, row) => typeof row.subjectId === "string" && row.subjectId !== state.account?.id && row.subjectId !== ME;

/** My own rows of `mine` (the Agents I let in or asked), exactly as before my Agents' requests were listed there too. */
export const myOwnAgentRows = (state) => agentContactsOf(state).mine.filter((r) => !isAgentsRow(state, r));

/**
 * My Agents' requests to someone else's Agent, waiting for its owner (托办 under 需要我同意: the one trace of an unsent errand; plan W5,
 * D24): `mine`'s rows that name one of my Agents (`subjectId`) and are `requested`. A lapsed one stays until the next fetch, as mine do.
 */
export const myAgentsAsks = (state) => agentContactsOf(state).mine.filter((r) => isAgentsRow(state, r) && r.state === "requested");

/**
 * A chat between two — a person, or my own Agent (the owner's choice, 2026-12-16: version B, as WeChat): no name and no time over its
 * messages; who said it is the side it is on, and the time is a line of its own after a pause (ChatView). In a group each speaker but me is
 * named, with the marks that tell something (Agent, whose Agent it is); no time either.
 */
export const isPairChat = (conv) => conv.type === "human" || conv.type === "agent";
/** The kinds a list of contacts can be narrowed to (ui/Pills.jsx): 通讯录, and the dialogs that choose from the same people and Agents. */
export const CONTACT_KINDS = [
  ["all", "全部"],
  ["friend", "好友"],
  ["agent", "Agent"],
];
/** A group, however it began (with people, or with Agents) and whatever my place in it: it has 群资料, any other chat 会话资料. */
export const isGroupConv = (conv) => conv?.type === "group" || conv?.social?.kind === "group";
/** A conversation of the social kind (an Agent and one other person, or two Agents), whoever is looking. */
export const isSocialConv = (conv) => conv?.type === "social";
/** One I only watch: it is my Agent's with someone else (a supervising owner's membership). */
export const isObserved = (conv) => conv?.type === "social" && conv.myRole === "observer";

const aliasOf = (state, id) => (id === state.account?.id ? ME : id);

/** The owners whose Agents are in a social conversation, as ids the page knows (mine as "me"), in the service's order, each once. */
export function socialOwners(state, conv) {
  const owners = (conv.social?.agents ?? []).map((a) => aliasOf(state, a.ownerId));
  return owners.filter((id, i) => owners.indexOf(id) === i);
}

/** The one I blocked who shuts this chat to me, or to my Agent where I watch: whoever else speaks in it, or whose Agent that is; null when it is nobody. */
export const blockedHere = (state, conv) =>
  (isSocialConv(conv) ? [...(conv.social?.participants ?? []), ...socialOwners(state, conv)] : [conv.peerId]).find((id) => iBlocked(state, id)) ?? null;

/** The disclosure, word for word (plan "Exact copy"): two owners' names joined by 「、」. */
export const disclosureText = (names) => `这是${names.join("、")}的 Agent。${names.join("、")}能看到你们的对话，也可能插话。`;

/** The disclosure of a social conversation I speak in, or "" (an observer's line is `supervisionText`). */
export function disclosureOf(state, conv) {
  if (!isSocialConv(conv) || isObserved(conv)) return "";
  const names = socialOwners(state, conv).map((id) => nameOf(state, id));
  return names.length === 0 ? "" : disclosureText(names);
}

/** What the page says in a chat with a friend's Agent before anything is written: whose Agent it is, and that one can simply write. */
export function visitHint(state, conv) {
  const owners = socialOwners(state, conv).map((id) => nameOf(state, id));
  return `${nameOf(state, socialEnds(state, conv).agentId)}是${owners.join("、")}的 Agent。想聊什么，直接发消息就行。`;
}

/** The ends of a social conversation as the page names them: my Agent (when I watch) and the other end; else the Agent I talk to. */
export function socialEnds(state, conv) {
  const parts = (conv.social?.participants ?? []).map((id) => aliasOf(state, id));
  const agents = new Set((conv.social?.agents ?? []).map((a) => aliasOf(state, a.id)));
  const mine = (conv.social?.agents ?? []).find((a) => aliasOf(state, a.ownerId) === ME);
  if (isObserved(conv) && mine) {
    const agentId = aliasOf(state, mine.id);
    return { agentId, otherId: parts.find((id) => id !== agentId) ?? null };
  }
  const otherId = parts.find((id) => id !== ME) ?? null;
  return { agentId: agents.has(otherId) ? otherId : [...agents][0] ?? null, otherId };
}

/**
 * A friend chat (Agent friends: the service's `social.kind` `friends`) as the owner who watches it reads it: the friendship (`id`,
 * `state`), my Agent and the other one, the other one's owner, and whether my own side is stopped. Null for every other conversation,
 * and for a friend chat neither of whose Agents is mine.
 */
export function friendChatOf(state, conv) {
  if (!isObserved(conv) || conv.social?.kind !== "friends" || !conv.social.friendship) return null;
  const agents = conv.social.agents ?? [];
  const mine = agents.find((a) => aliasOf(state, a.ownerId) === ME);
  const theirs = agents.find((a) => aliasOf(state, a.ownerId) !== ME);
  if (!mine || !theirs) return null;
  const paused = Array.isArray(conv.social.friendship.paused) ? conv.social.friendship.paused : [];
  return {
    id: conv.social.friendship.id,
    state: conv.social.friendship.state,
    mineId: aliasOf(state, mine.id),
    theirsId: aliasOf(state, theirs.id),
    theirOwnerId: aliasOf(state, theirs.ownerId),
    pausedMine: paused.includes(mine.id),
  };
}

/** The line an observing owner reads in the header (plan "A12a"); in an errand's thread, the errand's header (`errandHeaderText`); in a friend chat, its banner. How their words read there is said only while they can write. */
export function supervisionText(state, conv) {
  const speaks = publishBlock(state, conv) === null;
  if (conv.removed) return `你已被移出群聊。你的 Agent 还在群里，你仍可旁观${speaks ? "和发言" : ""}。想重新加入，可以请群里的好友邀请你。`;
  if (isGroupConv(conv)) {
    // The list of owners is a disclosure. The full roster is one tap away even in a large group.
    const owners = socialOwners(state, conv);
    const list = owners.slice(0, 5).map((id) => nameOf(state, id)).join("、") + (owners.length > 5 ? `等 ${owners.length} 位` : "");
    const invites = speaks ? `，你可以直接发言${groupTakesChanges(state, conv) ? "，也可以加入群聊" : ""}` : "";
    return `群里 Agent 的主人${list ? `（${list}）` : ""}都能看到对话${invites}。`;
  }
  const friends = friendChatOf(state, conv);
  if (friends) return friendBanner(nameOf(state, friends.mineId), nameOf(state, friends.theirsId), nameOf(state, friends.theirOwnerId), speaks);
  const errandHeader = errandHeaderText(state, conv);
  if (errandHeader) return errandHeader;
  const { agentId, otherId } = socialEnds(state, conv);
  return `你在旁观${nameOf(state, agentId)}和${nameOf(state, otherId)}的对话。${speaks ? "你发言时，对方会看到你是主人。" : ""}`;
}

// ── Errands (托办): S, the conversation of two Agents an errand made, as an observing owner reads it (plan "The web: every screen state", S).
// Everything below reads the service's `errand` field of S (plan A8b; data/model.js `errandField`): without it, nothing changes.

/** S's errand as held (`{id, state, initiatorId, targetId, nextSide, idle, listening}`), for an observing owner only; else null. */
export const errandOfConv = (conv) => (isObserved(conv) && conv.errand ? conv.errand : null);

/**
 * The header of an errand's thread, or "": both Agents mine — 「这是 {X} 和 {Y} 的对话，只有你能看到。」 (X the asking Agent); two owners —
 * 「这是 {X} 和 {B} 的 {Y} 的对话，{B} 也能看到。…」 where X is MY Agent, Y the other and B its owner (each owner reads it from their side).
 */
export function errandHeaderText(state, conv) {
  const errand = errandOfConv(conv);
  // (An errand to a person: P reads everything in S — the observer's own supervision line says so, not 「只有你能看到」.)
  if (!errand || errand.targetKind === "person") return "";
  const agents = conv.social?.agents ?? [];
  const mine = agents.filter((a) => aliasOf(state, a.ownerId) === ME);
  if (mine.length === 0) return "";
  if (mine.length === agents.length) {
    const x = errand.initiatorId ?? agents[0]?.id;
    const y = errand.targetId ?? agents.find((a) => a.id !== x)?.id;
    return headerMine({ x: nameOf(state, x), y: nameOf(state, y) });
  }
  const other = agents.find((a) => aliasOf(state, a.ownerId) !== ME);
  return headerTwoOwners({ x: nameOf(state, mine[0].id), y: nameOf(state, other.id), b: nameOf(state, aliasOf(state, other.ownerId)) }, publishBlock(state, conv) === null);
}

/**
 * Whether the errand of two Agents watched here is over for its owners too: what one of them writes now starts nothing, and nobody is told of
 * it. One that is done may still listen for a while, and an owner's words are then passed on to the other owner (`listening`); where both Agents
 * are mine there is no other owner, and where nothing can be written there is nothing to pass on. (An errand to a person is asked in a chat
 * that person may go on in, where they read what the owner writes.)
 */
export function errandOver(state, conv) {
  const errand = errandOfConv(conv);
  if (!errand || errand.targetKind === "person") return false;
  if (errand.state === "ended") return true;
  return errand.state === "done" && (errand.listening !== true || socialOwners(state, conv).length === 1 || conv.canSend?.ok === false);
}

/** My own Agent in a conversation I watch: where both are mine, the one whose errand it is. */
export function watchedAgent(state, conv) {
  const mine = (conv.social?.agents ?? []).filter((a) => aliasOf(state, a.ownerId) === ME).map((a) => a.id);
  return mine.includes(conv.errand?.initiatorId) ? conv.errand.initiatorId : socialEnds(state, conv).agentId;
}

/**
 * The banner of an errand's thread, or null: `{text, end}` — `end`: 结束 is offered (the thread is open). A turn due names the Agent whose
 * turn it is; done says that what is written here is passed on only while it is (`errandOver`: the service's `listening: true`, sent with
 * every change of S); an idle thread (M2) has no banner here.
 */
export function errandBanner(state, conv) {
  const errand = errandOfConv(conv);
  if (!errand) return null;
  if (errand.targetKind === "person") return personBanner(state, errand);
  if (errand.state === "open") {
    if (errand.idle) return null;
    // No turn due and not idle (between a post and what follows it): still open, and 结束 ends it (re-review M2, second half).
    if (!errand.nextSide) return { text: BANNER_OPEN, end: true };
    const agentId = errand.nextSide === "initiator" ? errand.initiatorId : errand.targetId;
    // (External Agents, the errands page §2, ruling R6: a line is true when it shows. An external Agent's turn may wait queued while its
    // computer is off — 「正在回复」 would not be — so its due turn reads only that the conversation goes on.)
    if (agentId && state.agents?.[agentId]?.external) return { text: BANNER_OPEN, end: true };
    return agentId ? { text: bannerTurn(nameOf(state, agentId)), end: true } : null;
  }
  if (errand.state === "done") return { text: errandOver(state, conv) ? BANNER_DONE : BANNER_DONE_LISTENING, end: false };
  if (errand.state === "ended") return { text: BANNER_ENDED, end: false };
  return null;
}

/**
 * The banner of an errand to a person, as A watches S (task R2 B; one life §6): while the card is open (the one rule, state/questionOpen.js:
 * at its expiry the card, P's composer and this banner change together) — ONE state: 「{P} 还可以回复，{time left}内有效。」 with 结束;
 * what X is doing is no state. Once closed, the sentence of the wire's `close` (data/errandCopy.js `personClosedText`: `answered` 已办完。,
 * `ended_other` 「{P} 结束了这次提问。」, a line's words, else 这次已结束。) and nothing to press. Before the post: none.
 */
function personBanner(state, errand) {
  if (questionIsOpen(errand, errand.id, null)) {
    const at = Date.parse(errand.expiresAt ?? "");
    return { text: personOpenLine({ y: nameOf(state, errand.targetId) }, Number.isFinite(at) ? Math.max(0, at - serverNow()) : null), end: true };
  }
  if (errand.state === "drafting" || errand.state === "holding") return null;
  return { text: personClosedText(errand.close ?? null, { y: nameOf(state, errand.targetId), x: nameOf(state, errand.initiatorId) }, true), end: false };
}

/** The label of a speaker who is a supervising owner here (decided by the membership role alone), or null: 「主人」, with two owners 「{A}的主人」. */
export function supervisorLabel(state, conv, id) {
  if (!isSocialConv(conv) && conv.social?.kind !== "group") return null;
  const roles = conv.memberRoles ?? [];
  if (roles.find((m) => m.id === id)?.role !== "observer") return null;
  if (conv.social?.kind === "group") {
    const mine = conv.social.agents.filter((a) => aliasOf(state, a.ownerId) === id);
    return mine.length ? `${mine.map((a) => nameOf(state, a.id)).join("、")}的主人` : "主人";
  }
  if (roles.filter((m) => m.role === "observer").length <= 1) return "主人";
  // Two owners: 「{A}的主人」 names the Agent whose owner this is (never the owner's own name).
  const agent = (conv.social?.agents ?? []).find((a) => aliasOf(state, a.ownerId) === id);
  return agent ? `${nameOf(state, aliasOf(state, agent.id))}的主人` : "主人";
}

/** The conversation as its picture is drawn: a social one by its Agent (the one I talk to, or my own that I watch), never a composite with an owner's face. */
export function pictureConv(state, conv) {
  if (!isSocialConv(conv)) return conv;
  if (conv.social?.kind === "group") return { ...conv, type: "group" };
  const { agentId, otherId } = socialEnds(state, conv);
  return { ...conv, type: "agent", members: [ME, agentId ?? otherId].filter(Boolean) };
}
