// The client's copy of what the service said, as pure functions of (state, input) → state.
// Ids are the service's real ids (no "me" alias here; see viewmodel.js). Contract: app/service/README.md.
//
// Per conversation, `position` is the last seq applied by the seq rule (sync, catch-up, pushes): every
// visible message up to it is held. `messages[id]` is sorted by seq without duplicates; it may also hold
// my own sent messages beyond the position (an HTTP answer that overtook the pushes before it).
// `readSeq` is the read marker shown; `serverReadSeq` the one the service confirmed; `readsInFlight` the
// read requests not answered yet (only while there are some may `readSeq` run ahead of the service).
// `stays[id]` counts my departures from a conversation: an answer to a request made in an earlier stay
// must not reach the current one.
//
// `windows[id]` is a detached window: the messages around a search hit that lies outside what is held. The held
// list (`messages[id]`) keeps following the pushes untouched, so nothing arriving meanwhile is lost or misplaced;
// the window is only what the screen shows while it exists, and it never moves the position or the read marker.
// It is dropped when the person goes back to the newest messages, and absorbed into the held list as soon as it
// reaches it (see `settleWindow`).
//
// Agents (batch 2A). `runs[conversationId]` is the latest reply of the Agent of that conversation: the service's Run plus
// what the client knows of it —
//   `since`   the seq after which its reply comes, as a push of this connection says it (`after`), or the conversation's
//             lastSeq when one first named the run: its reply is the first message of the Agent after it (pushes are in
//             order with the conversation's messages); of a stopped run known only from an answer, the last message it answers (`after`);
//   `joined`  known only from an answer (`GET .../run`) or from before this connection, not in order with the pushes: no
//             piece of it is taken (its reply may already be held) until a push names it;
//   `posted`  its reply (the stored message) is held;
//   `unknown` its state could not be fetched (a queued or running run that may long have ended): not shown.
// `streams[runId]` is the text and reasoning streamed so far (`delta` pushes) of a run that is running and not posted:
// transient, never a message, never in search, unread or the preview, and gone when the message, a terminal `run` or a
// `gone` arrives. A reconnect leaves it in sight (`before`: the position then) until the service, which tells every page that
// comes what is written so far (the run, a reset, all of it), has put that in its place.
// `dismissed[conversationId]` is the failed run I closed: an answer that still
// carries it does not bring it back. `avatarVersions[id]` is the version put in a principal's avatar URL: set by
// /api/sync and `principal` pushes, raised by every other answer that names one — the service's numbers only. `avatarBusts[id]`
// is a token of my own last change of that avatar in this tab (`bumpAvatar`), put in its URL beside the version: never one of the
// service's numbers, so no URL of mine can be one the service's next version will have (User-test fixes: Avatar, two tabs).
//
// Agents in a group (batch 2C; an Agent's dedicated conversation keeps `runs` and `streams` as above).
// `groupRuns[conversationId][agentId]` is the latest reply of each Agent member of a group, as this reader may know
// it: for one of my Agents its Run (`{run, …}`: the `run` push to its owner), for anyone else's
// only its state (`{state: "replying" | "unavailable" | null, …}`: the reduced push every other member gets — whatever
// else such a push carries is never read, but for the `answer` to what I asked somebody else's Agent in our chat: held as a run,
// `asked`, by which I can stop it). Nothing streams in a group. The flags are those of `runs`: `since` (the
// group's lastSeq when a push of this connection first named it), `joined` (known from an answer, `GET …/runs`, or from
// before this connection), `posted` (its reply is held: the Agent's next message after `since`, or any of its pushed
// messages), `unknown` (could not be fetched), and `dismissed` (the failed run I closed). A slot goes with its Agent:
// a pushed leave or removal notice of the Agent, or a member list without it, drops it (an owner's run that ended because
// the Agent was taken out stays until closed: it says so).
//
// Whispers (悄悄话, app/service/README.md "Whispers"). `whispers[conversationId][whisperId]` is a note only I see, about my
// Agent there, as the service sent it: never a message (it takes no seq, so nothing here counts it as one — position,
// unread, lastSeq), shown after the message it follows (`afterSeq`). An open one comes with /api/sync, catch-up, a `whisper`
// push or the list route; an answered or expired one stays as history. A `found_elsewhere` one's status is the service's to
// derive (its Redesign D): `telling` while its told reply is queued or running, `told` once that posted, `open` again — with
// `lastTellFailed` — when it ended without posting. Of two copies the one with the higher `revision` (the service computes
// it from that state: never lower for a later one) is kept, so an older copy never undoes a change — a copy saying open
// never reopens an answered or told one —, while open again after a failed tell is a later copy. A sync's list of open
// ones replaces the open ones held; a conversation that goes takes its whispers along. Two moments the service sends are
// kept as sent, for the view to keep (viewmodel.js `deadlinesOf`): an open `found_elsewhere` one's `openUntil` (it reads
// expired from then) and a told reply's run's `retryableUntil` (重试 is not offered from then).

import { INTERFACE_NAMES, isInterface } from "./errorTexts.js";
import { isMemoryLanguage } from "./memoryLanguages.js";
import { mentionsIn } from "./mentions.js";
import { openingOf, personErrandFields } from "./personErrand.js";
import { STREAM_CHARS } from "../../../shared/stream.mjs";
import { reportedOf } from "./reported.js";
import { goesAgain, lostFilesText, retryHopeless } from "./uploadErrors.js";

/**
 * Conversations whose Agents' replies are held per Agent (`groupRuns`) and whose others' Agents lose their private fields: a group, and a
 * social conversation (Agent social), whose replies read as a group's to everyone but their owner.
 */
export const holdsGroupRuns = (type) => type === "group" || type === "agent_social";

/** How many of its newest messages `GET /api/sync` returns per conversation (service: SYNC_MESSAGES_PER_CONVERSATION). */
export const SYNC_WINDOW = 30;
/** At most this many conversations are named to it as held (service: SYNC_HELD_MAX). */
const SYNC_HELD_MAX = 100;

/**
 * Whether no more than the row in the list was read of a conversation so far (a sync's `short`): its last line or few, or a window that came
 * short of a notice nobody is sent any more. The others come when it is opened (pages/ChatView.jsx).
 */
export const isTail = (conv, list) => conv.hasOlder && list.length < SYNC_WINDOW;

/**
 * The conversations a sync is told are held here: it brings their newest messages whole, for what changed in them meanwhile is told nowhere
 * else. (One line, and nothing before it, is its row in the list and comes anyway.) Null when they are more than it takes: then it is asked
 * for those of every conversation, as each of these needs its own.
 */
export function heldIds(state) {
  const held = Object.values(state.conversations).filter((conv) => {
    const list = state.messages[conv.id] ?? [];
    return list.length > 1 && !isTail(conv, list);
  });
  return held.length > SYNC_HELD_MAX ? null : held.map((conv) => conv.id);
}

export function initial() {
  return {
    /** The signed-in principal from /api/sync: {id, handle, displayName, avatarVersion, email}. */
    me: null,
    /** Whose drafts and unsent messages these are; survives `resetKeepingDrafts`. */
    owner: null,
    synced: false,
    /**
     * id → {id, handle, displayName, kind, avatarVersion}; an Agent's also `ownerId`, `intro`, `field` (what a co-member
     * of a group is told of it). An Agent's owner never changes: once known it is kept (`withOwner`).
     */
    principals: {},
    conversations: {},
    /** conversation id → WireMessage[] (plus `clientTxn` on my messages confirmed over HTTP). */
    messages: {},
    /** clientTxn → unsent message: {clientTxn, conversationId, text, replyToSeq, attachment, file, upload, at, afterSeq, status, error}. */
    pending: {},
    /** conversation id → composer text not sent yet. */
    drafts: {},
    /**
     * conversation id → a refused message's text and mentions to put back in its composer (`{n, text, mentions}`,
     * `refillComposer`), until the composer takes it (`takeRefill`).
     */
    refills: {},
    /**
     * conversation id → {seq: {text, mentions, replyToSeq, errandReplyOf}}: what I took back on this page (撤回), for 重新编辑 on the line in its
     * place. In memory alone: nothing kept across a reload has it (data/unsent.js), nor a sign-out (`resetKeepingDrafts`).
     */
    takenBack: {},
    /**
     * conversation id → the files staged for its next message and the message it replies to (design 2026-12-01 §5): `{quote: seq | null,
     * items: [{key, name, size, mime, thumb, status: "queued" | "uploading" | "done" | "failed", progress, id, inline, error}], notice:
     * {n, text} | null}`. Not a draft: `setDraft` never touches it, and a sign-out drops it all (`resetKeepingDrafts`).
     */
    staged: {},
    /**
     * conversation id → the question card (an errand to a person, in S) the composer's next message answers: its errand id (`replyTo`,
     * absent = none). Chosen once — when a card opens over an empty box, or by 「回复这个问题」 — and kept with the draft (a switch, a sign-out:
     * `resetKeepingDrafts`), until the chip's ×. The send carries it only while that card is open (state/questionOpen.js).
     */
    replyTo: {},
    /**
     * conversation id → what this page remembers of S's question cards for the session (`questionMemory`): `offered` the last card whose
     * chip was put on by itself (never twice), `closed` the ids it learned are closed (declined, refused `errand_closed`: a later `open`
     * snapshot does not reopen them), `awaiting` an opening that came before S's word on it, `declining` a 不回答 still to be sent (its
     * 撤销 window), `declineError` the refusal of the last one sent.
     */
    questions: {},
    /** The last /api/social answer. */
    social: null,
    /** The site's Agent social switch, as the last sync said (`sync.social.enabled`); false until it says true. (Not `social`: that is /api/social's.) */
    socialOn: false,
    /** The last `GET /api/agent-contacts` answer ({mine, waiting}), held only while the site's switch is on; null before and after. */
    agentContacts: null,
    /** conversation id → how many times I left it (see `stayOf`). */
    stays: {},
    /** The groups somebody took me out of that I have not said 知道了 to, the last one first: [{conversationId, title (null: not known any more)}]. */
    takenOut: [],
    /** conversation id → detached window {n, messages, hasOlder, focusSeq} (see the header). */
    windows: {},
    /** principal id → the version in its avatar URL (see the header). */
    avatarVersions: {},
    /** principal id → the token of my own last change of its avatar here, beside its version in the URL (see the header). */
    avatarBusts: {},
    /**
     * Agent id → the revision of its look (形象) this reader may see, 0 for none (design 2026-12-07 §6): the latest word of whatever
     * named it — a sync's or a read's principal (absent: 0), a card or search answer, a `principal` push, my own Agent's record.
     */
    lookRevisions: {},
    /**
     * principal id → my 备注名 for them as last set here or on another device of mine, null once removed (`applyRemark`): what a page that
     * shows an answer from before (a search's row, a card) goes by for somebody this page holds nowhere (selectors.js `remarkFor`).
     */
    remarks: {},
    /** agent id → my Agent as the service answers it (deleted ones included). */
    agents: {},
    /** provider id → my model provider: {id, name, protocol (its first interface), baseUrl, keyLast4, endpoints?, models}. Never an API key. */
    providers: {},
    /** The last `GET /api/usage` answer (points are decimal strings), or null before it. */
    usage: null,
    /** The site's models from `GET /api/models`: [{id, label, tier, vision, pdf, reasoning, contextTokens}]. */
    siteModels: [],
    /** The site's models taken off the shelf (`GET /api/models` `offShelfModels`), as `siteModels`: never offered, only kept. */
    offShelfModels: [],
    /**
     * Whether the site has a judgement model, so proactive replies can be turned on (`GET /api/models`); null until that
     * has answered (not known yet).
     */
    proactiveAvailable: null,
    /** What a provider model gets when its entry says nothing: {contextTokens, maxOutputTokens}, or null before it. */
    providerDefaults: null,
    /**
     * How far back turning an Agent's memory on again may look (`GET /api/models` `memoryCatchUp`): {days, lines}, or null
     * before it, or when the service does not say.
     */
    memoryCatchUp: null,
    /** conversation id → its latest run (see the header), or null when there is none to show. */
    runs: {},
    /**
     * conversation id → a new Agent's greeting run as the create answer named it, while that conversation is not held yet: placed as
     * its run the moment a sync brings the conversation (`noteGreeting`), so the chat shows it from its first frame.
     */
    greetings: {},
    /** conversation id → the id of the failed run I dismissed (see the header). */
    dismissed: {},
    /** run id → {text, reasoning, cut?, reasoningCut?, before?, anew?} streamed so far, each up to STREAM_CHARS (see the header). */
    streams: {},
    /** group id → Agent id → its latest reply there, as this reader may know it (see the header). */
    groupRuns: {},
    /** conversation id → whisper id → my whisper there (see the header). */
    whispers: {},
    /**
     * My external Agent's id → how many `waiting` pushes came for it (its 留言 inbox changed: a 留言 left, expired or handled; external
     * Agents, W1 carried K3). A count, never content: the 留言 tab's 新 and the open list's reading again both follow it.
     */
    waiting: {},
  };
}

/** A `waiting` push for my Agent `agentId`: its count goes up by one (`waiting`). Anything but an id changes nothing. */
export function applyWaiting(state, agentId) {
  if (typeof agentId !== "string" || agentId === "") return state;
  const waiting = state.waiting ?? {};
  return { ...state, waiting: { ...waiting, [agentId]: (waiting[agentId] ?? 0) + 1 } };
}

/** What my Agents know of me may be another than was last read: counted, so a memory page that is open reads its room again (pages/MemoryRoom.jsx). */
export const applyMemoryNews = (state) => ({ ...state, memoryNews: (state.memoryNews ?? 0) + 1 });

/**
 * The timers of a conversation changed (the service's `timers` push: set, moved on, stopped): counted per conversation and in all
 * (`*`), so the line under an answer (pages/Timers.jsx) and an Agent's page read them again. Nothing of a timer comes with it.
 */
export function applyTimers(state, conversationId) {
  if (typeof conversationId !== "string" || conversationId === "") return state;
  const timers = state.timers ?? {};
  return { ...state, timers: { ...timers, [conversationId]: (timers[conversationId] ?? 0) + 1, "*": (timers["*"] ?? 0) + 1 } };
}
/** The timers of every conversation may have changed (a reconnect: no push told of it): counted under `all`, for each list there is. */
export const applyAllTimers = (state) => ({ ...state, timers: { ...state.timers, all: (state.timers?.all ?? 0) + 1 } });

/** Which of my stays in a conversation this is; changes whenever I leave it (or am found to have left). */
export const stayOf = (state, conversationId) => state.stays[conversationId] ?? 0;

const bumpStays = (stays, ids) => {
  if (ids.length === 0) return stays;
  const next = { ...stays };
  for (const id of ids) next[id] = (next[id] ?? 0) + 1;
  return next;
};

/**
 * A new stay in a conversation that is kept (re-added while away). Answers to requests of the earlier stay
 * are dropped (see `stayOf`), so nothing may wait for them: read requests stop counting and the marker
 * falls back to the confirmed one; unsent messages still sending (or being asked about) become failed, keeping their clientTxn — whether
 * one was stored is not known, unless its file was still going up: its answer, dropped now, may say it is in the new stay.
 * (Where the conversation itself is dropped — gone, sync, 404 — its counters and unsent messages go with it.)
 */
function startNewStay(state, conversationId) {
  let next = {
    ...state,
    stays: bumpStays(state.stays, [conversationId]),
    windows: without(state.windows, conversationId),
    whispers: without(state.whispers ?? {}, conversationId),
    // (Files staged in the stay that ended were uploaded into it: they go, as chips of a conversation left do.)
    staged: without(state.staged ?? {}, conversationId),
    takenBack: without(state.takenBack ?? {}, conversationId),
  };
  const conv = next.conversations[conversationId];
  if (conv) next = putConversation(next, backToConfirmedRead({ ...conv, readsInFlight: 0 }, next));
  const sending = Object.values(next.pending).filter((p) => p.conversationId === conversationId && p.status !== "failed");
  if (sending.length === 0) return next;
  const pending = { ...next.pending };
  for (const p of sending) pending[p.clientTxn] = failedEntry(p, { code: "stale" }, p.upload ? p.lost : "unknown");
  return { ...next, pending };
}

// ───────── helpers

/**
 * An unsent entry that failed: no longer sending or uploading; its attachment (if the upload finished) stays. A refused album keeps
 * the refusal's `ids` (`attachment_unavailable`: which of its files, and why); no other error has the key. An album's also keeps the
 * refusal's HTTP `status` (a 404 whose body names no code is still the route missing: what it offers and says depend on it, finishing
 * T7); a text's or a file's entry keeps its shape as before.
 *
 * `lost`: the answer of an attempt never came, so failing says nothing of whether the message is stored. "unknown" until the sender's
 * lookup can say; "absent" once it found nothing (the attempt may still land after that: `settleUnsent`). It stays through every later
 * attempt, whatever that one is told; an entry whose every attempt was answered has no such key.
 *
 * `cut`: it was an upload of its file that failed: counted, for those that go by themselves (`goesAgain`).
 */
const failedEntry = (p, error, lost = p.lost, cut = false) => ({
  ...p,
  status: "failed",
  upload: null,
  ...(lost ? { lost } : {}),
  ...(cut ? { cut: (p.cut ?? 0) + 1 } : {}),
  error: {
    code: error?.code ?? "unknown",
    reason: error?.reason ?? null,
    ...(Array.isArray(p.attachments) && Number.isSafeInteger(error?.status) && error.status > 0 ? { status: error.status } : {}),
    ...(Array.isArray(error?.ids) ? { ids: error.ids.map(({ id, state }) => ({ id, state })) } : {}),
  },
});

/** A line only the network kept back goes out by itself for this long after it was written; what is older waits for the person's own word. */
const WAITS_FOR_MS = 86_400_000;
/** Until when the unsent entry `p` waits for the network to go out by itself (data/actions.js); null: it does not, whatever else became of it. */
export const waitsUntil = (p) => (goesAgain(p) ? p.at + WAITS_FOR_MS : null);
export const waitsForNetwork = (p, now) => now < (waitsUntil(p) ?? -Infinity);

/** Whether nobody knows what became of the unsent entry `p`, and no attempt or lookup of its own is under way: data/unsure.js asks. */
export const isUnsure = (p) => p.status === "checking" || (p.status === "failed" && p.lost === "unknown");

const without = (obj, key) => {
  if (!(key in obj)) return obj;
  const { [key]: _gone, ...rest } = obj;
  return rest;
};

function filterValues(obj, keep) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) if (keep(v, k)) out[k] = v;
  return out;
}

/** What this page alone knows of a message of mine its send's answer returned (`markSent`), kept on its held copy. */
const LOCAL_KEYS = ["clientTxn"];

/**
 * What a limit refused of my message's calls (`refused`), held and incoming together: one entry an Agent, the held ones first, never
 * one taken away — a copy older than one pushed to me again (a send's answer after the push of a refusal found later) adds what it
 * names and keeps the rest. Neither has any: `incoming` as it is.
 */
function refusedOf(held, incoming) {
  const before = Array.isArray(held?.refused) ? held.refused : [];
  if (before.length === 0) return incoming;
  const now = Array.isArray(incoming.refused) ? incoming.refused : [];
  const known = new Set(before.map((r) => r?.agentId));
  return { ...incoming, refused: [...before, ...now.filter((r) => !known.has(r?.agentId))] };
}

/**
 * The order of an errand card's states (托办; A's card `errand`, B's card `errand_received`), defined once: a copy of an earlier state never
 * replaces a later one held at the same seq, whether it comes as a push, a snapshot or a refetch (fix round 1, finding 5). `drafting` and
 * `holding` are one step: a rewrite (这次别说) takes a held opening back to drafting.
 */
const ERRAND_ORDER = Object.freeze({ drafting: 0, holding: 0, open: 1, done: 2, ended: 3 });
const ERRAND_CARDS = new Set(["errand", "errand_received"]);
/** The cards that carry the errand's `version` (README "Errands"). */
const ERRAND_VERSIONED = new Set(["errand", "errand_received", "errand_vault"]);
/**
 * Whether `incoming` (the same seq as `held`) is an earlier copy than the one held: then the held one stays. So is one from before the message
 * was taken back, and one from before what an Agent said ahead of its tools turned out to be its answer. Of an errand's card: when both
 * carry the service's card `version` (integration part 2: monotonic, the errand's), it alone decides — an older version never replaces a
 * newer one, the same version or a newer one always does (re-review M3: a late `holding` copy no longer overwrites a newer `drafting`).
 * Without it, by the states' order; a lapsed vault card (`open: false`) stays lapsed.
 */
function staleCopy(held, incoming) {
  if (held?.removed && !incoming?.removed) return true;
  if (incoming?.ack === true && held && held.ack !== true) return true;
  if (held?.card?.closed && incoming?.card?.closed === null) return true;
  if (held?.card?.mode && incoming?.card?.mode && incoming.card.version < held.card.version) return true;
  const was = held?.system;
  const now = incoming?.system;
  if (!was?.card || !now || was.event !== now.event) return false;
  const heldVersion = was.card.version;
  const newVersion = now.card?.version;
  if (ERRAND_VERSIONED.has(was.event) && Number.isSafeInteger(heldVersion) && Number.isSafeInteger(newVersion)) return newVersion < heldVersion;
  if (ERRAND_CARDS.has(was.event)) {
    const before = ERRAND_ORDER[was.card.state];
    const after = ERRAND_ORDER[now.card?.state];
    return before !== undefined && (after === undefined || after < before);
  }
  if (was.event === "errand_vault") return was.card.open === false && now.card?.open !== false;
  return false;
}

/**
 * Merges ascending, seq-unique lists; on equal seqs the incoming copy wins but keeps what this page knows (`LOCAL_KEYS`) and the
 * refusals held (`refusedOf`) — unless it is an earlier copy than the one held (`staleCopy`).
 */
function mergeBySeq(held, incoming) {
  if (incoming.length === 0) return held;
  if (held.length === 0) return [...incoming].sort((a, b) => a.seq - b.seq);
  const bySeq = new Map(held.map((m) => [m.seq, m]));
  for (const m of incoming) {
    const old = bySeq.get(m.seq);
    if (old && staleCopy(old, m)) continue;
    const kept = old ? LOCAL_KEYS.filter((key) => m[key] == null && old[key] != null) : [];
    const merged = old ? refusedOf(old, m) : m;
    bySeq.set(m.seq, kept.length > 0 ? { ...merged, ...Object.fromEntries(kept.map((key) => [key, old[key]])) } : merged);
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/** How far I cleared a held chat (清空聊天记录): nothing of it up to this seq is mine to see. Below every seq where I never did. */
const clearedSeqOf = (state, conversationId) => state.conversations[conversationId]?.clearedSeq ?? -Infinity;

/** `m` with everything up to `seq` cleared: a quote of it reads as one of a message I cannot see, and no picture leads to it. */
function untied(m, seq) {
  const left = withoutRemovedSources(m, (source) => source.seq <= seq);
  return left.replyTo?.visible && left.replyTo.seq <= seq ? { ...left, replyTo: { seq: left.replyTo.seq, visible: false } } : left;
}

/** The messages of `list`, all of one chat, that are left with everything up to `seq` cleared. */
const leftAfter = (list, seq) => list.filter((m) => m.seq > seq).map((m) => untied(m, seq));

/**
 * `wires` without what was recalled or taken out by an operator since they were sent: the words of a message, some of its files, a quote or a
 * source of one. And without the messages I cleared since (`applyCleared`), of which nothing is left at all.
 */
export function withoutRemoved(state, wires) {
  return wires.filter((m) => !(m?.seq <= clearedSeqOf(state, m?.conversationId))).map(m => {
    const cleared = clearedSeqOf(state, m?.conversationId);
    if (cleared > 0) m = untied(m, cleared);
    const recalls = state.recalls?.[m?.conversationId];
    const hidden = state.hiddenByOperator?.[m?.conversationId];
    const files = state.hiddenFiles?.[m?.conversationId];
    if (!recalls && !hidden && !files) return m;
    const removed = seq => recalls?.has(seq) || hidden?.has(seq);
    if (removed(m.seq) && !m.removed) return removedMessage(m, recalls?.has(m.seq));
    if (files) m = withoutFiles(m, files);
    m = withoutRemovedSources(m, source => removed(source.seq) || files?.has(source.id));
    if (m.replyTo?.visible && removed(m.replyTo.seq)) {
      const reason = recalls?.has(m.replyTo.seq) ? { recalled: true } : {};
      return { ...m, replyTo: { seq: m.replyTo.seq, visible: false, ...reason } };
    }
    return m;
  });
}

/**
 * `wires` as this reader may keep them: in a group, a message of someone else's Agent (its owner is known and is not me)
 * loses its `reasoning`, its `via` (which model and level the reply used, what it cost) and its `shownNotes` (what a social
 * reply could refer to of its owner's notes) — the service sends them only to the owner, and the store never holds more.
 * While the sender's principal has not arrived the fields stay (the view hides them), so my own Agent's are not lost when
 * principals come late. `state` supplies `me`, `principals`, `agents` and `conversations`.
 */
function withoutOthersPrivate(state, type, wires) {
  // A slow page, send response or quote can arrive after the removal push.
  if (Array.isArray(wires)) wires = withoutRemoved(state, wires);
  if (!holdsGroupRuns(type) || !Array.isArray(wires)) return wires;
  let out = wires;
  wires.forEach((m, i) => {
    if (!m || (m.reasoning === undefined && m.via === undefined && m.shownNotes === undefined && m.remembered === undefined) || typeof m.senderId !== "string") return;
    if (typeof state.principals[m.senderId]?.ownerId !== "string" || ownsAgent(state, m.senderId)) return;
    if (out === wires) out = [...wires];
    const { reasoning: _thinking, via: _via, shownNotes: _notes, remembered: _remembered, ...rest } = m;
    out[i] = rest;
  });
  return out;
}

/** The highest seq reachable from `seq` through consecutive held messages. */
function advance(list, seq) {
  let position = seq;
  const seqs = new Set(list.map((m) => m.seq));
  while (seqs.has(position + 1)) position += 1;
  return position;
}

/**
 * Counts towards unread: a visible message from someone else that is not a system notice, nor an Agent's acknowledgement
 * (`ack`: what its reply said before it looked something up — the answer after it counts). One notice counts too: the persona aid's card
 * (`persona_fact` with the `card` only its Agent's owner is sent), a question that waits for me, while the site's Agent social switch is on
 * (`social`; off, the card is not drawn); and an errand's notices for their owner (托办: B's card, an errand's line, the vault card, each
 * with the `card` only its owner is sent; plan A8b). Never what was said at the desk (`desk`: a turn of my DeepSeek Harness session with
 * my Agent, recorded in its conversation — I was there), nor one taken back. The service counts by the same rule (sync/unread.ts).
 */
export const ERRAND_UNREAD = new Set(["errand_received", "errand_line", "errand_vault"]);
/** The notices among them (and somebody bringing an Agent of mine into a group, where the site has groups of Agents). */
const noticeCounts = ({ system }, { me, socialOn, agentGroups }) =>
  (agentGroups === true && system?.event === "agent_pulled" && system.ownerId === me?.id && system.actorId !== me?.id) ||
  (socialOn === true && system?.event === "persona_fact" && Boolean(system.card)) || (ERRAND_UNREAD.has(system?.event) && Boolean(system.card));
const countsAsUnread = (m, state) =>
  m.kind === "system" ? noticeCounts(m, state) : !m.removed && m.ack !== true && m.desk !== true && m.senderId !== null && m.senderId !== state.me?.id;

/**
 * Whether a chat is off my list (不显示该聊天): I took it off at `hiddenSeq`, and nothing among the messages held here (`list`) came after that seq
 * that was said, by anybody, me included, or is a notice that counts as unread — whether I read it since or not. Any other notice (the
 * group's new name, somebody who joined) leaves it off. The service gives `hiddenSeq` by the same rule, only while the chat is off the list
 * (sync/unread.ts); what is held here is what came since.
 */
export const isOffList = (conv, list, state) =>
  Number.isSafeInteger(conv.hiddenSeq) && !list.some((m) => m.seq > conv.hiddenSeq && (m.kind !== "system" || noticeCounts(m, state)));

// A pair an owner supervises still has its inside count. A group the owner watches has only the seq
// of the last change. Keep that seq through an optimistic read: a failed request can bring the mark
// back even when what set it is older than the messages held on this device.
const groupSeat = (c) => c.type === "group" || c.social?.kind === "group";
const watchesGroup = (c) => c.myRole === "observer" && groupSeat(c);
/** Where what can be new to me in a conversation begins: my stay in it, what was already there when I was given a seat, or how far I cleared it. */
export const attentionAfter = (c) => Math.max(c.joinedSeq ?? 0, c.attentionAfterSeq ?? 0, c.clearedSeq ?? 0);
const asksForAttention = (conv, m, state, read) =>
  m.seq > Math.max(read, attentionAfter(conv)) && countsAsUnread(m, state);

// Re-reading the words here would let a change of handle move a call from one person to another.
// Like the service, count a message only once. (@所有人 is the mention of the conversation itself.)
const callsMe = (conv, m, state) => m.mentions?.some((call) => call.id === state.me?.id || call.id === conv.id);

/**
 * Whether every line after `seq` that there is to count is among those held. (Not by `hasOlder`: a sync's page can be short of a notice nobody
 * is shown any more, and is then no whole history.)
 */
const holdsAfter = (conv, list, seq) => conv.position >= (conv.countedThrough ?? 0) && list.length > 0 && list[0].seq <= seq + 1;

/**
 * The number on a chat is the number of lines in it I have not read (of a muted one, also of those that call me). Where all of them are
 * held here they are counted, each time from the list itself: a line taken back or read elsewhere, told once or twice, before or after an
 * answer that knew of it, leaves the same number. Where I stopped reading above the oldest line held, only the service can say: it is asked
 * for that conversation (`recount`: data/sync.js `needsCount`), and the number stands until it answers, never under what is held.
 */
function countUnread(conv, list, state) {
  const read = Math.max(conv.readSeq, attentionAfter(conv));
  const nothing = read >= Math.max(conv.position, conv.countedThrough ?? 0);
  const lines = nothing ? [] : list.filter((m) => m.seq <= conv.position && asksForAttention(conv, m, state, read));
  const calls = conv.muted ? lines.filter((m) => callsMe(conv, m, state)).length : 0;
  if (nothing || holdsAfter(conv, list, read)) {
    Object.assign(conv, { unread: lines.length, unreadMentions: calls });
    delete conv.recount;
  } else Object.assign(conv, { unread: Math.max(conv.unread, lines.length), unreadMentions: Math.max(conv.unreadMentions ?? 0, calls), recount: true });
}

/**
 * Give a fresh conversation object the attention due for the whole stretch its position just passed.
 * A page around a search hit can beat the socket, even across a gap. When a push or my own send fills
 * that gap, advance also passes the messages already here. Their pushes will be duplicates. Walk back
 * through just that part of the sorted list, leaving out anything the seat's snapshot already counted.
 * For a watcher, compare against `serverReadSeq` and only move `watchSeq` forward: the list already
 * hides the mark while an optimistic `readSeq` is in flight (`watchSeq > readSeq`), and recording the
 * newest unconfirmed change ensures a failed read after an intervening snapshot still brings it back.
 */
function countArrivals(conv, list, state, after) {
  const floor = Math.max(after, conv.countedThrough ?? 0);
  if (conv.position <= floor) return;
  const watching = watchesGroup(conv);
  const read = watching ? conv.serverReadSeq : conv.readSeq;
  for (let i = list.length - 1; i >= 0 && list[i].seq > floor; i--) {
    const m = list[i];
    if (m.seq > conv.position || !asksForAttention(conv, m, state, read)) continue;
    countOne(conv, m, state);
    if (watching) return;
  }
}

/** One message that asks for attention, put into a fresh conversation object's count (a watcher's: into its one mark). */
function countOne(conv, m, state) {
  if (watchesGroup(conv)) {
    conv.watchSeq = Math.max(conv.watchSeq ?? 0, m.seq);
    return;
  }
  conv.unread++;
  if (conv.muted && callsMe(conv, m, state)) conv.unreadMentions++;
}

/** Fill a fresh conversation from the service's answer, allowing for a read or live messages already ahead
 * of it on this device. Every answer keeps those messages in the history, so it
 * must include them in the reading too: a second push for one will be discarded as a duplicate. */
function takeReading(conv, entry, list, state) {
  // An older sync gave a watcher a count. It can still say that something changed, never how many.
  const watching = watchesGroup(conv);
  conv.unread = watching ? 0 : entry.unread;
  conv.unreadMentions = conv.muted && !watching ? entry.unreadMentions ?? 0 : 0;
  conv.watchSeq = watching ? entry.watchSeq ?? (entry.unread > 0 ? entry.lastSeq : 0) : 0;
  conv.countedThrough = entry.lastSeq;
  delete conv.recount;
  countArrivals(conv, list, state, entry.lastSeq);
  // (An answer from before I cleared the chat counts lines that are not there any more.)
  const before = (conv.clearedSeq ?? 0) > (entry.clearedSeq ?? 0);
  if (watching) conv.watchSeq = conv.watchSeq > (conv.clearedSeq ?? 0) ? conv.watchSeq : 0;
  else if (before || conv.readSeq > entry.readSeq) countUnread(conv, list, state);
}

/**
 * The first line after `after` that the number on a chat counts, by its seq, among the lines shown (the detached window's, else those held);
 * null when there is none, or when older ones are not loaded and it may be among them.
 */
export function firstUnread(state, conversationId, after) {
  const conv = state.conversations[conversationId];
  if (!conv) return null;
  const win = state.windows[conversationId];
  const list = (win ? win.messages : state.messages[conversationId]) ?? [];
  if ((win ?? conv).hasOlder && !(list[0]?.seq <= Math.max(after, attentionAfter(conv)) + 1)) return null;
  return list.find((m) => asksForAttention(conv, m, state, after))?.seq ?? null;
}

/**
 * What the number on a chat counts below `seen` (the last line of its newest ones that was in sight), and is not read: `{count, call}`, null when
 * there is nothing. `count` is 0 where there is no number (a group I only watch); `call` is the first of them that calls me, by its seq, or null.
 */
export function unreadBelow(state, conversationId, seen) {
  const conv = state.conversations[conversationId];
  if (!conv) return null;
  const list = state.messages[conversationId] ?? [];
  const after = Math.max(seen, conv.readSeq, attentionAfter(conv));
  const lines = list.filter((m) => asksForAttention(conv, m, state, after));
  const count = holdsAfter(conv, list, after) ? lines.length : Math.max(conv.unread, lines.length);
  if (count === 0) return null;
  return { count: watchesGroup(conv) ? 0 : count, call: lines.find((m) => callsMe(conv, m, state))?.seq ?? null };
}

/** 群公告 as the service sends it: the message it was published in, what it says, and whether I have seen it; null for none. */
const noticeField = (notice) =>
  Number.isSafeInteger(notice?.seq) && typeof notice.text === "string" && notice.text !== "" ? { seq: notice.seq, text: notice.text, at: notice.at, seen: notice.seen === true } : null;

/** I have seen the notice at `seq`: at once here, before the service knows. One published since is still to be seen. */
export function applyNoticeSeen(state, conversationId, seq) {
  const conv = state.conversations[conversationId];
  if (conv?.notice?.seq !== seq) return state;
  return { ...state, conversations: { ...state.conversations, [conversationId]: { ...conv, notice: { ...conv.notice, seen: true } } } };
}

/**
 * Whether `a` says that I cleared a chat further than `b` does: to a later message, or to the same one again since. (The times are the service's,
 * all of one form.) One where nothing was said yet is cleared up to 0: a private line may stand there.
 */
const clearedFurther = (a, b) =>
  (a?.clearedSeq ?? -1) > (b?.clearedSeq ?? -1) || (a?.clearedSeq >= 0 && a.clearedSeq === b?.clearedSeq && (a.clearedAt ?? "") > (b.clearedAt ?? ""));

/**
 * How far I cleared the chat and when I last did, as `entry` or the conversation held (`prev`) says, whichever is further (an answer may be from
 * before), and when the last of that was said (`clearedNewestAt`: the list keeps the chat in its place by it). No key where I never did.
 */
function clearedField(prev, entry) {
  const { clearedSeq, clearedAt, clearedNewestAt } = clearedFurther(prev, entry) ? prev : entry;
  return Number.isSafeInteger(clearedSeq) ? { clearedSeq, clearedAt: clearedAt ?? null, clearedNewestAt: clearedNewestAt ?? null } : {};
}

/**
 * Whether whisper `w` went when I cleared its chat `conv`: it stands under a message I cleared, and was there by then. One made since is to be
 * seen, though nothing may have been said in between; so is every one where nobody says when I did.
 */
const wentWithChat = (conv, w) => w.afterSeq <= (conv.clearedSeq ?? -Infinity) && Boolean(conv.clearedAt) && w.createdAt !== null && w.createdAt <= conv.clearedAt;

function metadata(entry) {
  const isGroup = entry.type === "group";
  const isAgent = entry.type === "agent";
  const ofAgents = entry.social?.kind === "group";
  return {
    id: entry.id,
    type: entry.type,
    title: entry.title ?? null,
    // A direct chat has no creator role, whatever the entry says.
    creatorId: isGroup || ofAgents ? entry.creatorId ?? null : null,
    // A group's avatar, a group of Agents' too: its change counter, or null without one (the service sends it only when there is one).
    avatarVersion: (isGroup || ofAgents) && isVersion(entry.avatarVersion) ? entry.avatarVersion : null,
    myRole: entry.myRole,
    // Watching because the creator took me out and left my Agents in: the way back is an invitation.
    removed: entry.removed === true,
    muted: entry.muted === true,
    pinned: entry.pinned === true,
    markedUnread: entry.markedUnread === true,
    hiddenSeq: Number.isSafeInteger(entry.hiddenSeq) ? entry.hiddenSeq : null,
    notice: noticeField(entry.notice),
    seatVersion: entry.seatVersion ?? 1,
    joinedSeq: entry.joinedSeq ?? 0,
    attentionAfterSeq: attentionAfter(entry),
    closed: Boolean(entry.closed),
    peerId: isGroup || isAgent ? null : entry.peerId ?? null,
    // An Agent's conversation: the Agent, and whether it is paused or deleted.
    agentId: isAgent ? entry.agentId ?? null : null,
    gistAt: isAgent && Number.isSafeInteger(entry.gistAt) && entry.gistAt > 0 ? entry.gistAt : null,
    agent: isAgent ? { paused: Boolean(entry.agent?.paused), deleted: Boolean(entry.agent?.deleted) } : null,
    canSend: entry.canSend ?? { ok: false, reason: "closed" },
    members: entry.members ?? [],
    createdAt: entry.createdAt ?? null,
    // A social conversation: its participants and their Agents (`agent_social` only; nothing owner-only).
    // Its errand (托办; plan A8b, for an observing owner only): what the page reads of the thread, or null for one that is no errand's.
    ...(entry.type === "agent_social" ? { social: entry.social ?? null, errand: errandField(entry.errand) } : {}),
  };
}

const ERRAND_STATES = new Set(["drafting", "holding", "open", "done", "ended"]);
/**
 * S's `errand` as the service sends it (app/service/README.md "Errand fields elsewhere", sync/routes.ts `conversationEntrySchema`, frozen:
 * `{id, state, initiatorId, targetId, nextSide: "initiator" | "target" | null, idle, listening}`), or null. A field out of its shape reads
 * as its safe value: no id, no turn, not idle, not listening.
 */
function errandField(errand) {
  if (!errand || typeof errand !== "object" || typeof errand.id !== "string" || !ERRAND_STATES.has(errand.state)) return null;
  return {
    id: errand.id,
    state: errand.state,
    initiatorId: typeof errand.initiatorId === "string" ? errand.initiatorId : null,
    targetId: typeof errand.targetId === "string" ? errand.targetId : null,
    nextSide: errand.nextSide === "initiator" || errand.nextSide === "target" ? errand.nextSide : null,
    idle: errand.idle === true,
    // A done errand still listens: what is written in S now is passed on (the service's word; never guessed from a time).
    listening: errand.listening === true,
    // An errand to a person (S is P's conversation with X): its own fields (data/personErrand.js); none for an Agent errand.
    ...personErrandFields(errand),
  };
}

// ───────── question cards of S (an errand to a person): the composer's `replyTo` and the page's memory of the cards

const NO_QUESTIONS = { offered: null, pressed: 0, closed: [], awaiting: null, declining: null, declineError: null };
/** What the page remembers of S's question cards (never null). */
export const questionMemory = (state, conversationId) => ({ ...NO_QUESTIONS, ...(state.questions?.[conversationId] ?? {}) });
function putQuestions(state, conversationId, fields) {
  if (!state.conversations[conversationId]) return state;
  return { ...state, questions: { ...(state.questions ?? {}), [conversationId]: { ...questionMemory(state, conversationId), ...fields } } };
}

/**
 * The card the composer's next message answers (`errandId`), or none (null: the chip's ×). `offered`: put on by itself as the card opened
 * over an empty box (state/questionOpen.js) — remembered, so the chip P took off is never put back on by itself.
 */
export function setReplyTo(state, conversationId, errandId, { offered = false, pressed = false } = {}) {
  if (!state.conversations[conversationId]) return state;
  const id = typeof errandId === "string" && errandId !== "" ? errandId : null;
  const replyTo = id === null ? without(state.replyTo ?? {}, conversationId) : { ...(state.replyTo ?? {}), [conversationId]: id };
  const next = (state.replyTo?.[conversationId] ?? null) === id ? state : { ...state, replyTo };
  if (id === null || !(offered || pressed)) return next;
  // (Pressed: 「回复这个问题」 on the card — counted, so the composer takes the focus for it; it also counts as the card's chip offered.)
  return putQuestions(next, conversationId, { offered: id, ...(pressed ? { pressed: (questionMemory(state, conversationId).pressed ?? 0) + 1 } : {}) });
}

/**
 * A question this page learned is closed (its 不回答 answered, or a reply or 不回答 refused `errand_closed`): closed here for the session,
 * whatever a later snapshot of S says of it. Its 不回答 window, if any, is over.
 */
export function closeQuestion(state, conversationId, errandId) {
  const held = questionMemory(state, conversationId);
  if (held.closed.includes(errandId) && held.declining !== errandId) return state;
  return putQuestions(state, conversationId, {
    closed: held.closed.includes(errandId) ? held.closed : [...held.closed, errandId],
    declining: held.declining === errandId ? null : held.declining,
  });
}

/** 不回答 pressed: the card reads declined here at once, the request waits for its 撤销 window (actions.js `declineErrand`). */
export const markDeclining = (state, conversationId, errandId) => putQuestions(state, conversationId, { declining: errandId, declineError: null });
/** 撤销, or the request refused (`error`, said on the card): the card is open again. */
export function clearDeclining(state, conversationId, errandId, error = null) {
  if (questionMemory(state, conversationId).declining !== errandId) return state;
  return putQuestions(state, conversationId, { declining: null, declineError: error ? { errandId, error } : null });
}

/**
 * An opening pushed before S's word on its errand (S's `errand` names another, or none): the card waits for that word (no state yet) and
 * S is fetched (data/sync.js). Only X's opening (data/personErrand.js `openingOf`), in a social conversation.
 */
function awaitOpening(state, conv, wire) {
  if (conv.type !== "agent_social") return state;
  const id = openingOf(wire, conv.social);
  if (id === null || conv.errand?.id === id) return state;
  return putQuestions(state, conv.id, { awaiting: id });
}
/** S's word on its errand came (a fetch of S, a sync): no opening waits for it any more. */
function noneAwaiting(state, conversationId) {
  return state.questions?.[conversationId]?.awaiting ? putQuestions(state, conversationId, { awaiting: null }) : state;
}

// ───────── avatar versions

const isVersion = (v) => Number.isSafeInteger(v) && v >= 0;

/** Raises `id`'s version to `version` (never lowers it): an answer may be older than a push already applied. */
function raiseVersion(versions, id, version) {
  if (typeof id !== "string" || !isVersion(version) || (versions[id] ?? -1) >= version) return versions;
  return { ...versions, [id]: version };
}

function raiseVersionsOf(versions, principals) {
  let next = versions;
  for (const p of principals) if (p && typeof p.id === "string") next = raiseVersion(next, p.id, p.avatarVersion);
  return next;
}

/**
 * `state` with `change` made to every entry this page holds of principal `id`: its own, those of the last `/api/social` (a friend I have no
 * conversation with is held there alone), those of who waits on my Agents, and those of the Agents I or my Agents asked. (`change` gives
 * back the same entry when nothing changes.)
 */
function eachEntryOf(state, id, change) {
  let next = state;
  const entry = next.principals[id];
  if (entry && change(entry) !== entry) next = { ...next, principals: { ...next.principals, [id]: change(entry) } };
  const one = (p) => (p?.id === id ? change(p) : p);
  const list = (people) => (Array.isArray(people) && people.some((p) => one(p) !== p) ? people.map(one) : people);
  const rowsOf = (rows, key, idOf = (r) => r?.[key]?.id) => {
    const now = (r) => (r?.[key] && idOf(r) === id ? change(r[key]) : r?.[key]);
    return Array.isArray(rows) && rows.some((r) => now(r) !== r?.[key]) ? rows.map((r) => (now(r) === r?.[key] ? r : { ...r, [key]: now(r) })) : rows;
  };
  const social = next.social;
  if (social) {
    const changed = { friends: list(social.friends), blocked: list(social.blocked), incoming: rowsOf(social.incoming, "principal"), outgoing: rowsOf(social.outgoing, "principal") };
    if (Object.entries(changed).some(([key, value]) => value !== social[key])) next = { ...next, social: { ...social, ...changed } };
  }
  const contacts = next.agentContacts;
  if (contacts) {
    const waiting = rowsOf(contacts.waiting, "subject");
    const mine = rowsOf(contacts.mine, "agent", (r) => r.agentId);
    if (waiting !== contacts.waiting || mine !== contacts.mine) next = { ...next, agentContacts: { ...contacts, waiting, mine } };
  }
  return next;
}

/**
 * The Agent of a row that says its id beside it (`{agentId, agent}`: a request of mine, or of an Agent of mine), as an entry like any other;
 * null for anything else, and where the service names the Agent to me no more.
 */
export const agentOfRow = (row) => (typeof row?.agentId === "string" && row.agent && typeof row.agent === "object" ? { ...row.agent, id: row.agentId } : null);

/** The entry this page holds of principal `id`: its own, else one `eachEntryOf` reaches (the last `/api/social`, the requests on and of my Agents), or me; null when it holds none. */
export function heldEntryOf(state, id) {
  const { friends = [], blocked = [], incoming = [], outgoing = [] } = state.social ?? {};
  const { waiting = [], mine = [] } = state.agentContacts ?? {};
  const rows = [...[...incoming, ...outgoing].map((r) => r?.principal), ...waiting.map((r) => r?.subject), ...mine.map(agentOfRow)];
  return state.principals[id] ?? [...friends, ...blocked, ...rows, state.me].find((p) => p?.id === id) ?? null;
}

/**
 * What a principal is called now, by the latest word on it (a `principal` push of a rename — an Agent's full handle follows its owner's —, or
 * an answer nothing later is held of: data/order.js `holdNames`): set wherever the principal is held — every entry, my Agent's record (which
 * keeps it as `agentKey`), me. Not a string: no change.
 */
function setPrincipalWord(state, principalId, word, key, agentKey = key) {
  if (typeof principalId !== "string" || typeof word !== "string" || word === "") return state;
  let next = eachEntryOf(state, principalId, (p) => (p[key] === word ? p : { ...p, [key]: word }));
  const agent = next.agents?.[principalId];
  if (agent && agent[agentKey] !== word) next = { ...next, agents: { ...next.agents, [principalId]: { ...agent, [agentKey]: word } } };
  if (next.me?.id === principalId && next.me[key] !== word) next = { ...next, me: { ...next.me, [key]: word } };
  return next;
}
export const setPrincipalHandle = (state, principalId, handle) => setPrincipalWord(state, principalId, handle, "handle");
export const setPrincipalName = (state, principalId, name) => setPrincipalWord(state, principalId, name, "displayName", "name");

/**
 * My 备注名 for principal `principalId` as it is now (`remark`; null: removed) — the answer to my own change (`PUT …/remark`), or a
 * `remark` push of it (another device of mine): set wherever this page holds that principal (`eachEntryOf`), and remembered for somebody it
 * holds nowhere (`remarks`). Anything else: no change.
 */
export function applyRemark(state, principalId, remark) {
  if (typeof principalId !== "string" || !(remark === null || typeof remark === "string")) return state;
  const id = principalId.toLowerCase();
  const kept = typeof remark === "string" && remark !== "" ? remark : null;
  const withRemark = (p) => {
    if ((p.remark ?? null) === kept) return p;
    return kept !== null ? { ...p, remark: kept } : without(p, "remark");
  };
  const next = eachEntryOf(state, id, withRemark);
  return next.remarks?.[id] === kept ? next : { ...next, remarks: { ...next.remarks, [id]: kept } };
}

/**
 * My handle, changed (`PATCH /api/me`): me, my entry, and my Agents' full handles (`<my handle>.<name part>`), at once —
 * the pushes that follow say the same.
 */
export function applyMyHandle(state, handle) {
  if (!state.me || typeof handle !== "string" || handle === "") return state;
  const old = state.me.handle;
  let next = setPrincipalHandle(state, state.me.id, handle);
  const mine = (h) => typeof h === "string" && h.startsWith(`${old}.`);
  for (const [id, p] of Object.entries(next.principals)) {
    if (p?.kind === "agent" && p.ownerId === state.me.id && mine(p.handle)) next = setPrincipalHandle(next, id, `${handle}.${p.handle.slice(old.length + 1)}`);
  }
  for (const [id, a] of Object.entries(next.agents ?? {})) {
    if (mine(a?.handle)) next = setPrincipalHandle(next, id, `${handle}.${a.handle.slice(old.length + 1)}`);
  }
  return next;
}

/** A `principal` push: someone's avatar changed. The push is the latest word, so it sets the version. */
export function setAvatarVersion(state, principalId, version) {
  if (typeof principalId !== "string" || !isVersion(version) || state.avatarVersions[principalId] === version) return state;
  return { ...state, avatarVersions: { ...state.avatarVersions, [principalId]: version } };
}

// ───────── an Agent's look (形象, design 2026-12-07 §5-6)

/** A look's revision as the wire says it (`lookRevision`): a positive whole number, else 0 — absent is 0, "none for you". */
export const lookRevisionOf = (value) => (Number.isSafeInteger(value) && value > 0 ? value : 0);

/** The revision of my own Agent's look as its record says it (`look`: null, or none: 0). */
const ownLookRevision = (look) => (look && look.state !== "none" ? lookRevisionOf(look.revision) : 0);

/** Sets one Agent's look revision (the latest word); the same state when nothing changes. */
function putLookRevision(state, agentId, revision) {
  const held = state.lookRevisions ?? {};
  if (held[agentId] === revision) return state;
  return { ...state, lookRevisions: { ...held, [agentId]: revision } };
}

/**
 * The Agents an answer names (a sync's or a read's principals, a card, a search's entries): each one's `lookRevision`, absent as 0 —
 * the answer was made for this reader (`lookRevisionSql`), and a record is replaced whole, never merged. People are not looked at, nor
 * an Agent a later word was had on (`newer(id)`, data/order.js: a push since the request was sent).
 */
export function applyLooks(state, entries, newer = () => false) {
  let next = state;
  for (const p of entries ?? []) {
    if (p && typeof p.id === "string" && p.kind === "agent" && !newer(p.id)) next = putLookRevision(next, p.id, lookRevisionOf(p.lookRevision));
  }
  return next;
}

/** The entries a search answer lists that may be Agents' cards (its circle's, the exact Agent, the exact person's Agents), unchecked. */
export const searchedEntries = (answer) => [
  ...(Array.isArray(answer?.circle) ? answer.circle : []),
  answer?.exact?.agent,
  ...(Array.isArray(answer?.exact?.agents) ? answer.exact.agents : []),
];

/**
 * A `principal` push: a look push always carries `lookRevision` (0: none for you now, an open viewer closes); an avatar or handle push
 * carries it only when it is above 0, so there its absence is 0 too — for an Agent whose look is held (a person's push changes nothing).
 */
export function setLookRevision(state, principalId, revision) {
  if (typeof principalId !== "string") return state;
  if (revision === undefined && !(principalId in (state.lookRevisions ?? {}))) return state;
  return putLookRevision(state, principalId, lookRevisionOf(revision));
}

/** My Agent's look as an answer of its own routes gave it (`PUT`/`DELETE …/look`: `{look}`): its record and its revision follow. */
export function applyAgentLook(state, agentId, look) {
  const agent = state.agents?.[agentId];
  const kept = look && typeof look === "object" ? look : null;
  const next = agent ? { ...state, agents: { ...state.agents, [agentId]: { ...agent, look: kept } } } : state;
  return putLookRevision(next, agentId, ownLookRevision(kept));
}

// ───────── a reply in progress (runs and their streams)

/**
 * Whether `m` is a message of the conversation's Agent (its reply), not a notice. An errand's report (`report`, 托办) is never a reply:
 * it is delivered by the outbox, not posted by a run the owner is shown, so it neither ends nor hides a reply being written (fix round 1,
 * finding 3).
 */
// (An answer said at the desk, `desk`, is no reply of a run here: it was recorded without one.)
const fromAgent = (conv, m) => conv.type === "agent" && Boolean(conv.agentId) && m.senderId === conv.agentId && m.kind !== "system" && m.report !== true && m.desk !== true;

/**
 * Messages arrived while the conversation's run is running; is one of them its reply (one run at a time, posted before
 * the run ends)? Then its stream is dropped and the run is marked posted, so no later delta brings the bubble back.
 * A pushed message (`pushed`: a push, also a duplicate of one already held) is in order with the run's push: any
 * message of the Agent after it is the reply. Messages from a snapshot or a page (sync, catch-up, history) are not in
 * that order: there the reply is a message of the Agent after the run's `since`. An acknowledgement (`ack`: what the
 * Agent said before it looked something up, posted as its own message while the reply goes on) is never the reply: a
 * pushed one only takes the place of what was streamed so far, and the run goes on being written. So does one that came
 * while this page was away (after `before`, the position when it left): its words stand in the bubble no longer.
 */
function notePosted(state, conversationId, arrived, pushed) {
  return noteGroupPosted(noteRunPosted(state, conversationId, arrived, pushed), conversationId, arrived, pushed);
}

function noteRunPosted(state, conversationId, arrived, pushed) {
  const conv = state.conversations[conversationId];
  const run = state.runs[conversationId];
  if (!conv || !run || run.status !== "running" || run.posted) return state;
  const before = state.streams[run.id]?.before;
  const from = pushed ? 0 : run.since ?? before ?? Infinity;
  const said = arrived.filter((m) => fromAgent(conv, m) && m.seq > from);
  const isReply = said.some((m) => m.ack !== true);
  if (!isReply) return said.length > 0 && (pushed || before !== undefined) ? { ...state, streams: without(state.streams, run.id) } : state;
  return { ...state, runs: { ...state.runs, [conversationId]: { ...run, posted: true } }, streams: without(state.streams, run.id) };
}

/** Whether a group slot is a reply being written: my Agent's run queued or running, or someone else's `replying`. */
const replyingSlot = (slot) => ("run" in slot ? Boolean(slot.run) && isActive(slot.run.status) : slot.state === "replying");

/** Somebody waits for an answer in this page: a message of mine is on its way, or an Agent's reply is queued or being written. */
export const awaitsAnswer = (state) =>
  Object.values(state.pending).some((p) => p.status === "sending") ||
  Object.values(state.runs).some((run) => isActive(run?.status) && !run.unknown) ||
  Object.values(state.groupRuns).some((slots) => Object.values(slots).some((slot) => replyingSlot(slot) && !slot.unknown));

/** The same rule in a group, for each Agent whose reply is being written: a message of that Agent is its reply. */
function noteGroupPosted(state, conversationId, arrived, pushed) {
  const slots = state.groupRuns[conversationId];
  if (!slots || arrived.length === 0) return state;
  let next = null;
  for (const [agentId, slot] of Object.entries(slots)) {
    if (!replyingSlot(slot) || slot.posted) continue;
    const replies = arrived.filter((m) => m.senderId === agentId && m.kind !== "system" && m.ack !== true);
    const isReply = pushed ? replies.length > 0 : typeof slot.since === "number" && replies.some((m) => m.seq > slot.since);
    if (!isReply) continue;
    next ??= { ...slots };
    next[agentId] = { ...slot, posted: true };
  }
  return next ? { ...state, groupRuns: { ...state.groupRuns, [conversationId]: next } } : state;
}

/** The slots of a group, `slots` (an empty map: none at all). */
function putGroupSlots(state, conversationId, slots) {
  const groupRuns = Object.keys(slots).length > 0 ? { ...state.groupRuns, [conversationId]: slots } : without(state.groupRuns, conversationId);
  return { ...state, groupRuns };
}

/** A pushed notice that an Agent left the group, or was taken out of it: its slot goes. */
function dropLeaver(state, conversationId, wire) {
  const event = wire.kind === "system" ? wire.system?.event : null;
  if (event !== "member_left" && event !== "member_removed") return state;
  const slots = state.groupRuns[conversationId];
  const who = wire.system.principalId;
  if (!slots || typeof who !== "string" || !(who in slots)) return state;
  return putGroupSlots(state, conversationId, without(slots, who));
}

/** An owner's run that ended because its Agent was taken out of the group: it stays, saying so, until closed. */
const REMOVED = "agent_removed";

/** Slots of Agents that are not members of the group (as its member list now says) go. */
function pruneGroupSlots(state, conversationId) {
  const slots = state.groupRuns[conversationId];
  const conv = state.conversations[conversationId];
  if (!slots || !conv) return state;
  const members = new Set(conv.members.map((m) => m.id));
  const kept = filterValues(slots, (slot, agentId) => members.has(agentId) || slot.run?.error === REMOVED);
  return Object.keys(kept).length === Object.keys(slots).length ? state : putGroupSlots(state, conversationId, kept);
}

/** A principal entry as an answer names it, keeping the owner known of an Agent when the answer does not say it. */
const withOwner = (held, p) => (typeof p.ownerId !== "string" && typeof held?.ownerId === "string" ? { ...p, ownerId: held.ownerId } : p);

function putConversation(state, conv, list) {
  return {
    ...state,
    conversations: { ...state.conversations, [conv.id]: conv },
    messages: list === undefined ? state.messages : { ...state.messages, [conv.id]: list },
  };
}

// ───────── sync, catch-up, pushes

/**
 * Applies `GET /api/sync`. Conversations it does not list are dropped. A window of fewer than
 * SYNC_WINDOW messages is everything visible (unless `short` names the conversation: `isTail`), so it replaces what is held; any other
 * is merged when it joins up with the held messages and otherwise replaces them (no hole is kept). My own messages
 * confirmed over HTTP after the snapshot are kept either way. Drafts and unsent messages of another
 * account are dropped.
 */
export function applySync(state, sync) {
  const meId = sync.me.id;
  const sameOwner = state.owner === null || state.owner === meId;
  // What was removed while this client was away (a recall, an operator's removal) is not among the newest messages it just read: the
  // service lists the recent removals, and a copy held anywhere, however old, loses its words like on the live push — before anything
  // held is counted below. (With `files` the message stays and loses those alone.)
  for (const r of sync.removed ?? []) state = r.files ? withoutFilesOf(state, r.conversationId, r.seq, r.files) : withoutWords(state, r.conversationId, r.seq, r.recalled === true);
  // A reconnect can miss both gone and the next invitation. A new join loses the old windows,
  // pending reads and private material just as gone would. A different seat on the same stay keeps them.
  for (const entry of sync.conversations) {
    const prev = state.conversations[entry.id];
    if (prev && entry.joinedSeq > prev.joinedSeq) state = applyGone(state, entry.id);
    state = applyCleared(state, entry.id, entry.clearedSeq, entry.clearedAt, entry.clearedNewestAt);
  }
  const windows = new Map();
  for (const m of sync.messages) {
    const list = windows.get(m.conversationId) ?? [];
    list.push(m);
    windows.set(m.conversationId, list);
  }

  const principals = { ...state.principals };
  const avatarVersions = { ...state.avatarVersions };
  for (const p of sync.principals) {
    principals[p.id] = withOwner(principals[p.id], p);
    if (isVersion(p.avatarVersion)) avatarVersions[p.id] = p.avatarVersion;
  }
  if (isVersion(sync.me.avatarVersion)) avatarVersions[meId] = sync.me.avatarVersion;
  const socialOn = sync.social?.enabled === true;
  const agentGroups = socialOn && sync.social?.groups === true;
  const viewer = { ...state, me: sync.me, principals, socialOn, agentGroups };
  const short = new Set(sync.short);

  const conversations = {};
  const messages = {};
  sync.conversations.forEach((entry, index) => {
    const prev = state.conversations[entry.id];
    const held = prev ? state.messages[entry.id] ?? [] : [];
    const incoming = withoutOthersPrivate(viewer, entry.type, (windows.get(entry.id) ?? []).sort((a, b) => a.seq - b.seq));
    const inWindow = new Set(incoming.map((m) => m.seq));
    const complete = incoming.length < SYNC_WINDOW && !short.has(entry.id);
    const joins = Boolean(prev) && !complete && incoming.length > 0 && incoming[0].seq <= prev.position + 1;
    const kept = joins ? held : held.filter((m) => inWindow.has(m.seq) || m.seq > entry.lastSeq);
    const list = mergeBySeq(kept, incoming);
    const cleared = clearedField(prev, entry);
    const floor = cleared.clearedSeq ?? 0;
    let hasOlder;
    if (complete) hasOlder = false;
    else if (joins && held.length > 0 && held[0].seq < incoming[0].seq) hasOlder = prev.hasOlder;
    else hasOlder = (list[0]?.seq ?? entry.lastSeq + 1) > floor + 1;

    const position = advance(list, Math.max(floor, entry.lastSeq, joins || complete ? prev?.position ?? 0 : 0));
    const readsInFlight = prev?.readsInFlight ?? 0;
    const conv = {
      ...metadata(entry),
      ...cleared,
      lastSeq: Math.max(floor, entry.lastSeq),
      readSeq: entry.readSeq,
      serverReadSeq: entry.readSeq,
      readsInFlight,
      peerReadSeq: entry.peerReadSeq ?? null,
      position,
      hasOlder,
      syncIndex: index,
    };
    if (readsInFlight > 0 && prev.readSeq > entry.readSeq) {
      // My read request is not answered yet: keep showing its marker until it is (markReadDone).
      conv.readSeq = prev.readSeq;
    }
    takeReading(conv, entry, list, viewer);
    if (prev?.peerReadSeq != null && (conv.peerReadSeq === null || prev.peerReadSeq > conv.peerReadSeq)) conv.peerReadSeq = prev.peerReadSeq;
    conversations[entry.id] = conv;
    messages[entry.id] = list;
  });

  const dropped = Object.keys(state.conversations).filter((id) => !(id in conversations));
  const pending = sameOwner ? filterValues(state.pending, (p) => p.conversationId in conversations) : {};
  const drafts = sameOwner ? filterValues(state.drafts, (_text, id) => id in conversations) : {};
  const staged = sameOwner ? filterValues(state.staged ?? {}, (_s, id) => id in conversations) : {};
  // The composer's question and what is remembered of S's cards stay with their conversation; the snapshot says what S's errand is, so no
  // opening waits for that word any more.
  const replyTo = sameOwner ? filterValues(state.replyTo ?? {}, (_r, id) => id in conversations) : {};
  const questions = sameOwner ? filterValues(state.questions ?? {}, (_q, id) => id in conversations) : {};
  for (const [id, q] of Object.entries(questions)) if (q.awaiting) questions[id] = { ...q, awaiting: null };
  const detached = filterValues(state.windows, (_w, id) => id in conversations);
  // A conversation that is gone takes its run, stream and dismissed run with it.
  const runs = filterValues(state.runs, (_run, id) => id in conversations);
  const runIds = new Set(Object.values(runs).map((r) => r?.id));
  const streams = filterValues(state.streams, (_s, runId) => runIds.has(runId));
  let next = {
    ...state,
    me: sync.me,
    owner: meId,
    synced: true,
    socialOn,
    agentGroups,
    principals,
    avatarVersions,
    conversations,
    messages,
    pending,
    drafts,
    staged,
    replyTo,
    questions,
    takenBack: sameOwner ? filterValues(state.takenBack ?? {}, (_t, id) => id in conversations) : {},
    windows: detached,
    recalls: sameOwner ? filterValues(state.recalls ?? {}, (_set, id) => id in conversations) : {},
    hiddenByOperator: sameOwner ? filterValues(state.hiddenByOperator ?? {}, (_set, id) => id in conversations) : {},
    hiddenFiles: sameOwner ? filterValues(state.hiddenFiles ?? {}, (_set, id) => id in conversations) : {},
    stays: bumpStays(state.stays, dropped),
    takenOut: sync.takenOut ?? [],
    runs,
    streams,
    dismissed: filterValues(state.dismissed, (_runId, id) => id in conversations),
    // A group that is gone takes its Agents' replies with it; so does an Agent no longer among its members.
    groupRuns: filterValues(state.groupRuns, (_slots, id) => holdsGroupRuns(conversations[id]?.type)),
    // My whispers: the answered and expired ones of the conversations kept stay; the open ones are this snapshot's.
    whispers: answeredWhispers(state.whispers ?? {}, conversations),
    // The looks of the Agents this snapshot names are its word; those of Agents it does not name (a card's) stay as last said.
    lookRevisions: sameOwner ? state.lookRevisions ?? {} : {},
    remarks: sameOwner ? state.remarks ?? {} : {},
  };
  // Reconnecting also updates detached history and search results outside the latest page.
  for (const m of sync.messages) {
    if (m.removed) next = withoutWords(next, m.conversationId, m.seq, m.recalled === true);
    // The snapshot can include the drawing without the older source. Its detached copy needs the fresh source list too.
    else if (m.kind === "text" && m.attachment && next.windows[m.conversationId]?.messages.some(row => row.seq === m.seq && row.attachment?.from)) {
      next = applyMessageUpdate(next, m);
    }
    if (m.replyTo?.recalled) next = withoutWords(next, m.conversationId, m.replyTo.seq, true);
  }
  next = applyLooks(next, sync.principals);
  next = putWhispers(next, sync.whispers);
  next = placeGreetings(next, state.greetings);
  for (const id of Object.keys(next.groupRuns)) next = pruneGroupSlots(next, id);
  // The Agent's reply may have come with this snapshot (its push then reads as a duplicate).
  for (const id of new Set([...Object.keys(runs), ...Object.keys(next.groupRuns)])) next = notePosted(next, id, windows.get(id) ?? [], false);
  // (An unsent message of mine the snapshot shows stored is that message: `settleUnsent`.)
  for (const id of new Set(Object.values(next.pending).map((p) => p.conversationId))) next = settleUnsent(unquoted(next, id), id);
  return next;
}

/** A new topic closes the failure shown before it, as its owner's 关闭提示 does: the message it left unanswered is out of what the Agent is shown. */
const topicBegan = (state, wire) => {
  const held = state.runs[wire.conversationId];
  const began = state.conversations[wire.conversationId]?.type === "agent" && wire.kind === "system" && wire.system?.event === "topic_reset";
  return began && held?.status === "failed" ? dismissRunOf(state, wire.conversationId, held.id) : state;
};

/**
 * Applies one pushed message by the seq rule: `seq <= position` is a duplicate; `position + 1` is
 * appended; beyond that is a gap to repair with catch-up from the position (nothing is appended).
 * A duplicate still counts as the Agent's reply in push order (its copy came with a snapshot first); and a pushed
 * duplicate that carries a `via` I may keep — my Agent's reply pushed again once its run is charged — or my own message carrying
 * `refused` (a limit refused a call of it at admission) replaces the copy held (`chargedCopy`).
 * `pushed: false` for a message of a catch-up page (not in push order).
 * @returns {{state, gap?: {conversationId: string, from: number}, unknown?: string}}
 */
export function applyMessage(state, wire, { pushed = true } = {}) {
  const id = wire.conversationId;
  const conv = state.conversations[id];
  if (!conv) return { state, unknown: id };
  if (wire.seq <= conv.position) return { state: pushed ? notePosted(chargedCopy(state, conv, wire), id, [wire], true) : state };
  if (wire.seq > conv.position + 1) return { state, gap: { conversationId: id, from: conv.position } };
  const list = mergeBySeq(state.messages[id] ?? [], withoutOthersPrivate(state, conv.type, [wire]));
  const position = advance(list, wire.seq);
  const updated = { ...conv, position, lastSeq: Math.max(conv.lastSeq, position) };
  if (conv.type === "agent" && wire.kind === "system" && wire.system?.event === "topic_reset") updated.gistAt = null;
  countArrivals(updated, list, state, conv.position);
  const posted = notePosted(putConversation(state, updated, list), id, [wire], pushed);
  // (Only a push is in order with the run pushes: a catch-up page may hold a leave from before the Agent came back.)
  const next = pushed ? topicBegan(posted, wire) : posted;
  return { state: awaitOpening(settleUnsent(pushed ? dropLeaver(next, id, wire) : next, id), conv, wire) };
}

/**
 * Whether the held message `m` can be what the unsent entry `p` became before its answer said so: mine, not of this page (no clientTxn),
 * after the entry was made, with the same content. Files decide it (their ids are carried by one message only, an album's in the same
 * order); the same words do not — they may have been said twice.
 */
export function isTwin(state, m, p) {
  if (m.senderId !== state.me?.id || m.clientTxn || !(m.seq > p.afterSeq)) return false;
  if (p.attachments) return Array.isArray(m.attachments) && m.attachments.length === p.attachments.length && m.attachments.every((f, i) => f?.id === p.attachments[i].id);
  if (p.attachment) return m.attachment?.id === p.attachment.id;
  if (p.file) return false;
  return m.kind === "text" && m.text === p.text && (m.replyTo?.seq ?? null) === (p.replyToSeq ?? null);
}

const twinOf = (state, p) => (state.messages[p.conversationId] ?? []).find((m) => isTwin(state, m, p)) ?? null;

/** The held message the unsent files of `clientTxn` became (their push came, their answer did not), or null (fix round 1, F4). */
export function heldFilesTwin(state, clientTxn) {
  const p = state.pending[clientTxn];
  return p?.attachments || p?.attachment ? twinOf(state, p) : null;
}

/**
 * An unsent message of mine that no attempt is sending now, while a message held can be it (a push, a sync or a catch-up brought it after
 * its answer and the lookup were both lost). Files are that message: the entry goes, never a failed card beside it (finishing T7). A text
 * whose answer was lost is asked about again, by its key (`checking`: no message says which send it came of, only the lookup does); one
 * refused outright stays.
 */
function settleUnsent(state, conversationId) {
  let pending = state.pending;
  for (const p of Object.values(state.pending)) {
    if (p.conversationId !== conversationId || p.status === "sending" || !twinOf(state, p)) continue;
    if (p.attachments || p.attachment) pending = without(pending, p.clientTxn);
    else if (p.lost && p.status === "failed") pending = { ...pending, [p.clientTxn]: { ...p, status: "checking", lost: "unknown" } };
  }
  return pending === state.pending ? state : { ...state, pending };
}

/**
 * Applies a `POST /api/sync/catchup` answer: drops the `gone` conversations and appends each
 * conversation's continuation, advancing the position message by message. Within one stay the
 * continuation starts at position + 1, or after what the answer says I `cleared` meanwhile; a later start means I was removed and
 * added again while away, so what is held from before it belongs to the earlier stay and is dropped. Leave `joinedSeq` to
 * `/api/sync` (sync.js requests one whenever a stay counter moves): advancing it here would hide the
 * new stay from `applySync`'s `entry.joinedSeq > prev.joinedSeq` check and leave the earlier stay's
 * drafts and failed sends behind.
 */
export function applyCatchup(state, response) {
  let next = state;
  for (const id of response.gone ?? []) next = applyGone(next, id);
  for (const [id, { seq, at }] of Object.entries(response.cleared ?? {})) next = applyCleared(next, id, seq, at);
  for (const wire of response.messages ?? []) {
    const conv = next.conversations[wire.conversationId];
    if (!conv || wire.seq <= conv.position) continue;
    if (wire.seq > conv.position + 1) {
      const later = (next.messages[conv.id] ?? []).filter((m) => m.seq >= wire.seq);
      const from = wire.seq - 1;
      const fresh = groupSeat(conv) ? {
        attentionAfterSeq: from, seatVersion: 1, readSeq: 0, serverReadSeq: 0, unread: 0, muted: false, pinned: false, markedUnread: false, hiddenSeq: null, unreadMentions: 0, watchSeq: 0, countedThrough: 0,
      } : {};
      next = startNewStay(putConversation(next, { ...conv, ...fresh, position: from, hasOlder: false }, later), conv.id);
    }
    next = applyMessage(next, wire, { pushed: false }).state;
  }
  // My whispers there: the open ones, and those made or answered since the position.
  return { state: putWhispers(next, response.whispers) };
}

/**
 * I cleared the chat up to `seq` (清空聊天记录) at `at`, here or on another device of mine: what was said until then is not held any more, nor are
 * the private lines that stood under it then, and no answer still on its way brings any of it back (`withoutRemoved`, `putWhispers`). Nor is what
 * tells of a reply to it that failed: whether that one failed since, and so is still to be told of, the service is asked (sync.js). A reply being
 * written goes on. The position goes along, for what this page had not got to is not to be asked for. The chat's settings, its 群公告, the words
 * in its composer and its messages not sent yet stay. `newestAt`: when the last of it was said, as the service says; without it, as the lines held
 * tell. It only ever moves on: to a later message, or under the same one to what came since (`clearedFurther`).
 */
export function applyCleared(state, conversationId, seq, at, newestAt) {
  const conv = state.conversations[conversationId];
  if (!conv || !clearedFurther({ clearedSeq: seq, clearedAt: at }, conv)) return state;
  const held = state.messages[conversationId] ?? [];
  const list = leftAfter(held, seq);
  const gone = held.filter((m) => m.seq <= seq);
  const said = gone.findLast((m) => m.kind !== "system")?.createdAt;
  const updated = {
    ...conv,
    clearedSeq: seq,
    clearedAt: at ?? null,
    clearedNewestAt: newestAt ?? said ?? conv.clearedNewestAt ?? gone.at(-1)?.createdAt ?? null,
    position: Math.max(conv.position, seq),
    lastSeq: Math.max(conv.lastSeq, seq),
    markedUnread: false,
    // (Back on the list by a line that goes now: it stays on it.)
    hiddenSeq: isOffList(conv, held, state) ? conv.hiddenSeq : null,
  };
  updated.hasOlder = conv.hasOlder && beginsAt(updated, list) > seq + 1;
  if (watchesGroup(conv)) updated.watchSeq = conv.watchSeq > seq ? conv.watchSeq : 0;
  else countUnread(updated, list, state);
  let next = putConversation(state, updated, list);
  const win = state.windows[conversationId];
  const shown = leftAfter(win?.messages ?? [], seq);
  if (shown.length > 0) next.windows = { ...state.windows, [conversationId]: { ...win, messages: shown, hasOlder: win.hasOlder && shown[0].seq > seq + 1 } };
  else next = closeWindow(next, conversationId);
  const whispers = filterValues(state.whispers?.[conversationId] ?? {}, (w) => !wentWithChat(updated, w));
  next.whispers = Object.keys(whispers).length > 0 ? { ...state.whispers, [conversationId]: whispers } : without(state.whispers ?? {}, conversationId);
  const takenBack = state.takenBack?.[conversationId];
  if (takenBack) next.takenBack = { ...state.takenBack, [conversationId]: filterValues(takenBack, (_words, of) => Number(of) > seq) };
  const run = state.runs[conversationId];
  // (One that a push told of says what it answers.)
  if (run?.status === "failed" && !(run.since > seq)) next.runs = { ...state.runs, [conversationId]: null };
  const slots = state.groupRuns[conversationId];
  if (slots) next = putGroupSlots(next, conversationId, filterValues(slots, (slot) => slot.state !== "unavailable" && !["failed", "cancelled"].includes(slot.run?.status)));
  return unquoted(next, conversationId);
}

/** What is not sent yet in a chat, without its quote of a message I cleared: the service takes no quote of one I cannot see. */
function unquoted(state, conversationId) {
  const cleared = clearedSeqOf(state, conversationId);
  const gone = (seq) => seq !== null && seq <= cleared;
  let next = gone(stagedOf(state, conversationId).quote) ? setStagedQuote(state, conversationId, null) : state;
  for (const p of Object.values(next.pending)) {
    if (p.conversationId === conversationId && gone(p.replyToSeq ?? null)) next = { ...next, pending: { ...next.pending, [p.clientTxn]: { ...p, replyToSeq: null } } };
  }
  return next;
}

/**
 * "Not a member now": the conversation, its messages, unsent messages, draft, run and stream (a group: its Agents'
 * replies) go; a new stay starts.
 * Idempotent.
 */
export function applyGone(state, conversationId) {
  if (!(conversationId in state.conversations)) return state;
  const run = state.runs[conversationId];
  return {
    ...state,
    conversations: without(state.conversations, conversationId),
    messages: without(state.messages, conversationId),
    pending: filterValues(state.pending, (p) => p.conversationId !== conversationId),
    drafts: without(state.drafts, conversationId),
    staged: without(state.staged ?? {}, conversationId),
    replyTo: without(state.replyTo ?? {}, conversationId),
    questions: without(state.questions ?? {}, conversationId),
    takenBack: without(state.takenBack ?? {}, conversationId),
    windows: without(state.windows, conversationId),
    recalls: without(state.recalls ?? {}, conversationId),
    hiddenByOperator: without(state.hiddenByOperator ?? {}, conversationId),
    hiddenFiles: without(state.hiddenFiles ?? {}, conversationId),
    stays: bumpStays(state.stays, [conversationId]),
    runs: without(state.runs, conversationId),
    streams: run ? without(state.streams, run.id) : state.streams,
    dismissed: without(state.dismissed, conversationId),
    groupRuns: without(state.groupRuns, conversationId),
    whispers: without(state.whispers ?? {}, conversationId),
  };
}

/** What a `gone` says of it: somebody took me out (`takenOut`: {title}), which I am told until I say 知道了 — or, without it, nothing (any more). */
export function applyTakenOut(state, conversationId, takenOut = null) {
  const held = state.takenOut ?? [];
  const rest = held.filter((t) => t.conversationId !== conversationId);
  if (!takenOut) return rest.length === held.length ? state : { ...state, takenOut: rest };
  return { ...state, takenOut: [{ conversationId, title: takenOut.title ?? null }, ...rest] };
}

/**
 * Refreshes one held conversation (from `GET /api/conversations/:id`), its number too. The answer
 * can be ahead of the pushes (countedThrough prevents counting those twice), or behind (include the
 * messages already here beyond that answer). Neither is a reason to move the history position.
 */
export function applyConversation(state, entry) {
  const held = state.conversations[entry.id];
  if (!held) return state;
  if (entry.joinedSeq < held.joinedSeq || entry.seatVersion < held.seatVersion) return state;
  state = applyCleared(state, entry.id, entry.clearedSeq, entry.clearedAt, entry.clearedNewestAt);
  const prev = state.conversations[entry.id];
  const readSeq = Math.max(prev.readSeq, entry.readSeq ?? 0);
  const list = state.messages[entry.id] ?? [];
  const peerReadSeq = entry.peerReadSeq == null ? prev.peerReadSeq : Math.max(prev.peerReadSeq ?? 0, entry.peerReadSeq);
  const conv = {
    ...prev,
    ...metadata(entry),
    ...clearedField(prev, entry),
    createdAt: entry.createdAt ?? prev.createdAt,
    lastSeq: Math.max(prev.lastSeq, entry.lastSeq ?? 0),
    readSeq,
    serverReadSeq: Math.max(prev.serverReadSeq, entry.readSeq ?? 0),
    peerReadSeq,
  };
  takeReading(conv, entry, list, state);
  // The answer can be from before a removal this device was told of: where every line is held, the lines say it.
  if (!watchesGroup(conv) && holdsAfter(conv, list, Math.max(conv.readSeq, attentionAfter(conv)))) countUnread(conv, list, state);
  const next = putConversation(state, conv);
  // An Agent no longer among the members has no reply here any more. (S's word on its errand: no opening waits for it now.)
  return noneAwaiting(pruneGroupSlots(next, entry.id), entry.id);
}

/** Member ids of a held conversation that no principal entry names. */
export function unknownMembers(state, conversationId) {
  const conv = state.conversations[conversationId];
  return conv ? conv.members.map((m) => m.id).filter((id) => !(id in state.principals)) : [];
}

/** The answer of `GET /api/agent-contacts` (`mine`, `waiting`), kept as the service said it; anything else is no answer. */
export function applyAgentContacts(state, contacts) {
  const ok = contacts && Array.isArray(contacts.mine) && Array.isArray(contacts.waiting);
  return { ...state, agentContacts: ok ? { mine: contacts.mine, waiting: contacts.waiting } : state.agentContacts };
}

export function applySocial(state, social) {
  const named = social ? [...(social.friends ?? []), ...(social.blocked ?? [])] : [];
  for (const r of [...(social?.incoming ?? []), ...(social?.outgoing ?? [])]) named.push(r?.principal);
  return { ...state, social, avatarVersions: raiseVersionsOf(state.avatarVersions, named) };
}

/**
 * Adds the people a message read names: the `principals` of history, single-message and search answers (a map
 * by id, the same public shape as in /api/sync; an array is accepted too). Absent or malformed: no change.
 */
export function applyPrincipals(state, principals) {
  const list = Array.isArray(principals) ? principals : principals && typeof principals === "object" ? Object.values(principals) : [];
  const valid = list.filter((p) => p && typeof p.id === "string" && typeof p.handle === "string" && typeof p.displayName === "string");
  if (valid.length === 0) return state;
  const next = { ...state.principals };
  for (const p of valid) next[p.id] = withOwner(next[p.id], p);
  return applyLooks({ ...state, principals: next, avatarVersions: raiseVersionsOf(state.avatarVersions, valid) }, valid);
}

/** The seq a list of this conversation's messages begins with; nothing held begins after the position. */
const beginsAt = (conv, list) => list[0]?.seq ?? conv.position + 1;

/** Whether there is more to load before `from`, where a page of older messages begins (null: nothing before it, so the page says). */
const olderLeft = (conv, from) => (from ?? 0) > (conv.clearedSeq ? conv.clearedSeq + 1 : 0);

/** The first seq shown: of the detached window, else of the messages held. An older page is asked for before it. */
export function shownFrom(state, conversationId) {
  const conv = state.conversations[conversationId];
  return conv ? beginsAt(conv, state.windows[conversationId]?.messages ?? state.messages[conversationId] ?? []) : null;
}

/**
 * Prepends the page of messages before `before` (`GET /api/conversations/:id/messages?before=`; not given: before the first one held) and adds
 * the people it names. Whose page it is, is told by where it lies, not by what was shown when it was asked for: it goes to each list it
 * touches, the messages held and the detached window, and where it touches both they are one from then on. A page that touches neither is
 * nobody's: the same state. (A message of mine may be in it: `settleUnsent`.)
 */
export function applyOlder(state, conversationId, page, before) {
  const conv = state.conversations[conversationId];
  if (!conv) return state;
  const held = state.messages[conversationId] ?? [];
  const win = state.windows[conversationId];
  const upTo = before ?? beginsAt(conv, held);
  /** All there is before `upTo` down to here is in the page. */
  const from = page.nextBefore ?? 0;
  const touches = (list) => beginsAt(conv, list) <= upTo && (list.at(-1)?.seq ?? conv.position) >= from - 1;
  const mine = { held: touches(held), win: Boolean(win) && touches(win.messages) };
  if (!mine.held && !mine.win) return state;
  let next = applyPrincipals(state, page.principals);
  const lines = withoutOthersPrivate(next, conv.type, page.messages ?? []);
  // (A list may reach further back by now than the page does: whether more is left above it is not the page's to say then.)
  const joined = (list, hasOlder) => ({ messages: mergeBySeq(list, lines), hasOlder: from < beginsAt(conv, list) ? olderLeft(conv, from) : hasOlder });
  if (mine.held) {
    const { messages, hasOlder } = joined(held, conv.hasOlder);
    next = putConversation(next, { ...conv, hasOlder }, messages);
  }
  if (mine.win) next = settleWindow(next, next.conversations[conversationId], { ...win, ...joined(win.messages, win.hasOlder) });
  return settleUnsent(notePosted(next, conversationId, page.messages ?? [], false), conversationId);
}

// ───────── the detached window around a search hit

/** The window reaches the held messages (or, with none held, the position): nothing lies between them to load. */
function touchesHeld(state, conv, list) {
  if (list.length === 0) return false;
  const newest = list[list.length - 1].seq;
  const held = state.messages[conv.id] ?? [];
  return held.length > 0 ? newest + 1 >= held[0].seq : newest >= conv.position;
}

/** The window joins the held list: its messages are merged in (as `applyOlder`'s) and it is gone; the older edge is the window's. */
function attachWindow(state, conv, win) {
  const held = state.messages[conv.id] ?? [];
  const list = mergeBySeq(held, win.messages);
  const position = advance(list, conv.position);
  const reachesOlder = held.length === 0 || (win.messages[0] && win.messages[0].seq <= held[0].seq);
  const updated = { ...conv, position, lastSeq: Math.max(conv.lastSeq, position), hasOlder: reachesOlder ? win.hasOlder : conv.hasOlder };
  countArrivals(updated, list, state, conv.position);
  const next = putConversation(state, updated, list);
  return settleUnsent({ ...next, windows: without(next.windows, conv.id) }, conv.id);
}

/** Keeps the window apart while it does not reach the held messages; absorbs it when it does. */
function settleWindow(state, conv, win) {
  if (touchesHeld(state, conv, win.messages)) return attachWindow(state, conv, win);
  return { ...state, windows: { ...state.windows, [conv.id]: win } };
}

/**
 * Shows the window around `focusSeq` (a `GET .../messages?before=` page): the people it names are added. `n` numbers
 * the window, so answers of an older one are told apart. A page that reaches the held messages joins them instead.
 */
export function openWindow(state, conversationId, page, { focusSeq, n }) {
  const conv = state.conversations[conversationId];
  if (!conv) return state;
  const named = applyPrincipals(state, page.principals);
  const messages = mergeBySeq([], withoutOthersPrivate(named, conv.type, page.messages ?? []));
  // (Cleared while it was on its way: there is nothing to show around that place any more.)
  if (messages.length === 0) return named;
  const next = settleWindow(named, conv, { n, messages, hasOlder: olderLeft(conv, page.nextBefore), focusSeq });
  return notePosted(next, conversationId, messages, false);
}

/**
 * A newer page for window `n`: the messages after `after`, which was its newest one when the page was asked for (not given: is now). The window
 * joins the held messages once it reaches them, or when the page holds nothing after that one (what lies between is then not visible to me).
 * The window may have grown meanwhile (`applyOlder`): that the page adds nothing to it then says nothing of what lies beyond.
 */
export function applyNewerInWindow(state, conversationId, page, n, after) {
  const win = state.windows[conversationId];
  const conv = state.conversations[conversationId];
  if (!win || !conv || win.n !== n) return state;
  const named = applyPrincipals(state, page.principals);
  const lines = withoutOthersPrivate(named, conv.type, page.messages ?? []);
  const next = { ...win, messages: mergeBySeq(win.messages, lines) };
  const from = after ?? win.messages.at(-1)?.seq ?? win.focusSeq;
  const settled = lines.some((m) => m.seq > from) ? settleWindow(named, conv, next) : attachWindow(named, conv, next);
  return notePosted(settled, conversationId, page.messages ?? [], false);
}

/** `list` with every `shownNotes` entry of note `kind`/`id` reading text null (the same array when none does). */
function withoutNoteText(list, kind, id) {
  if (!Array.isArray(list)) return list;
  let out = list;
  list.forEach((m, i) => {
    if (!Array.isArray(m?.shownNotes) || !m.shownNotes.some((n) => n?.kind === kind && n?.id === id && n.text !== null)) return;
    if (out === list) out = [...list];
    out[i] = { ...m, shownNotes: m.shownNotes.map((n) => (n?.kind === kind && n?.id === id ? { ...n, text: null } : n)) };
  });
  return out;
}

/**
 * After 以后别说 on note `kind`/`id` — its 200, or a 409 `note_changed` — the note is no longer as any reply was shown it: every reply that
 * lists it, in every conversation held (and an open window), reads its text as null, so no other list shows a stale text with a live
 * button (ring 1b fix 1, F3). The same state when nothing held lists it.
 */
export function forgetShownNote(state, kind, id) {
  let changed = false;
  const messages = {};
  for (const [convId, list] of Object.entries(state.messages)) {
    messages[convId] = withoutNoteText(list, kind, id);
    if (messages[convId] !== list) changed = true;
  }
  const windows = {};
  for (const [convId, win] of Object.entries(state.windows ?? {})) {
    const list = withoutNoteText(win.messages, kind, id);
    windows[convId] = list === win.messages ? win : { ...win, messages: list };
    if (list !== win.messages) changed = true;
  }
  return changed ? { ...state, messages, windows } : state;
}

/** Back to the newest messages: the window is dropped. */
export function closeWindow(state, conversationId) {
  return conversationId in state.windows ? { ...state, windows: without(state.windows, conversationId) } : state;
}

/**
 * The held conversations of which more was said since than a sync's window shows (ids): only these are caught up, and the sync is asked for
 * again after that. The window of any other joins the messages held, and brings what happened to the whispers after them as well. A window
 * that is not full is all there is to see (but for one named in `short`): where it begins past the next message I was removed and added
 * again, which the catch-up settles (`applyCatchup`). One nobody has opened yet (`isTail`) is not caught up: nobody has read a line of it
 * that it would have to join, so it begins anew from the window.
 */
export function behindSync(state, sync) {
  const windows = new Map();
  for (const m of sync.messages) {
    const w = windows.get(m.conversationId);
    if (w) Object.assign(w, { count: w.count + 1, first: Math.min(w.first, m.seq) });
    else windows.set(m.conversationId, { count: 1, first: m.seq });
  }
  const short = new Set(sync.short);
  return sync.conversations
    .filter((entry) => {
      const held = state.conversations[entry.id];
      const w = windows.get(entry.id);
      if (!held || !w || isTail(held, state.messages[entry.id] ?? [])) return false;
      // (A later stay the snapshot names starts anew: `applySync`. What I cleared on another device is not there to be caught up.)
      return !(entry.joinedSeq > held.joinedSeq) && w.first > Math.max(held.position, entry.clearedSeq ?? 0) + (w.count < SYNC_WINDOW && !short.has(entry.id) ? 1 : 0);
    })
    .map((entry) => entry.id);
}

/** `{conversationId: position}` for the held ones among `ids`. */
export function positionsOf(state, ids) {
  const out = {};
  for (const id of ids) if (state.conversations[id]) out[id] = state.conversations[id].position;
  return out;
}

// ───────── optimistic sends, keyed by clientTxn

/** A new unsent message, or a retry of one (it keeps its clientTxn, time and place). */
export function markSending(state, { clientTxn, conversationId, text = "", replyToSeq = null, attachment = null, mentions = [], at, errandReplyOf = null }) {
  const conv = state.conversations[conversationId];
  const old = state.pending[clientTxn];
  const entry = old
    ? { ...old, status: "sending", error: null }
    : {
        clientTxn,
        conversationId,
        text,
        replyToSeq,
        attachment,
        mentions,
        at,
        afterSeq: conv ? conv.position : 0,
        status: "sending",
        error: null,
        // (A reply to a person's question card, sent with the composer's chip: the key only then.)
        ...(typeof errandReplyOf === "string" ? { errandReplyOf } : {}),
      };
  return { ...state, pending: { ...state.pending, [clientTxn]: entry } };
}

/**
 * The service stored it (`duplicate` or not): the unsent entry becomes the server's message (my copy: with `refused` when a limit kept
 * a call of it from an Agent, the service's).
 */
export function markSent(state, clientTxn, wire) {
  return applyPosted({ ...state, pending: without(state.pending, clientTxn) }, { ...wire, clientTxn });
}

/**
 * An unsent message found stored (its answer, or the sender's lookup, §4.3): it becomes that message — unless it is older than the messages held while
 * older ones are not loaded yet (the lookup after a sign-in, 30 newer since). Then the entry only goes: put above them it would make
 * 加载更早 ask before it and skip those between (fix round 1, F3); paging back reaches it.
 */
export function markFound(state, clientTxn, wire) {
  const conv = state.conversations[wire.conversationId];
  const held = state.messages[wire.conversationId] ?? [];
  if (conv?.hasOlder && held.length > 0 && wire.seq < held[0].seq) return discardPending(state, clientTxn);
  return markSent(state, clientTxn, wire);
}

/**
 * A message of mine that an HTTP answer returned (a send, the new-topic notice): held at once, also beyond a gap (the
 * pushes before it follow); the position advances only when it is next.
 */
export function applyPosted(state, wire) {
  const conv = state.conversations[wire.conversationId];
  if (!conv) return state;
  const list = mergeBySeq(state.messages[wire.conversationId] ?? [], withoutOthersPrivate(state, conv.type, [wire]));
  const position = wire.seq === conv.position + 1 ? advance(list, wire.seq) : conv.position;
  const updated = { ...conv, position, lastSeq: Math.max(conv.lastSeq, wire.seq, position) };
  countArrivals(updated, list, state, conv.position);
  const next = putConversation(state, updated, list);
  // (A notice held already was made earlier, and what failed since is of its topic.)
  return wire.seq > conv.position ? topicBegan(next, wire) : next;
}

/**
 * The entry failed. `lost` and `cut` as `failedEntry` keeps them. `askedAt`: the lookup found nothing when the conversation stood at this
 * seq, so no message up to there is this one: only a later one can be, which may have come while the lookup was asked.
 */
export function markFailed(state, clientTxn, error, { lost, askedAt, cut } = {}) {
  const p = state.pending[clientTxn];
  if (!p) return state;
  const entry = failedEntry(p, error, lost, cut);
  if (askedAt === undefined) return { ...state, pending: { ...state.pending, [clientTxn]: entry } };
  return settleUnsent({ ...state, pending: { ...state.pending, [clientTxn]: { ...entry, afterSeq: Math.max(p.afterSeq, askedAt) } } }, p.conversationId);
}

/** The person sends it again themselves, or a file of it went up: what the line broke of its uploads before that counts no more. */
export function forgetCuts(state, clientTxn) {
  const p = state.pending[clientTxn];
  return p?.cut ? { ...state, pending: { ...state.pending, [clientTxn]: { ...p, cut: 0 } } } : state;
}

/**
 * A staged file becomes a pending message. A retry that needs a new upload keeps its clientTxn, time and place.
 * `file` is {name, size}; `upload` is {phase: "queued" | "uploading", progress: 0..1} until `setUploaded`.
 */
export function markUploading(state, { clientTxn, conversationId, text = "", replyToSeq = null, file, at, mentions = [] }) {
  const conv = state.conversations[conversationId];
  const old = state.pending[clientTxn];
  const upload = { phase: "queued", progress: 0 };
  const entry = old
    ? { ...old, status: "sending", error: null, attachment: null, upload }
    : {
        clientTxn,
        conversationId,
        text,
        replyToSeq,
        attachment: null,
        file,
        at,
        afterSeq: conv ? conv.position : 0,
        status: "sending",
        error: null,
        upload,
        ...(Array.isArray(mentions) && mentions.length > 0 ? { mentions } : {}),
      };
  return { ...state, pending: { ...state.pending, [clientTxn]: entry } };
}

/** The upload started (progress omitted) or reached `progress` (0..1). */
export function setUploadProgress(state, clientTxn, progress) {
  const p = state.pending[clientTxn];
  if (!p?.upload) return state;
  const next = { phase: "uploading", progress: progress ?? p.upload.progress };
  if (next.phase === p.upload.phase && next.progress === p.upload.progress) return state;
  return { ...state, pending: { ...state.pending, [clientTxn]: { ...p, upload: next } } };
}

/** The upload finished: the entry now carries the attachment `{id, name, size, inline}` and is ready to be sent. */
export function setUploaded(state, clientTxn, attachment) {
  const p = state.pending[clientTxn];
  if (!p) return state;
  const { id, name, size, inline } = attachment;
  return { ...state, pending: { ...state.pending, [clientTxn]: { ...p, attachment: { id, name, size, inline: Boolean(inline) }, upload: null } } };
}

/** Removes an unsent entry (a cancelled upload). */
export function discardPending(state, clientTxn) {
  return clientTxn in state.pending ? { ...state, pending: without(state.pending, clientTxn) } : state;
}

/**
 * A failed text message goes back to its composer: its text and mentions are put there (`refills`, which the composer
 * takes, Composer.jsx) and the unsent entry goes. Fix round 1, I-2: a message the service refused for a stale mention
 * is never sent again as it is, nor without its mentions. `ended`: a reply refused because its question has ended (`errand_closed`): the words
 * come back with that question where no other is chosen, over a draft too, so the composer says that it is over (etp-P6 review 12).
 */
export function refillComposer(state, clientTxn, { ended = false } = {}) {
  const p = state.pending[clientTxn];
  if (!p || p.status !== "failed" || p.file || p.attachment) return state;
  return putBack(discardPending(state, clientTxn), p.conversationId, p, ended);
}

/**
 * Words back in a composer, and with them, where it holds nothing, what they replied to: the message quoted (`replyToSeq`; not in place of one
 * quoted since) and the question card they answered (`errandReplyOf`). Over a draft — words in the box or on their way there, or files — they are
 * words alone: it goes where it was going (a question that has `ended` takes nothing anywhere).
 */
function putBack(state, conversationId, { text, mentions, replyToSeq, errandReplyOf }, ended = false) {
  const { items, quote } = stagedOf(state, conversationId);
  const free = !state.drafts[conversationId] && !state.refills?.[conversationId] && items.length === 0;
  let next = putRefill(state, conversationId, text ?? "", mentions);
  if (free && quote === null && Number.isSafeInteger(replyToSeq)) next = setStagedQuote(next, conversationId, replyToSeq);
  if (typeof errandReplyOf === "string" && (ended ? !state.replyTo?.[conversationId] : free)) next = setReplyTo(next, conversationId, errandReplyOf);
  return next;
}

/**
 * Words to put back in a composer (`text`, its `mentions`' ranges): after those still waiting there to be taken, on a line of their own —
 * two refusals before the composer took the first both come back (none lost).
 */
function putRefill(state, conversationId, text, mentions) {
  const was = state.refills?.[conversationId] ?? null;
  const words = joined(was, { text, mentions: Array.isArray(mentions) ? mentions : [] });
  const entry = { n: (was?.n ?? 0) + 1, ...words };
  return { ...state, refills: { ...(state.refills ?? {}), [conversationId]: entry } };
}

/**
 * Words for `conversationId` (`{text}`), gone on to from another chat, or deleted there and taken back (then with their `mentions`, `replyToSeq`
 * and `errandReplyOf`): its composer takes them as words put back, under what already stands in it.
 */
export const handWords = (state, conversationId, words) => (state.conversations[conversationId] && words.text !== "" ? putBack(state, conversationId, words) : state);

/**
 * The words of the message `seq` held here, as its composer would have them again (`putBack`): a text, or what was said beside files; null without
 * any, and for what I forwarded: they are not my words, and written again they would be.
 */
export function wordsOfHeld(state, conversationId, seq) {
  const m = [...(state.messages[conversationId] ?? []), ...(state.windows[conversationId]?.messages ?? [])].find((x) => x.seq === seq);
  if (m?.forwarded) return null;
  const text = m?.attachments === undefined ? m?.text : m.caption;
  if (typeof text !== "string" || text.trim() === "") return null;
  return { text, mentions: m.mentions ?? [], replyToSeq: m.replyTo?.visible ? m.replyTo.seq : null, errandReplyOf: m.errandReplyOf };
}

/** Message `seq` was taken back by me here: the `words` it had (`wordsOfHeld`, read before they went) can be written again. */
export const keepTakenBack = (state, conversationId, seq, words) =>
  words ? { ...state, takenBack: { ...state.takenBack, [conversationId]: { ...state.takenBack?.[conversationId], [seq]: words } } } : state;

/** 重新编辑: what I took back goes into its composer as words put back do (`handWords`), once — it is in the box then. */
export function writeAgain(state, conversationId, seq) {
  const { [seq]: words, ...rest } = state.takenBack?.[conversationId] ?? {};
  return words ? handWords({ ...state, takenBack: { ...state.takenBack, [conversationId]: rest } }, conversationId, words) : state;
}

/** `after` on a line of its own under `before` (each `{text, mentions}`; `before` may be none), the mentions where their words are now. */
function joined(before, after) {
  if (!before || before.text === "") return { text: after.text, mentions: after.mentions };
  if (after.text === "") return { text: before.text, mentions: before.mentions };
  const shift = before.text.length + 1;
  return { text: `${before.text}\n${after.text}`, mentions: [...before.mentions, ...after.mentions.map((m) => ({ ...m, start: m.start + shift }))] };
}

/** The drafts as they are kept: with the words put back for a chat that has not been opened since (`refills`), as its composer would take them. */
export function keptDrafts(state) {
  let next = state;
  for (const [id, back] of Object.entries(state.refills ?? {})) {
    const draft = state.drafts[id] ?? "";
    const { text, mentions } = joined(typeof draft === "string" ? { text: draft, mentions: [] } : draft, back);
    next = setDraft(next, id, text, mentions);
  }
  return next.drafts;
}

/** The composer of `conversationId` took what was put back for it (`refillComposer`). */
export function takeRefill(state, conversationId) {
  return state.refills?.[conversationId] ? { ...state, refills: without(state.refills, conversationId) } : state;
}

// ───────── files staged for the next message, and albums (design 2026-12-01 §5, §4.2-4.3)

const NO_STAGED = { quote: null, items: [], notice: null };
/** What is staged in a conversation (never null). */
export const stagedOf = (state, conversationId) => state.staged?.[conversationId] ?? NO_STAGED;
/** `state` holding `entry` as the conversation's staging: nothing kept when nothing is staged, quoted or said. */
function putStaged(state, conversationId, entry) {
  const staged = state.staged ?? {};
  if (entry.items.length === 0 && entry.quote === null && entry.notice === null) {
    return conversationId in staged ? { ...state, staged: without(staged, conversationId) } : state;
  }
  return { ...state, staged: { ...staged, [conversationId]: entry } };
}

/** Chips added after those staged, in order (each `{key, name, size, mime, thumb, status, progress, id, inline, error}`). */
export function stageItems(state, conversationId, items) {
  if (!state.conversations[conversationId] || items.length === 0) return state;
  const held = stagedOf(state, conversationId);
  return putStaged(state, conversationId, { ...held, items: [...held.items, ...items] });
}

/** One chip changed (`patch` over it); nothing when it is no longer staged. */
export function setStagedItem(state, conversationId, key, patch) {
  const held = stagedOf(state, conversationId);
  const at = held.items.findIndex((i) => i.key === key);
  if (at < 0) return state;
  const items = [...held.items];
  items[at] = { ...items[at], ...patch };
  return putStaged(state, conversationId, { ...held, items });
}

/** One chip taken away (×). */
export function unstageItem(state, conversationId, key) {
  const held = stagedOf(state, conversationId);
  if (!held.items.some((i) => i.key === key)) return state;
  const items = held.items.filter((i) => i.key !== key);
  // (The last one gone, a line that said how many were left out is about nothing.)
  return putStaged(state, conversationId, { ...held, items, notice: items.length === 0 ? null : held.notice });
}

/** Staged files that are gone at the service, whose File is not here either: they go too, and the composer's line says how many must be picked again. */
export function unstageLost(state, conversationId, keys) {
  const lost = keys.length + (stagedOf(state, conversationId).notice?.lost ?? 0);
  const left = keys.reduce((next, key) => unstageItem(next, conversationId, key), state);
  return setStagedNotice(left, conversationId, lostFilesText(lost), lost);
}

/** The message the next one replies to (its seq), or null: kept with the conversation, through a switch to another. */
export function setStagedQuote(state, conversationId, seq) {
  if (!state.conversations[conversationId]) return state;
  const held = stagedOf(state, conversationId);
  const quote = Number.isSafeInteger(seq) && seq > 0 ? seq : null;
  return held.quote === quote ? state : putStaged(state, conversationId, { ...held, quote });
}

/** A line for the composer to show and say (`text`), or none (null). `lost`: how many files it says must be picked again (kept over a reload, data/unsent.js). */
export function setStagedNotice(state, conversationId, text, lost = 0) {
  const held = stagedOf(state, conversationId);
  if (text === null) return held.notice === null ? state : putStaged(state, conversationId, { ...held, notice: null });
  if (!state.conversations[conversationId]) return state;
  return putStaged(state, conversationId, { ...held, notice: { n: (held.notice?.n ?? 0) + 1, text, ...(lost > 0 ? { lost } : {}) } });
}

/** 发送 took the chips and the quote (the composer clears at once), and what a notice said was said of that message. */
export const clearStaged = (state, conversationId) => putStaged(state, conversationId, NO_STAGED);

/** Whether nothing waits in the composer: no chip, no quote, no text draft (what a refused album may come back into). */
export function composerEmpty(state, conversationId) {
  const held = stagedOf(state, conversationId);
  const draft = state.drafts[conversationId];
  const text = typeof draft === "string" ? draft : draft?.text ?? "";
  return held.items.length === 0 && held.quote === null && text === "";
}

/**
 * An album being sent: the payload frozen with its clientTxn (§4.3) — caption, picked mentions, quote and its files in the picker's
 * order (`attachments`: `{key, id, name, size, inline, mime, thumb}`, `key` the chip it came from). Only expired ids are ever replaced.
 */
export function markSendingAlbum(state, { clientTxn, conversationId, text = "", replyToSeq = null, mentions = [], attachments, at }) {
  const conv = state.conversations[conversationId];
  const entry = { clientTxn, conversationId, text, replyToSeq, mentions, attachment: null, attachments, at, afterSeq: conv ? conv.position : 0, status: "sending", error: null };
  return { ...state, pending: { ...state.pending, [clientTxn]: entry } };
}

/**
 * What was unsent before a reload (data/unsent.js) is held again: the words and the uploaded files in the composers, and my messages not
 * stored — one nobody knows the fate of is asked about before anything is said of it (`checking`; §4.3), any other is as it was, unless its message is here now
 * (`settleUnsent`). Only into a conversation held now and of the stay it was written in, never over what is held already. No File survives a
 * reload: an album's files get keys of their own, so none meets a chip of this page, and one file that would have to go up again is said to
 * be gone.
 */
export function restoreUnsent(state, { pending: messages, drafts }) {
  const keptFiles = (list, of) => list.map((f, i) => ({ key: `kept:${of}:${i}`, id: f.id, name: f.name, size: f.size, inline: Boolean(f.inline), mime: f.mime ?? null, thumb: null }));
  const here = (id, joinedSeq) => id in state.conversations && !(state.conversations[id].joinedSeq > joinedSeq);
  let pending = state.pending;
  for (const a of messages) {
    if (!here(a.conversationId, a.joinedSeq) || a.clientTxn in pending) continue;
    const fileGone = a.file && (!a.attachment || a.error?.code === "stale");
    pending = {
      ...pending,
      [a.clientTxn]: {
        clientTxn: a.clientTxn,
        conversationId: a.conversationId,
        text: a.text,
        replyToSeq: a.replyToSeq ?? null,
        mentions: a.mentions,
        attachment: a.attachment ?? null,
        ...(a.attachments ? { attachments: keptFiles(a.attachments, a.clientTxn) } : {}),
        ...(a.file ? { file: a.file } : {}),
        ...(typeof a.errandReplyOf === "string" ? { errandReplyOf: a.errandReplyOf } : {}),
        ...(a.lost === "unknown" || a.lost === "absent" ? { lost: a.lost } : {}),
        at: a.at,
        afterSeq: Number.isSafeInteger(a.afterSeq) ? a.afterSeq : 0,
        status: a.lost === "unknown" ? "checking" : "failed",
        error: fileGone ? { code: "expired", reason: null } : a.error ?? { code: "network_error", reason: null },
      },
    };
  }
  let next = pending === state.pending ? state : { ...state, pending };
  for (const id of new Set(messages.map((a) => a.conversationId))) next = settleUnsent(next, id);
  for (const [id, d] of Object.entries(drafts)) {
    if (!here(id, d.joinedSeq) || id in next.drafts) continue;
    next = setDraft(next, id, d.text, d.mentions);
    if (d.quote !== undefined) next = setStagedQuote(next, id, d.quote);
    if (d.files) next = putStaged(next, id, { ...stagedOf(next, id), items: keptFiles(d.files, id).map((f) => ({ ...f, status: "done", progress: 1, error: null })) });
    if (d.lostFiles > 0) next = setStagedNotice(next, id, lostFilesText(d.lostFiles), d.lostFiles);
    if (d.question !== undefined) next = setReplyTo(next, id, d.question);
  }
  for (const id of new Set([...messages.map((a) => a.conversationId), ...Object.keys(drafts)])) next = unquoted(next, id);
  return next;
}

/** The album's expired files uploaded again: `replaced` maps an old id to the new upload `{id, name, size, inline}`. */
export function replaceAlbumIds(state, clientTxn, replaced) {
  const p = state.pending[clientTxn];
  if (!p?.attachments) return state;
  const attachments = p.attachments.map((a) => (replaced.has(a.id) ? { ...a, id: replaced.get(a.id).id, inline: Boolean(replaced.get(a.id).inline) } : a));
  const next = { ...state, pending: { ...state.pending, [clientTxn]: { ...p, attachments } } };
  return replaced.size > 0 ? forgetCuts(next, clientTxn) : next;
}

/**
 * A refused album goes back to its (empty) composer: its files as chips (uploaded, with their ids), its quote, its caption and picked
 * mentions (`refills`, as a refused text's), and the unsent entry goes. With a refusal's `ids`: a file sent elsewhere or not mine is
 * left out; an expired one comes back failed, to be uploaded again from the file kept — `kept(key)` says whether it still is. One whose
 * file is no longer kept (let go at a sign-out, or never held since a reload) cannot go up again: it is left out too, and the composer's
 * line says how many must be picked again (finishing T7, F1).
 */
export function refillAlbum(state, clientTxn, kept = () => true) {
  const p = state.pending[clientTxn];
  if (!p?.attachments || p.status !== "failed") return state;
  const refused = new Map((p.error?.ids ?? []).map((x) => [x.id, x.state]));
  const lost = p.attachments.filter((a) => refused.get(a.id) === "expired" && !kept(a.key)).length;
  const items = p.attachments
    .filter((a) => refused.get(a.id) !== "sent" && refused.get(a.id) !== "not_yours" && !(refused.get(a.id) === "expired" && !kept(a.key)))
    .map((a) =>
      refused.has(a.id)
        ? { key: a.key, name: a.name, size: a.size, mime: a.mime ?? null, thumb: a.thumb ?? null, status: "failed", progress: 0, id: null, inline: false, error: refused.get(a.id) === "too_large" ? p.error : { code: "expired", reason: null, status: 0 } }
        : { key: a.key, name: a.name, size: a.size, mime: a.mime ?? null, thumb: a.thumb ?? null, status: "done", progress: 1, id: a.id, inline: Boolean(a.inline), error: null },
    );
  const next = refillWith(state, p, items);
  return lost > 0 ? setStagedNotice(next, p.conversationId, lostFilesText(lost)) : next;
}

/** The unsent entry `p` goes back to its composer: `items` as chips after those staged, its quote, its caption and picked mentions. */
function refillWith(state, p, items) {
  const held = stagedOf(state, p.conversationId);
  let next = putStaged(discardPending(state, p.clientTxn), p.conversationId, { ...held, items: [...held.items, ...items], quote: p.replyToSeq ?? held.quote });
  if (p.text) next = putRefill(next, p.conversationId, p.text, p.mentions);
  return next;
}

/**
 * What a failed text or staged file offers, besides 删除: 编辑 when sending it again would be refused the same way — a stale mention, its
 * upload is gone (`uploadGone`), a text the service does not take as it is (`invalid_request` too) —, else 重试 (fix round 1, F5-F6).
 */
export function messageOffers(error) {
  return retryHopeless(error) || error?.code === "bad_mentions" || uploadGone(error) ? ["revise", "discard"] : ["retry", "discard"];
}

/** The upload of a failed file message cannot be sent any more: swept (the service says only `invalid_request`), or never finished before a reload. */
const uploadGone = (error) => error?.code === "invalid_request" || error?.code === "expired";

/**
 * A refused staged file goes back to its (empty) composer as the chip `key` (`mime`, `thumb`): uploaded with its id after a stale
 * mention; failed after a 400, its 重试 uploading the kept file again. Its quote, caption and mentions as an album's (`refillAlbum`) —
 * alone, with the line that says so, when its upload is gone and the file is not `kept` here either (a reload lets every File go).
 */
export function refillFile(state, clientTxn, { key, mime = null, thumb = null, kept = true }) {
  const p = state.pending[clientTxn];
  if (!p?.file || p.status !== "failed") return state;
  if (!kept && (!p.attachment || uploadGone(p.error))) return setStagedNotice(refillWith(state, p, []), p.conversationId, lostFilesText(1));
  const { name, size } = p.attachment ?? p.file;
  if (!p.attachment) return refillWith(state, p, [{ key, name, size, mime, thumb, status: "failed", progress: 0, id: null, inline: false, error: p.error }]);
  const item =
    uploadGone(p.error)
      ? { key, name, size, mime, thumb, status: "failed", progress: 0, id: null, inline: false, error: { code: "expired", reason: null, status: 0 } }
      : { key, name, size, mime, thumb, status: "done", progress: 1, id: p.attachment.id, inline: Boolean(p.attachment.inline), error: null };
  return refillWith(state, p, [item]);
}

/**
 * What a failed album offers (§5), besides 删除 (`discard`): 编辑 (`revise`, it goes back to the composer) when sending the same payload
 * would be refused again — the route is off or not there, a mention is stale, a file cannot be claimed —, else 重试 (`retry`).
 */
export function albumOffers(error) {
  const code = error?.code;
  const revise = retryHopeless(error) || code === "albums_unavailable" || code === "not_found" || code === "bad_mentions" || code === "attachment_unavailable" || error?.status === 404;
  return revise ? ["revise", "discard"] : ["retry", "discard"];
}

/** The same site limits are read on connect and when the album route refuses a send. */
export function setSiteLimits(state, answer) {
  const attachmentsPerMessage = answer?.attachmentsPerMessage === 10 ? 10 : 1;
  const max = answer?.attachmentMaxBytes;
  const attachmentMaxBytes = Number.isSafeInteger(max) && max > 0 ? max : undefined;
  if ((state.site?.attachmentsPerMessage ?? 1) === attachmentsPerMessage && state.site?.attachmentMaxBytes === attachmentMaxBytes) return state;
  return { ...state, site: { attachmentsPerMessage, attachmentMaxBytes } };
}

/** The service's verdict on sending here, e.g. from a `cannot_send` refusal. */
export function setCanSend(state, conversationId, canSend) {
  const conv = state.conversations[conversationId];
  return conv ? putConversation(state, { ...conv, canSend }) : state;
}

// ───────── read markers and drafts

/** Moves the shown marker forward to `seq` (never back) and counts what is left after it. */
function showRead(state, conv, seq, fields = {}) {
  const next = { ...conv, ...fields };
  if (seq > conv.readSeq) {
    next.readSeq = seq;
    if (!watchesGroup(next)) countUnread(next, state.messages[conv.id] ?? [], state);
  }
  return putConversation(state, next);
}

/** My read marker as the service confirmed it (a `read` push or the answer to my request): only forward. */
export function setRead(state, conversationId, seq) {
  const conv = state.conversations[conversationId];
  if (!conv || (seq <= conv.readSeq && seq <= conv.serverReadSeq)) return state;
  return showRead(state, conv, seq, { serverReadSeq: Math.max(conv.serverReadSeq, seq) });
}

/** A read request was sent: its marker shows at once, and stays while the request is unanswered. */
export function markReading(state, conversationId, seq) {
  const conv = state.conversations[conversationId];
  if (!conv) return state;
  return showRead(state, conv, seq, { readsInFlight: conv.readsInFlight + 1 });
}

/**
 * A read request was answered: `confirmed` is the service's marker, or null when it failed. Once no
 * request is left unanswered, the marker shown falls back to the confirmed one (unread comes back).
 */
export function markReadDone(state, conversationId, confirmed) {
  const conv = state.conversations[conversationId];
  if (!conv) return state;
  const readsInFlight = Math.max(0, conv.readsInFlight - 1);
  if (Number.isSafeInteger(confirmed)) {
    return showRead(state, conv, confirmed, { readsInFlight, serverReadSeq: Math.max(conv.serverReadSeq, confirmed) });
  }
  if (readsInFlight > 0) return putConversation(state, { ...conv, readsInFlight });
  return putConversation(state, backToConfirmedRead({ ...conv, readsInFlight }, state));
}

/**
 * The shown read marker falls back to the one the service confirmed; what it covered counts as unread
 * again. For a watcher, keep `watchSeq` at least as high as both what was held (which may predate the
 * held window) and any held change covered by the failed read, so the quiet mark returns either way.
 */
function backToConfirmedRead(conv, state) {
  if (conv.readSeq <= conv.serverReadSeq) return conv;
  const list = state.messages[conv.id] ?? [];
  if (watchesGroup(conv)) {
    let watchSeq = conv.watchSeq ?? 0;
    for (let i = list.length - 1; i >= 0 && list[i].seq > conv.serverReadSeq; i--) {
      const m = list[i];
      if (m.seq <= conv.readSeq && m.seq <= conv.position && asksForAttention(conv, m, state, conv.serverReadSeq)) {
        watchSeq = Math.max(watchSeq, m.seq);
        break;
      }
    }
    return { ...conv, readSeq: conv.serverReadSeq, watchSeq };
  }
  const next = { ...conv, readSeq: conv.serverReadSeq };
  countUnread(next, list, state);
  return next;
}

/** The other side's read marker in a direct chat: max(current, seq). */
export function setPeerRead(state, conversationId, seq) {
  const conv = state.conversations[conversationId];
  if (!conv || (conv.peerReadSeq !== null && seq <= conv.peerReadSeq)) return state;
  return putConversation(state, { ...conv, peerReadSeq: seq });
}

/**
 * A conversation's draft: its text, or — while it holds mentions picked from the @ list — `{text, mentions}` (the
 * mentions' ranges in that text, data/mentions.js), so a draft keeps its tags. Nothing for an empty draft.
 */
export function setDraft(state, conversationId, text, mentions = []) {
  const draft = Array.isArray(mentions) && mentions.length > 0 && text ? { text, mentions: mentions.map(({ id, start, length }) => ({ id, start, length })) } : text;
  if (JSON.stringify(state.drafts[conversationId] ?? "") === JSON.stringify(draft)) return state;
  return { ...state, drafts: draft ? { ...state.drafts, [conversationId]: draft } : without(state.drafts, conversationId) };
}

/**
 * An unsent entry as it stands when nobody waits for its answer any more (a sign-out, the page goes): failed (a retry reuses its
 * clientTxn, so it cannot double) — and whether it is stored is not known, unless its file was still going up: nothing had been posted then.
 */
export const interrupted = (p) => (p.status === "failed" ? p : failedEntry(p, p.error ?? { code: "network_error" }, p.upload ? p.lost : "unknown"));

/** Forgets everything the service said (on stop / sign-out) but keeps this account's drafts and unsent messages (`interrupted`). */
export function resetKeepingDrafts(state) {
  const pending = {};
  for (const [k, p] of Object.entries(state.pending)) {
    const kept = interrupted(p);
    // An album's previews were object URLs, revoked at sign-out (actions.js `reset`): none is kept (fix round 1, F1).
    pending[k] = kept.attachments ? { ...kept, attachments: kept.attachments.map((a) => (a.thumb ? { ...a, thumb: null } : a)) } : kept;
  }
  // (The composer's question stays with its draft; what was learned of S's cards stays for the session.)
  const questions = {};
  for (const [id, q] of Object.entries(state.questions ?? {})) questions[id] = { ...q, awaiting: null, declining: null };
  return { ...initial(), owner: state.owner, drafts: keptDrafts(state), replyTo: state.replyTo ?? {}, questions, pending };
}

// ───────── my profile

/** `PATCH /api/me` answered: my name as stored, in `me` and in my principal entry (message senders read it). */
export function applyMyName(state, displayName) {
  return state.me ? setPrincipalName(state, state.me.id, displayName) : state;
}

/** The address I sign in with from now on, as the service has just said. */
export const applyMyEmail = (state, email) => (state.me && state.me.email !== email ? { ...state, me: { ...state.me, email } } : state);

/**
 * An avatar I just changed (mine by default, or one of my Agents'): every URL of it gets `bust` (a token of this change, unique)
 * beside the service's version at once, so the browser fetches it again. The version itself stays the service's (its push sets
 * it): a number of my own there could be one the service gives a later picture, whose URL would then be the old picture's,
 * cached (two tabs changing it at once).
 */
export function bumpAvatar(state, bust, principalId = state.me?.id) {
  if (typeof principalId !== "string" || typeof bust !== "string" || bust === "") return state;
  return { ...state, avatarBusts: { ...(state.avatarBusts ?? {}), [principalId]: bust } };
}

// ───────── my Agents

const isAgentRecord = (a) => a && typeof a.id === "string" && typeof a.handle === "string" && typeof a.name === "string";

/**
 * The Agent's principal entry follows the Agent (its name now, for notices and senders); its avatar version only rises. Its look's
 * revision is its record's (the owner sees a private look too); a record that says nothing of a look (an older service) leaves it.
 */
function nameAgent(state, agent) {
  const entry = { ...(state.principals[agent.id] ?? {}), id: agent.id, handle: agent.handle, displayName: agent.name, kind: "agent" };
  const named = {
    ...state,
    principals: { ...state.principals, [agent.id]: entry },
    avatarVersions: raiseVersion(state.avatarVersions, agent.id, agent.avatarVersion),
  };
  return "look" in agent ? putLookRevision(named, agent.id, ownLookRevision(agent.look)) : named;
}

/**
 * `GET /api/agents`: the whole list (deleted ones included) replaces what is held — but for an Agent a later answer brought
 * (`newer(id)`, data/order.js): that one stays as it is held, present or gone.
 */
export function applyAgents(state, list, newer = () => false) {
  const valid = (Array.isArray(list) ? list : []).filter(isAgentRecord).filter((a) => !newer(a.id));
  const agents = {};
  for (const a of valid) agents[a.id] = a;
  for (const [id, a] of Object.entries(state.agents)) if (newer(id)) agents[id] = a;
  let next = { ...state, agents };
  for (const a of valid) next = nameAgent(next, a);
  return next;
}

/** One Agent as an answer (`GET`, create, edit, pause, resume, delete, confirm) returned it. */
export function applyAgent(state, agent) {
  if (!isAgentRecord(agent)) return state;
  return nameAgent({ ...state, agents: { ...state.agents, [agent.id]: agent } }, agent);
}

/**
 * What a confirmed answer of an external Agent's connection says (断开, 重新连接, 定时处理, 门铃 — W1/W2 finishing): merged into its held
 * record's `external`, the one place its connection state is kept (the page's header, list row and 连接 card all read it). A key set to
 * `undefined` is cleared (no longer known); `null` is kept (meaningful for `processor: null`, unreadable). Nothing for an Agent not held,
 * or not external.
 */
export function applyExternal(state, agentId, patch) {
  const agent = state.agents[agentId];
  if (!agent || !agent.external || typeof agent.external !== "object" || !patch || typeof patch !== "object") return state;
  const external = { ...agent.external };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete external[k];
    else external[k] = v;
  }
  return { ...state, agents: { ...state.agents, [agentId]: { ...agent, external } } };
}

/** An Agent the service no longer knows as mine. */
export function dropAgent(state, agentId) {
  return agentId in state.agents ? { ...state, agents: without(state.agents, agentId) } : state;
}

// ───────── the memory palace (rooms are held by the pages that show them, not in the model: they are read when opened)

const isNote = (n) =>
  n && typeof n.id === "string" && typeof n.text === "string" && typeof n.createdAt === "string" && n.source && typeof n.source === "object";
const isHeard = (h) => h && typeof h.id === "string" && typeof h.text === "string" && typeof h.speakerName === "string";
const count = (n) => (Number.isFinite(n) && n >= 0 ? n : 0);
const isPermit = (p) => p && typeof p.id === "string" && typeof p.matter === "string" && typeof p.words === "string" && typeof p.createdAt === "string" && typeof p.person?.id === "string" && typeof p.person.displayName === "string";

/**
 * A room as `GET /api/memory/notes` or `GET /api/agents/:id/memory` answers it, with only what the pages read: the notes
 * (vault flag and `unsure` as booleans), the characters used and the room's limit (code points), and for an Agent what it
 * heard with its own count, and whether the Agent's model carries the whole palace (`fits`, true unless the service says false). In 关于我,
 * whom I allowed to be told something (`permits`, none in most rooms), and on a note who may be told that one (`toldTo`, their ids). A
 * malformed answer is no room (null).
 */
export function memoryRoomOf(answer) {
  if (!answer || !Array.isArray(answer.notes) || !Number.isFinite(answer.limit)) return null;
  const notes = answer.notes.filter(isNote).map((n) => ({ ...n, vault: n.vault === true, unsure: n.unsure === true }));
  const room = { notes, used: count(answer.used), limit: answer.limit, maxNotes: Number.isFinite(answer.maxNotes) && answer.maxNotes > 0 ? answer.maxNotes : undefined, fits: answer.fits !== false, permits: Array.isArray(answer.permits) ? answer.permits.filter(isPermit) : [], hearsay: null, hearsayUsed: 0, hearsayLimit: 0 };
  if (Array.isArray(answer.hearsay)) {
    room.hearsay = answer.hearsay.filter(isHeard).map((h) => ({ ...h, group: h.group && typeof h.group === "object" ? h.group : null }));
    room.hearsayUsed = count(answer.hearsayUsed);
    room.hearsayLimit = count(answer.hearsayLimit);
  }
  return room;
}

/** The sentences of an Agent's 自述 as `GET /api/agents/:id/self` and the writes to it answer them, or null when the answer is not one. */
export const selfTextOf = (answer) => (Array.isArray(answer?.lines) ? answer.lines.filter((l) => typeof l?.id === "string" && typeof l.text === "string") : null);

/** How my new notes are sorted, as `GET /api/me` says it: "auto" (the default), "vault" or "open". */
export const newNotesOf = (me) => (me?.newNotes === "vault" || me?.newNotes === "open" ? me.newNotes : "auto");

/** A model as the service names it: a site or a provider model, else null. */
const wireModel = (m) => {
  if (m?.source === "site" && typeof m.id === "string") return { source: "site", id: m.id };
  if (m?.source === "provider" && typeof m.providerId === "string" && typeof m.model === "string") return { source: "provider", providerId: m.providerId, model: m.model };
  return null;
};

/** The model I chose to tidy my memory, as `GET /api/me` says it; null: the site's. */
export const memoryModelOf = (me) => wireModel(me?.memoryModel);

/** The one language my notes are written in, as `GET /api/me` says it: one of the codes, else null (automatic). */
export const memoryLanguageOf = (me) => (isMemoryLanguage(me?.memoryLanguage) ? me.memoryLanguage : null);

/** What a notification on my devices shows, as `GET /api/me` says it: "full" (who wrote and the words; the default), "sender" or "none". */
export const notificationDetailOf = (me) => (me?.notificationDetail === "sender" || me?.notificationDetail === "none" ? me.notificationDetail : "full");

/** What the memory settings of `GET /api/me` hold: how new notes are sorted, whether they are tidied while I rest (`dream`; absent: off), the language they are written in, and the model that tidies them (and whether it can be used now). */
export const memorySettingsOf = (me) => ({
  newNotes: newNotesOf(me),
  dream: me?.dream === true,
  memoryLanguage: memoryLanguageOf(me),
  memoryModel: memoryModelOf(me),
  memoryModelUsable: me?.memoryModelUsable !== false,
});

// ───────── persona proposal cards

/** Whether `m` is a memory-change notice (`memory_changed`) still waiting for the owner's decision. */
const pendingMemoryChange = (m) => m.system?.event === "memory_changed" && m.system.status === "pending";

/**
 * Whether `m` is an errand's card that still offers something or invites something (A's card before its end, an open vault card, B's open
 * card that invites B to write in S): its end may have been missed (re-review M4 for B's card).
 */
const liveErrandCard = (m) =>
  (m.system?.event === "errand" && ["drafting", "holding", "open"].includes(m.system.card?.state)) ||
  (m.system?.event === "errand_vault" && m.system.card?.open === true) ||
  (m.system?.event === "errand_received" && m.system.card?.state === "open");

/**
 * Whether conversation `conversationId` holds an errand's card that still offers something (`liveErrandCard`, held or in a window): a
 * `conversation` push for it then fetches its cards again (integration part 2, seam 4 — the service announces A's own conversation
 * changed when an errand's state there did). False for every conversation without one: nothing more is fetched for other work.
 */
export function holdsLiveErrandCard(state, conversationId) {
  const shown = [...(state.messages[conversationId] ?? []), ...(state.windows[conversationId]?.messages ?? [])];
  return shown.some(liveErrandCard);
}

/**
 * The conversation of `agentId` (held) and the seqs of its messages, held or in a window, whose proposal is still open
 * or whose memory-change card still waits for a decision (both are cards that may be decided elsewhere), and an errand's card that still
 * offers something (托办: its re-publish may have been missed while the connection was down; fix round 1, finding 5).
 */
export function openProposals(state, agentId) {
  const conversationId =
    state.agents[agentId]?.conversationId ?? Object.values(state.conversations).find((c) => c.agentId === agentId)?.id ?? null;
  if (!conversationId || !state.conversations[conversationId]) return { conversationId: null, seqs: [] };
  const seqs = new Set();
  const shown = [...(state.messages[conversationId] ?? []), ...(state.windows[conversationId]?.messages ?? [])];
  for (const m of shown) if (m.proposal?.status === "open" || pendingMemoryChange(m) || liveErrandCard(m)) seqs.add(m.seq);
  return { conversationId, seqs: [...seqs].sort((a, b) => a - b) };
}

/** Replaces `list`'s message with `wire`'s seq (keeping a known clientTxn); the same list when there is none. */
function replaceBySeq(list, wire) {
  const at = list.findIndex((m) => m.seq === wire.seq);
  if (at < 0 || staleCopy(list[at], wire)) return list;
  const next = [...list];
  const merged = refusedOf(list[at], wire);
  next[at] = list[at].clientTxn ? { ...merged, clientTxn: list[at].clientTxn } : merged;
  return next;
}

/**
 * A pushed duplicate of a message held (`applyMessage`): when it brings a `via` (my Agent's reply pushed again once its
 * run is charged; someone else's Agent's loses it first) it replaces the copy held and a window's (`applyMessageUpdate`);
 * otherwise nothing changes.
 */
/** The notices the service pushes again, the same seq, when what they show changed. */
const REPUBLISHED = new Set(["memory_changed", "errand", "errand_vault", "errand_received"]);

function chargedCopy(state, conv, wire) {
  const [kept] = withoutOthersPrivate(state, conv.type, [wire]);
  // (A memory-change notice is pushed again when its status changes: undone, confirmed, discarded. A message whose call a limit
  // refused after it was sent is pushed again to the one reader the refusal is for — its sender, or the person behind an Agent's
  // relay — carrying `refused`: the service decided who that is, so the copy is applied as sent, whatever this client knows of the
  // sender yet (T2 fix 2, R5).)
  // (An errand's card, its vault card and B's card are pushed again at every change of their state, plan X17.)
  // (My message whose 留言 receipts changed — a waiting line turned into its expiry, or gone once answered — is pushed again to me, the one
  // reader they are for, carrying the whole current `receipts`, `[]` included: external Agents, W1 carried K2.)
  // (A message an operator removed is pushed again to everyone who reads it, `removed`: the copy held loses its words at once.)
  // (What an Agent said before its tools, held as an acknowledgement, is pushed again to everyone once it is the answer: it had nothing to
  // add, `countAnswered`.)
  const held = (state.messages[conv.id] ?? []).find((m) => m.seq === wire.seq);
  const again =
    (held?.ack === true && kept !== undefined && kept.ack !== true) || kept?.card !== undefined || kept?.via !== undefined || REPUBLISHED.has(kept?.system?.event) || Array.isArray(kept?.refused) || Array.isArray(kept?.receipts) || kept?.removed === true;
  return again ? applyMessageUpdate(state, kept) : state;
}

/** `kept` took the place of `was`: an acknowledgement that turned out to be the answer was not counted when it came, and is now. */
function countAnswered(state, was, kept) {
  if (was?.ack !== true || kept.ack === true) return state;
  const conv = { ...state.conversations[kept.conversationId] };
  const watching = watchesGroup(conv);
  if (!asksForAttention(conv, kept, state, watching ? conv.serverReadSeq : conv.readSeq)) return state;
  if (watching) countOne(conv, kept, state);
  else countUnread(conv, state.messages[conv.id] ?? [], state);
  return putConversation(state, conv);
}

/**
 * The acknowledgements in `list` that nothing else of the same Agent follows (seqs): each can still become that Agent's answer. That is
 * pushed once, so a client that was away asks for them again (sync.js `connect`).
 */
export function openAcks(list) {
  const last = new Map();
  for (const m of list) if (m.kind !== "system") last.set(m.senderId, m);
  return [...last.values()].filter((m) => m.ack === true).map((m) => m.seq);
}

/**
 * A message fetched again (`GET /api/conversations/:id/messages/:seq`, a proposal card after an `agent` push): the copy
 * held, and the one in a detached window, are replaced. Nothing is added and no position moves.
 */
export function applyMessageUpdate(state, wire) {
  const id = wire?.conversationId;
  if (!state.conversations[id] || !Number.isSafeInteger(wire.seq)) return state;
  const held = state.messages[id] ?? [];
  if (wire.removed) return applyRemoved(state, id, wire.seq, wire.recalled === true);
  const [kept] = withoutOthersPrivate(state, state.conversations[id].type, [wire]);
  if (!kept) return state;
  const list = replaceBySeq(held, kept);
  const win = state.windows[id];
  const shown = win ? replaceBySeq(win.messages, kept) : null;
  let next = state;
  if (list !== held) next = { ...next, messages: { ...next.messages, [id]: list } };
  if (win && shown !== win.messages) next = { ...next, windows: { ...next.windows, [id]: { ...win, messages: shown } } };
  return countAnswered(next, held.find((m) => m.seq === kept.seq), kept);
}

function removedMessage(m, recalled) {
  return {
    conversationId: m.conversationId, seq: m.seq, senderId: m.senderId, kind: m.kind === "system" ? "system" : "text",
    text: "", createdAt: m.createdAt, removed: true, ...(recalled ? { recalled: true } : {}),
  };
}

function withoutRemovedSources(m, removed) {
  const sources = m.attachment?.from;
  if (!Array.isArray(sources)) return m;
  const from = sources.filter(source => source && !removed(source));
  if (from.length === sources.length) return m;
  const attachment = { ...m.attachment };
  if (from.length) attachment.from = from;
  else delete attachment.from;
  return { ...m, attachment };
}

/**
 * `m` without the files `gone` (ids) that an operator took out of it, as the service sends it from then on: the files left, and in
 * `removedFiles` the place each of the others had. With no file left it is a message of words.
 */
function withoutFiles(m, gone) {
  const sent = m.attachments ?? (m.attachment ? [m.attachment] : []);
  const written = m.files ?? [];
  if (![...sent, ...written].some((f) => gone.has(f?.id))) return m;
  const { attachment: _one, attachments: _several, files: _written, caption, ...rest } = m;
  const removedFiles = [...(m.removedFiles ?? [])];
  freePlaces([...sent, ...written].length, m.removedFiles).forEach((index, i) => {
    const f = [...sent, ...written][i];
    if (gone.has(f?.id)) removedFiles.push({ id: f.id, index, inline: f.inline === true });
  });
  const left = sent.filter((f) => !gone.has(f?.id));
  const files = written.filter((f) => !gone.has(f?.id));
  return {
    ...rest,
    ...(left.length > 1 ? { attachments: left, caption } : { text: m.attachments ? caption : m.text }),
    ...(left.length > 0 ? { attachment: left[0] } : m.kind === "file" ? { kind: "text" } : {}),
    ...(files.length > 0 ? { files } : {}),
    removedFiles: removedFiles.sort((a, b) => a.index - b.index),
  };
}

/** The places (from 1) that the `n` files still in a message have among those it was sent with: all but those of its `removedFiles`. */
export function freePlaces(n, removedFiles) {
  const taken = new Set((removedFiles ?? []).map((f) => f.index));
  const places = [];
  for (let place = 1; places.length < n; place += 1) if (!taken.has(place)) places.push(place);
  return places;
}

/** An operator took the files `ids` out of message `seq`, which stays: every copy held loses them, a quote of it their names. */
function withoutFilesOf(state, conversationId, seq, ids) {
  if (!state.conversations[conversationId]) return state;
  const gone = new Set([...(state.hiddenFiles?.[conversationId] ?? []), ...ids]);
  const held = [...(state.messages[conversationId] ?? []), ...(state.windows[conversationId]?.messages ?? [])].find((m) => m.seq === seq);
  const left = held && withoutFiles(held, gone);
  return markHeldMessages({ ...state, hiddenFiles: { ...state.hiddenFiles, [conversationId]: gone } }, conversationId, (list) =>
    list.map((m) => {
      m = withoutRemovedSources(withoutFiles(m, gone), (source) => gone.has(source.id));
      if (left === held || !m.replyTo?.visible || m.replyTo.seq !== seq) return m;
      const { attachmentName: _name, attachmentCount: _count, fileNames: _names, ...quote } = m.replyTo;
      return {
        ...m,
        replyTo: {
          ...quote,
          kind: left.kind === "file" ? "file" : "text",
          ...(left.attachment ? { attachmentName: left.attachment.name } : {}),
          ...(left.attachments ? { attachmentCount: left.attachments.length } : {}),
          ...(left.files ? { fileNames: left.files.map((f) => f.name) } : {}),
        },
      };
    }),
  );
}

/**
 * A removal told on its own (a push, a message read again): the copies held lose their words, and it is no line to count any more. With
 * `files` (ids) the message stays, and counts as before: those files of it are gone.
 */
export function applyRemoved(state, conversationId, seq, recalled = false, files = null) {
  if (files) return withoutFilesOf(state, conversationId, seq, files);
  const known = state.recalls?.[conversationId]?.has(seq) || state.hiddenByOperator?.[conversationId]?.has(seq);
  const next = withoutWords(state, conversationId, seq, recalled);
  if (known || !next.conversations[conversationId]) return next;
  const conv = { ...next.conversations[conversationId] };
  const list = next.messages[conversationId] ?? [];
  if (watchesGroup(conv)) {
    if (conv.watchSeq !== seq) return next;
    conv.watchSeq = list.findLast((m) => asksForAttention(conv, m, state, conv.serverReadSeq))?.seq ?? 0;
    if (conv.watchSeq === 0 && !holdsAfter(conv, list, Math.max(conv.serverReadSeq, attentionAfter(conv)))) conv.recount = true;
  } else if (seq > Math.max(conv.readSeq, attentionAfter(conv))) countUnread(conv, list, state);
  else return next;
  return putConversation(next, conv);
}

/**
 * A removal keeps the message's place and sender in both windows. Only a sender's recall is identified in a quote.
 */
function withoutWords(state, conversationId, seq, recalled) {
  if (!state.conversations[conversationId] || !Number.isSafeInteger(seq)) return state;
  const reason = recalled ? { recalled: true } : {};
  const hidden = new Set([seq]);
  const withdrawn = new Set();
  const files = new Set();
  for (const item of [...(state.messages[conversationId] ?? []), ...(state.windows?.[conversationId]?.messages ?? [])]) {
    if (item.tap?.card === seq) hidden.add(item.seq);
    if (item.seq === seq && item.tap) withdrawn.add(item.tap.card);
    // Older copies of a drawing name only the files. New ones identify the source even outside loaded history.
    if (item.seq === seq) {
      if (item.attachment) files.add(item.attachment.id);
      for (const file of item.attachments ?? []) files.add(file.id);
    }
  }
  const strip = (list) => {
    let changed = false;
    const next = list.map((m) => {
      if (hidden.has(m.seq) && !m.removed) {
        changed = true;
        return removedMessage(m, recalled);
      }
      if (m.card && withdrawn.has(m.seq)) {
        changed = true;
        m = { ...m, card: { ...m.card, selected: null, closed: "answered" } };
      }
      const drawing = withoutRemovedSources(m, source => source.seq === seq || files.has(source.id));
      if (drawing !== m) changed = true;
      m = drawing;
      if (m.replyTo?.visible && hidden.has(m.replyTo.seq)) {
        changed = true;
        return { ...m, replyTo: { seq: m.replyTo.seq, visible: false, ...reason } };
      }
      return m;
    });
    return changed ? next : list;
  };
  const held = state.messages[conversationId] ?? [];
  const list = strip(held);
  const win = state.windows?.[conversationId];
  const shown = win ? strip(win.messages) : null;
  let next = state;
  const key = recalled ? "recalls" : "hiddenByOperator";
  const known = state[key]?.[conversationId];
  if (!known?.has(seq)) next = { ...state, [key]: { ...state[key], [conversationId]: new Set(known).add(seq) } };
  if (list !== held) next = { ...next, messages: { ...next.messages, [conversationId]: list } };
  if (win && shown !== win.messages) next = { ...next, windows: { ...next.windows, [conversationId]: { ...win, messages: shown } } };
  return next;
}

function markHeldMessages(state, conversationId, mark) {
  if (!state.conversations[conversationId]) return state;
  const win = state.windows[conversationId];
  return {
    ...state,
    messages: { ...state.messages, [conversationId]: mark(state.messages[conversationId] ?? []) },
    windows: win ? { ...state.windows, [conversationId]: { ...win, messages: mark(win.messages) } } : state.windows,
  };
}

/** My confirmation or discard was answered: the card says so at once (the `agent` push refetches the others). */
export function setProposalStatus(state, conversationId, proposalId, status) {
  const mark = (list) => list.map((m) => (m.proposal?.id === proposalId ? { ...m, proposal: { ...m.proposal, status } } : m));
  return markHeldMessages(state, conversationId, mark);
}

/**
 * My undo, confirmation or discard of a memory change was answered with its new `status`: the notice says so at once (the
 * service pushes it again with the same status). Nothing changes for a change not held.
 */
export function setMemoryChangeStatus(state, conversationId, changeId, status) {
  const mark = (list) =>
    list.map((m) => (m.system?.event === "memory_changed" && m.system.changeId === changeId ? { ...m, system: { ...m.system, status, pending: status === "pending" } } : m));
  return markHeldMessages(state, conversationId, mark);
}

// ───────── whispers (see the header)

const WHISPER_STATUSES = new Set(["open", "telling", "told", "accepted", "declined", "expired"]);
const WHISPER_ACTIONS = new Set(["tell", "dismiss"]);

/** At most this many hits of a `found_elsewhere` whisper are kept (the service sends at most 5). */
const WHISPER_HITS_MAX = 5;
const HIT_KEYS = ["where", "who", "when", "text"];

/**
 * What a `found_elsewhere` whisper found (its `detail.hits`, sent to me alone: README "Whispers"): each hit with its four
 * strings, at most WHISPER_HITS_MAX; a hit that is not one is left out.
 */
function hitsOf(w) {
  const hits = w.kind === "found_elsewhere" ? w.detail?.hits : null;
  if (!Array.isArray(hits)) return [];
  return hits
    .filter((h) => h && typeof h === "object" && HIT_KEYS.every((k) => typeof h[k] === "string"))
    .slice(0, WHISPER_HITS_MAX)
    // (Its message's mentions that fit the text shown, ids as sent: drawn by the one drawn-text function.)
    .map(({ where, who, when, text, mentions }) => ({ where, who, when, text, mentions: mentionsIn(text, mentions) }));
}

/** A moment the service sent (an ISO instant). */
const isMoment = (value) => typeof value === "string" && !Number.isNaN(Date.parse(value));

/** A whisper as the service sends it (README "Whispers"), only the fields shown; null when it is not one. */
function whisperOf(w) {
  if (!w || typeof w !== "object" || typeof w.id !== "string" || typeof w.conversationId !== "string") return null;
  if (!Number.isSafeInteger(w.afterSeq) || w.afterSeq < 0 || typeof w.text !== "string" || !WHISPER_STATUSES.has(w.status)) return null;
  const hits = hitsOf(w);
  return {
    id: w.id,
    conversationId: w.conversationId,
    agentId: typeof w.agentId === "string" ? w.agentId : null,
    afterSeq: w.afterSeq,
    kind: typeof w.kind === "string" ? w.kind : null,
    text: w.text,
    actions: Array.isArray(w.actions) ? [...new Set(w.actions.filter((a) => WHISPER_ACTIONS.has(a)))] : [],
    status: w.status,
    createdAt: typeof w.createdAt === "string" ? w.createdAt : null,
    revision: Number.isSafeInteger(w.revision) ? w.revision : 0,
    ...(w.lastTellFailed === true ? { lastTellFailed: true } : {}),
    // An open found_elsewhere one reads expired from then (its day): the view says so at that moment (viewmodel.js).
    ...(isMoment(w.openUntil) ? { openUntil: w.openUntil } : {}),
    ...(hits.length > 0 ? { hits } : {}),
    // A used-up allowance reminder's instant (`detail.resetsAt`, task TZ): the view words it in this browser's clock (`whisperText`).
    ...(w.kind === "allowance" && isMoment(w.detail?.resetsAt) ? { resetsAt: w.detail.resetsAt } : {}),
  };
}

/** The answered and expired whispers held of the conversations in `kept` (an open one's state is the next snapshot's). */
function answeredWhispers(held, kept) {
  const out = {};
  for (const [id, byId] of Object.entries(held)) {
    if (!(id in kept)) continue;
    const answered = filterValues(byId, (w) => w.status !== "open");
    if (Object.keys(answered).length > 0) out[id] = answered;
  }
  return out;
}

/**
 * `list` put into the held whispers of their conversations (one not held keeps none). A copy of a lower `revision` than the
 * one held never replaces it; of the same revision, an answer is never undone by a copy saying open (the order before
 * revisions were sent). One that went when I cleared its chat does not come back.
 */
function putWhispers(state, list) {
  if (!Array.isArray(list) || list.length === 0) return state;
  const before = state.whispers ?? {};
  let whispers = before;
  for (const raw of list) {
    const w = whisperOf(raw);
    const conv = state.conversations[w?.conversationId];
    if (!conv || wentWithChat(conv, w)) continue;
    const held = whispers[w.conversationId]?.[w.id];
    if (held && (w.revision < held.revision || (w.revision === held.revision && held.status !== "open" && w.status === "open"))) continue;
    whispers = { ...whispers, [w.conversationId]: { ...(whispers[w.conversationId] ?? {}), [w.id]: w } };
  }
  return whispers === before ? state : { ...state, whispers };
}

/** A whisper pushed (`whisper`), or answered by my own request: put in, or replacing the copy held. */
export const applyWhisper = (state, wire) => putWhispers(state, [wire]);
/** A page of the list route (`GET /api/conversations/:id/whispers`): merged into the held ones. */
export const applyWhispers = (state, list) => putWhispers(state, list);
/** A whisper the service no longer has (404): gone from the held ones. */
export function dropWhisper(state, conversationId, whisperId) {
  const held = state.whispers?.[conversationId];
  if (!held || !(whisperId in held)) return state;
  const rest = without(held, whisperId);
  return { ...state, whispers: Object.keys(rest).length > 0 ? { ...state.whispers, [conversationId]: rest } : without(state.whispers, conversationId) };
}
/** Whether I may have whispers in a held conversation: my Agent's own, one with an Agent of mine among its members, or one I hold whispers of. */
export function mayWhisper(state, conversationId) {
  const conv = state.conversations[conversationId];
  if (!conv) return false;
  if (conv.type === "agent" || Object.keys(state.whispers?.[conversationId] ?? {}).length > 0) return true;
  return conv.members.some((m) => m.id !== state.me?.id && ownsAgent(state, m.id));
}

// ───────── runs and streams

const RUN_RANK = { queued: 0, running: 1 };
const runRank = (status) => RUN_RANK[status] ?? 2;

function wireRun(run) {
  const out = { id: run.id, status: run.status, retryable: Boolean(run.retryable) };
  // A new Agent's first reply (owner, 2026-12-04): the chat says it is being greeted.
  if (run.greets === true) out.greets = true;
  if (typeof run.error === "string") out.error = run.error;
  if (typeof run.resetsAt === "string") out.resetsAt = run.resetsAt;
  // A told reply's 重试 is offered until then (its whisper's day): the view stops offering it at that moment (viewmodel.js).
  if (isMoment(run.retryableUntil)) out.retryableUntil = run.retryableUntil;
  // The owner's 重新生成 (`redraws`): the owner message whose picture this reply draws again.
  if (Number.isSafeInteger(run.redraws) && run.redraws > 0) out.redraws = run.redraws;
  // No answer came the time before: it is being tried again by itself. (A push of what its tool does says it no more: it has answered.)
  if (run.again === true) out.again = true;
  // The model a failed reply asked, which need not be the Agent's now. (Of a site model another one stood in for: only that it was the site's.)
  const asked = wireModel(run.asked) ?? (run.asked?.source === "site" ? { source: "site" } : null);
  if (asked) out.asked = asked;
  return out;
}

const isActive = (status) => status === "queued" || status === "running";

/**
 * The kinds of a tool's work a running reply's status may say (a `run` push's `activity`; `ask`: an errand, 托办; `image`: a picture being
 * made; `picture` and `picture_failed`: the call stored a picture or ended without one; `table`, `document`, `pdf`: an Excel, Word or PDF file being made);
 * anything else is none.
 */
const ACTIVITIES = new Set(["search", "file", "time", "web", "ask", "image", "picture", "picture_failed", "table", "document", "pdf"]);
const isActivity = (value) => typeof value === "string" && ACTIVITIES.has(value);
/**
 * How far a picture being drawn is, as its vendor says (a `run` push's `progress` with `activity` image, only when the vendor says): a
 * number in 0..1, kept on the push that carried it alone — a push without one says nothing of it (the page's loader keeps what it was
 * last told, ui/AiImageLoader.jsx).
 */
const isProgress = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;

/** Whether a message of the conversation's Agent after `since` is held (or shown in a detached window). */
function heldReplyAfter(state, conversationId, since) {
  const conv = state.conversations[conversationId];
  const shown = [...(state.messages[conversationId] ?? []), ...(state.windows[conversationId]?.messages ?? [])];
  // A buffered push can follow a snapshot containing just the acknowledgement. As in noteRunPosted,
  // only the answer itself can take the place of the bubble that is still drawing.
  return shown.some((m) => m.seq > since && m.ack !== true && fromAgent(conv, m));
}

/**
 * The latest run of a held conversation, or null for none. `ordered`: it comes in order with this connection's pushes
 * (a `run` push; the answer of my own retry that replaces the failed run it retried). Otherwise it is an answer
 * (`GET .../run`) that may be older than the pushes already applied, so:
 * - it never replaces a run named by a push of this connection with another run or with none (a `null` read before
 *   that run existed would hide it; a failure dismissed in another tab stays here until dismissed here or reconnected);
 * - the run it brings is `joined` (no piece of it is taken: its reply may already be held).
 * An ordered run gets its `since`: the conversation's lastSeq now, or (`since` given) the seq the push says its reply comes
 * after, or for a push that waited while a snapshot was fetched the lastSeq from before that snapshot; a message of the
 * Agent already held after it is the run's reply (the snapshot brought it), so the run is posted at once. `after`, the seq the push
 * itself says its reply comes after, is right over any place taken before it: an answer to an earlier message is not this one's.
 * Either way the same run's status only moves forward and it keeps what is known of it (`posted`, `since`); a failed
 * run I dismissed does not come back; a run that is not running, or is posted, has no stream; a newer run ends the
 * older one's stream. `activity`: what the push says its tool is doing now (`search`, `file`, `time`), kept on a run
 * that is running and in order only; every push says it anew (one without it: nothing is being looked at).
 */
export function applyRun(state, conversationId, run, { ordered = true, since, after, activity, progress, gistAt } = {}) {
  const conv = state.conversations[conversationId];
  if (!conv) return state;
  if (run !== null && !(run && typeof run.id === "string" && typeof run.status === "string")) return state;
  const prev = state.runs[conversationId] ?? null;
  let next = run === null ? null : wireRun(run);
  if (next && next.status === "failed" && state.dismissed[conversationId] === next.id) next = null;
  if (!ordered && prev && !prev.joined && (next === null || next.id !== prev.id)) return state;
  // (An older frame, as `runSlot` says: none ends while another is active. One not known for sure gives way here too.)
  if (ordered && next && prev && !prev.unknown && next.id !== prev.id && isActive(prev.status) && !isActive(next.status)) return state;
  const from = typeof since === "number" ? since : conv.lastSeq;
  let placed = false;
  if (next && prev && prev.id === next.id) {
    if (runRank(next.status) < runRank(prev.status)) return state;
    if (prev.posted) next.posted = true;
    if (prev.greets) next.greets = true;
    if (ordered && Number.isSafeInteger(after) && after !== prev.since) {
      placed = true;
      delete next.posted;
    } else if (ordered && prev.joined) placed = true; // from now on in order with the pushes
    else if (prev.joined) next.joined = true;
    else {
      next.since = prev.since;
      if (!ordered && !prev.again) delete next.again; // (it has answered since: the pushes say so)
    }
  } else if (next) {
    if (ordered) placed = true;
    else next.joined = true;
  }
  if (!ordered && next?.joined && Number.isSafeInteger(after)) next.since = after;
  if (placed) {
    next.since = from;
    if (!next.posted && heldReplyAfter(state, conversationId, from)) next.posted = true;
  }
  if (next && ordered && !next.joined && next.status === "running" && isActivity(activity)) next.activity = activity;
  // A GET of this same running reply has no live fields. It may have left before the tool even started.
  // Keep what this connection actually saw. A reconnect has already dropped it (clearStreams).
  if (!ordered && next?.status === "running" && !next.joined && prev?.id === next.id && prev.activity) {
    next.activity = prev.activity;
    if (prev.progress !== undefined) next.progress = prev.progress;
  }
  // A run known only from an answer (a page loaded, or connected again, while it draws): no push of this connection said it draws, so
  // the answer does (`activity` image: the service reads the run's picture record). Until a push names the run, the latest answer's word.
  if (!ordered && next?.status === "running" && next.joined && activity === "image") next.activity = "image";
  if (next?.activity === "image" && isProgress(progress)) next.progress = progress;
  // A provisional place lives only on the ordered run. The last committed one stays on the conversation,
  // so a failed attempt, a disconnect or an ordinary tool push cannot erase it. Keep gist out of ACTIVITIES:
  // that list is shared with groups, including the slots of Agents belonging to other people.
  if (conv.type === "agent" && next?.status === "running" && !next.joined) {
    if (!ordered && prev?.id === next.id && prev.tidyingAt) next.tidyingAt = prev.tidyingAt;
    if (ordered && Number.isSafeInteger(gistAt) && gistAt > 0) {
      if (activity === "gist") next.tidyingAt = gistAt;
      if (activity === null) state = { ...state, conversations: { ...state.conversations, [conversationId]: { ...conv, gistAt } } };
    }
  }
  let streams = state.streams;
  if (prev && prev.id !== next?.id) streams = without(streams, prev.id);
  if (next && (next.status !== "running" || next.posted)) streams = without(streams, next.id);
  return { ...state, runs: { ...state.runs, [conversationId]: next }, streams };
}

/**
 * A new Agent's greeting run, as the create answer named it (`greeting`; owner, 2026-12-04): its chat shows it being written from its
 * first frame, never waiting for a `run` push that came before the conversation was held, nor for `GET …/run`. Its conversation held:
 * its run at once, as an answer is (not ordered: a push of it already applied wins, and a later push puts it in order, so it streams).
 * Not held yet: kept (`greetings`) until a sync brings it (`placeGreetings`). Anything that is no run changes nothing.
 */
export function noteGreeting(state, conversationId, run) {
  if (typeof conversationId !== "string" || !(run && typeof run.id === "string" && typeof run.status === "string")) return state;
  if (state.conversations[conversationId]) return applyRun(state, conversationId, run, { ordered: false });
  return { ...state, greetings: { ...(state.greetings ?? {}), [conversationId]: run } };
}

/**
 * The greetings kept for conversations a sync has just brought (`noteGreeting`): each placed as its conversation's run when the
 * conversation has nothing in it yet (lastSeq 0: its greeting has not posted) and no run is held for it; dropped either way. Those of
 * conversations still not held stay.
 */
function placeGreetings(state, kept = {}) {
  let next = state;
  const left = {};
  for (const [id, run] of Object.entries(kept)) {
    const conv = next.conversations[id];
    if (!conv) left[id] = run;
    else if (conv.lastSeq === 0 && !next.runs[id]) next = applyRun(next, id, run, { ordered: false });
  }
  return { ...next, greetings: left };
}

/**
 * The most characters kept (and shown) of a reply being written, and of its thinking: what a run streams beyond them is
 * dropped. The bubble lays out its whole text on every piece, so its text has an end; the stored message, when it
 * arrives, replaces the bubble whatever was kept here.
 */
export { STREAM_CHARS };

/**
 * `kept` with `added` after it: `[text, cut]`. Up to STREAM_CHARS, never ending in half a surrogate pair; `cut` when
 * something of `added` was dropped. Once `wasCut`, nothing is added any more (not even where the cut left room for
 * one more unit: the text would go on after a gap).
 */
function streamedUpTo(kept, added, wasCut) {
  if (wasCut) return [kept, true];
  if (!added) return [kept, false];
  const room = STREAM_CHARS - kept.length;
  if (added.length <= room) return [kept + added, false];
  let take = added.slice(0, room);
  const last = take.charCodeAt(take.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) take = take.slice(0, -1);
  return [kept + take, true];
}

/**
 * A `delta` push: appended to the stream of the conversation's run only while that run is running, in order with this
 * connection's pushes, and its message has not arrived; anything else (an unknown, joined or finished run, another
 * conversation's) is ignored. The stream keeps the first STREAM_CHARS characters of the text and of the thinking;
 * `cut` / `reasoningCut` (only when true) say that more came and was dropped. A delta that changes nothing that is
 * kept returns the same state. What stands there from before this connection (`before`) takes no piece, for some may be
 * missing between: it stays until the piece after a reset (`anew`) — all that is written so far — takes its place at once.
 */
export function applyDelta(state, { conversationId, runId, text, reasoning, reset } = {}) {
  const run = state.runs[conversationId];
  if (!run || run.id !== runId || run.status !== "running" || run.posted || run.joined || run.unknown) return state;
  // A replacement draft, unlike an acknowledgement, has no message to clear the bubble. Both the words
  // and thinking (including their length limits) start afresh. The run still accepts the very next piece.
  const held = state.streams[runId];
  const old = held?.before !== undefined;
  if (reset === true) {
    if (!held) return state;
    return { ...state, streams: old ? { ...state.streams, [runId]: { ...held, anew: true } } : without(state.streams, runId) };
  }
  if (old && !held.anew) return state;
  const addText = typeof text === "string" ? text : "";
  const addReasoning = typeof reasoning === "string" ? reasoning : "";
  if (!addText && !addReasoning) return old ? { ...state, streams: without(state.streams, runId) } : state;
  const prev = held && !old ? held : { text: "", reasoning: "" };
  const [nextText, cut] = streamedUpTo(prev.text, addText, Boolean(prev.cut));
  const [nextReasoning, reasoningCut] = streamedUpTo(prev.reasoning, addReasoning, Boolean(prev.reasoningCut));
  const next = { text: nextText, reasoning: nextReasoning };
  if (cut) next.cut = true;
  if (reasoningCut) next.reasoningCut = true;
  if (next.text === prev.text && next.reasoning === prev.reasoning && next.cut === prev.cut && next.reasoningCut === prev.reasoningCut) return state;
  return { ...state, streams: { ...state.streams, [runId]: next } };
}

/**
 * A new connection: every run held — in an Agent's conversation or in a group — is known only from before it (`joined`)
 * until a push of this connection names it again, and what its tool was doing then (`activity`) is not shown any more. (A
 * group slot that then says nothing at all is forgotten.) What was streamed of a reply that was still being written stays
 * in sight, marked with the position now (`before`): what of the Agent comes after it was posted meanwhile (noteRunPosted),
 * and all that is written so far takes its place (applyDelta).
 */
export function clearStreams(state) {
  const settled = Object.values(state.runs).every((r) => !r || r.joined);
  const groupsSettled = Object.values(state.groupRuns).every((slots) => Object.values(slots).every((slot) => slot.joined));
  if (settled && groupsSettled && Object.keys(state.streams).length === 0) return state;
  const runs = {};
  const streams = {};
  for (const [id, r] of Object.entries(state.runs)) {
    const stream = r && state.streams[r.id];
    if (stream) {
      const { anew: _anew, ...words } = stream;
      streams[r.id] = { ...words, before: state.conversations[id].position };
    }
    if (!r || r.joined) runs[id] = r;
    else {
      const { since: _since, activity: _activity, tidyingAt: _tidyingAt, ...rest } = r;
      runs[id] = { ...rest, joined: true };
    }
  }
  const groupRuns = {};
  for (const [id, slots] of Object.entries(state.groupRuns)) {
    const kept = {};
    for (const [agentId, slot] of Object.entries(slots)) {
      const { since: _since, activity: _activity, ...rest } = slot;
      const known = { ...rest, joined: true };
      if (!emptySlot(known)) kept[agentId] = known;
    }
    if (Object.keys(kept).length > 0) groupRuns[id] = kept;
  }
  return { ...state, runs, streams, groupRuns };
}

/**
 * The run of a conversation could not be fetched: a queued or running run held from before may long have ended, so
 * it is not shown as replying any more (`unknown`) until a push or an answer says what it is.
 */
export function markRunUnknown(state, conversationId) {
  const run = state.runs[conversationId];
  if (!run || !isActive(run.status) || run.unknown) return state;
  return { ...state, runs: { ...state.runs, [conversationId]: { ...run, unknown: true } }, streams: without(state.streams, run.id) };
}

/** I closed the failure notice of `runId`: it is not shown again, also when a late answer still carries it. */
export function dismissRunOf(state, conversationId, runId) {
  if (!state.conversations[conversationId] || typeof runId !== "string") return state;
  const held = state.runs[conversationId];
  return {
    ...state,
    dismissed: { ...state.dismissed, [conversationId]: runId },
    runs: held?.id === runId ? { ...state.runs, [conversationId]: null } : state.runs,
  };
}

// ───────── an Agent's reply in a group (see the header)

const GROUP_STATES = new Set(["replying", "unavailable"]);
const isGroupState = (value) => value === null || GROUP_STATES.has(value);
const isRun = (run) => Boolean(run) && typeof run.id === "string" && typeof run.status === "string";

/**
 * Whether `agentId` is one of my Agents: its record is mine (`GET /api/agents`), its principal names me as its owner,
 * or — naming no owner — I hold its conversation (only its owner has one). Anyone else's otherwise (the safe side).
 */
export function ownsAgent(state, agentId) {
  if (state.agents[agentId]) return true;
  const owner = state.principals[agentId]?.ownerId;
  if (typeof owner === "string") return owner === state.me?.id;
  return Object.values(state.conversations).some((c) => c.type === "agent" && c.agentId === agentId);
}

/** Which status of a run each state of an `answer` stands for: `replying` and `stopped`, and no other. */
const ANSWERS = new Map([["replying", "running"], ["stopped", "stopped"]]);
/** Whether `conv` is my chat with somebody else's Agent (a group of Agents and the chat of two have Agents alone for participants). */
const isMyChatWithAgent = (state, conv) => conv.type === "agent_social" && (conv.social?.participants ?? []).includes(state.me?.id);

/**
 * What a push or an answer's entry says of an Agent's latest reply in `conv`, a group, as this reader may keep it: the Run for
 * the owner (`{run}`), only the state for anyone else (`{state}`); null when it says nothing usable. For someone else's
 * Agent nothing but `state` is ever read, whatever else the entry carries — and `answer`, in my chat with it: which reply answers
 * what I asked, so that I can stop it, and whether it was stopped. That is held as a run (`asked`) of which nothing else is known.
 */
function slotValue(state, conv, agentId, entry) {
  // What its tool is doing now (a push's `activity`), for either: a kind, never more.
  const activity = isActivity(entry.activity) ? { activity: entry.activity, ...(entry.activity === "image" && isProgress(entry.progress) ? { progress: entry.progress } : {}) } : {};
  const after = Number.isSafeInteger(entry.after) ? { after: entry.after } : {};
  if (ownsAgent(state, agentId) && isRun(entry.run)) return { run: wireRun(entry.run), ...after, ...activity };
  if (isRun(entry.answer) && ANSWERS.has(entry.answer.status) && isMyChatWithAgent(state, conv))
    return { run: { id: entry.answer.id, status: ANSWERS.get(entry.answer.status), retryable: false }, asked: true, ...after, ...activity };
  if ("state" in entry && isGroupState(entry.state)) return { state: entry.state, ...activity };
  return null;
}

/** A slot that says nothing and guards nothing: known only from an answer or from before, no run, no closed failure. */
const emptySlot = (slot) => Boolean(slot.joined) && !slot.dismissed && ("run" in slot ? slot.run === null : slot.state === null);

/** Whether a message of `agentId` after `since` is held in the group (or shown in a detached window). */
function heldMessageOf(state, conversationId, agentId, since) {
  const shown = [...(state.messages[conversationId] ?? []), ...(state.windows[conversationId]?.messages ?? [])];
  // The snapshot can be ahead of a buffered run push by just the acknowledgement. As in the
  // Agent's own conversation, the reply that delivers the picture is still to come.
  return shown.some((m) => m.seq > since && m.senderId === agentId && m.kind !== "system" && m.ack !== true);
}

/**
 * The slot after `run` (or none) of my Agent, or of the one I asked in my chat with it (`asked`): `applyRun`'s rules, for one Agent of the
 * group (`activity` likewise).
 */
function runSlot(prev, { run, asked, after, activity, progress }, ordered, from, heldReply) {
  const prevRun = prev && "run" in prev ? prev.run : null;
  let next = run;
  if (next && next.status === "failed" && prev?.dismissed === next.id) next = null;
  // An answer never replaces what a push of this connection named with another run, or with none.
  if (!ordered && prev && !prev.joined && !prev.unknown && (next === null || next.id !== prevRun?.id)) return prev;
  // Nor does a push naming another run that has ended while the one held is queued or running: an Agent has at most one
  // reply queued or running in a conversation, and none ends while another is active, so that frame is older than what is
  // held (a failed told reply's slot pushed again late, say). One held but not known for sure (`unknown`) gives way. And of the
  // answer to what I asked (`asked`) a push says how the latest one stands as it is sent: never an older one.
  if (ordered && next && !asked && prevRun && !prev.unknown && next.id !== prevRun.id && isActive(prevRun.status) && !isActive(next.status)) return prev;
  const slot = { run: next, ...(asked ? { asked: true } : {}) };
  if (prev?.dismissed) slot.dismissed = prev.dismissed;
  let placed = false;
  if (next && prevRun && prevRun.id === next.id) {
    if (runRank(next.status) < runRank(prevRun.status)) return prev;
    if (prev.posted) slot.posted = true;
    if (ordered && prev.joined) placed = true;
    else if (prev.joined) slot.joined = true;
    else {
      slot.since = prev.since;
      if (!ordered && !prevRun.again) delete next.again;
    }
  } else if (next) {
    if (ordered) placed = true;
    else slot.joined = true;
  } else if (!ordered) slot.joined = true;
  if (placed) {
    slot.since = from;
    if (!slot.posted && heldReply(from)) slot.posted = true;
  }
  if (after !== undefined) slot.since = after; // (a stopped one, pushed or read: the last message there was then, others' too)
  if (ordered && !slot.joined && next?.status === "running" && activity) slot.activity = activity;
  if (!ordered && next?.status === "running" && !slot.joined && prevRun?.id === next.id && DRAWING.has(prev.activity)) {
    slot.activity = prev.activity;
    if (prev.progress !== undefined) slot.progress = prev.progress;
  }
  // Known only from an answer (`GET …/runs`) while it draws: the answer says so, as `applyRun`'s.
  if (!ordered && slot.joined && next?.status === "running" && activity === "image") slot.activity = "image";
  if (slot.activity === "image" && progress !== undefined) slot.progress = progress;
  // A reply that draws (`drew`, kept for its run): the page keeps its picture's waiting box by the run (viewmodel `groupRunRow`).
  if (next && ((prev?.drew && prevRun?.id === next.id) || DRAWING.has(slot.activity))) slot.drew = true;
  return slot;
}

/** A drawing in progress or its outcome, while the reply that delivers it is still being written. */
const DRAWING = new Set(["image", "picture", "picture_failed"]);

/**
 * Someone else's Agent's slot after `value` (there is no run id to tell runs apart: a push is the latest word), and what
 * its tool is doing while it is replying (`activity`, a push's; an answer's `image` while it draws). For a reply that draws, what
 * stands for its run: `replyFrom` — the lastSeq when this connection first saw it draw (its reply comes after it) — and `drew`, both
 * kept across its pushes and across an answer (a reconnect's `GET …/runs`, which says no more than `replying`) until its reply is
 * held (a later reply starts afresh): the page keeps its picture's waiting box by them (viewmodel `groupRunRow`).
 */
function memberSlot(prev, value, ordered, from, heldReply, activity, progress) {
  if (!ordered && prev && !prev.joined && !prev.unknown) return prev;
  const slot = { state: value };
  if (!ordered) {
    slot.joined = true;
    if (value === "replying" && activity === "image") slot.activity = "image";
  } else {
    slot.since = from;
    if (value === "replying" && heldReply(from)) slot.posted = true;
    if (value === "replying" && activity) slot.activity = activity;
    if (slot.activity === "image" && progress !== undefined) slot.progress = progress;
  }
  if (value === "replying") {
    // Still the reply that drew: replying since, and none of the Agent's held after where its drawing was first seen — known from
    // `posted` while in order with the pushes, from the messages once known only from an answer (`joined`).
    const same = prev && !prev.posted && prev.state === "replying" && typeof prev.replyFrom === "number" && (!prev.joined || !heldReply(prev.replyFrom));
    if (same && prev.drew) slot.drew = true;
    if (DRAWING.has(slot.activity)) slot.drew = true;
    if (slot.drew) slot.replyFrom = same ? prev.replyFrom : from;
  }
  return slot;
}

function putGroupSlot(state, conversationId, agentId, value, { ordered, since }) {
  const conv = state.conversations[conversationId];
  const slots = state.groupRuns[conversationId] ?? {};
  const prev = slots[agentId] ?? null;
  const from = typeof since === "number" ? since : conv.lastSeq;
  const heldReply = (after) => heldMessageOf(state, conversationId, agentId, after);
  const next =
    "run" in value ? runSlot(prev, value, ordered, from, heldReply) : memberSlot(prev, value.state, ordered, from, heldReply, value.activity, value.progress);
  if (next === prev) return state;
  return putGroupSlots(state, conversationId, emptySlot(next) ? without(slots, agentId) : { ...slots, [agentId]: next });
}

/**
 * A `run` push of a group (`{conversationId, agentId, run}` to the Agent's owner, `{conversationId, agentId, state, answer?}` to
 * everyone else), or my own retry's answer (`{run}`, in order). `ordered`, `since`: as for `applyRun`. A push that names
 * no Agent, no usable run or state, or a conversation that is not a held group changes nothing.
 */
export function applyGroupRun(state, conversationId, agentId, push, { ordered = true, since } = {}) {
  const conv = state.conversations[conversationId];
  if (!conv || !holdsGroupRuns(conv.type) || typeof agentId !== "string" || !push || typeof push !== "object") return state;
  const value = slotValue(state, conv, agentId, push);
  return value ? putGroupSlot(state, conversationId, agentId, value, { ordered, since }) : state;
}

/**
 * `GET /api/conversations/:id/runs` (`{runs: [{agentId, state?, run?, answer?, after?}]}`): an answer, applied by the rules that make a
 * late one harmless. An Agent it does not list has nothing to show (unless a push of this connection said otherwise).
 * A malformed answer changes nothing.
 */
export function applyGroupRuns(state, conversationId, answer) {
  const conv = state.conversations[conversationId];
  if (!conv || !holdsGroupRuns(conv.type) || !Array.isArray(answer?.runs)) return state;
  if (!answer.runs.every((e) => e && typeof e === "object" && typeof e.agentId === "string")) return state;
  let next = state;
  const listed = new Set();
  for (const entry of answer.runs) {
    listed.add(entry.agentId);
    const value = slotValue(next, conv, entry.agentId, entry);
    if (value) next = putGroupSlot(next, conversationId, entry.agentId, value, { ordered: false });
  }
  for (const [agentId, slot] of Object.entries(next.groupRuns[conversationId] ?? {})) {
    if (!listed.has(agentId)) next = putGroupSlot(next, conversationId, agentId, "run" in slot ? { run: null } : { state: null }, { ordered: false });
  }
  return next;
}

/** I closed the failure notice of my Agent's `runId` in the group: as `dismissRunOf`. */
export function dismissGroupRunOf(state, conversationId, agentId, runId) {
  if (!holdsGroupRuns(state.conversations[conversationId]?.type) || typeof agentId !== "string" || typeof runId !== "string") return state;
  const slots = state.groupRuns[conversationId] ?? {};
  const held = slots[agentId];
  const slot = held && "run" in held && held.run?.id !== runId ? { ...held, dismissed: runId } : { run: null, joined: true, dismissed: runId };
  return putGroupSlots(state, conversationId, { ...slots, [agentId]: slot });
}

/** The runs of a group could not be fetched: a reply held as being written may long have ended, so it is not shown. */
export function markGroupRunsUnknown(state, conversationId, { joinedOnly = false } = {}) {
  const slots = state.groupRuns[conversationId];
  if (!slots) return state;
  let next = null;
  for (const [agentId, slot] of Object.entries(slots)) {
    // A missing snapshot entry says nothing about a push received since reconnecting.
    if ((joinedOnly && !slot.joined) || !replyingSlot(slot) || slot.unknown) continue;
    next ??= { ...slots };
    next[agentId] = { ...slot, unknown: true };
  }
  return next ? putGroupSlots(state, conversationId, next) : state;
}

// ───────── providers, usage, the site's models

/** A site model keeps what the catalogue reports of it (`reportedOf`) without `reportedTools`: its tools are the operator's word (and its levels arrive as they can run). */
const siteReported = (m) => {
  const { reportedTools: _reportedTools, alwaysThinks: _alwaysThinks, ...media } = reportedOf(m);
  return media;
};

/** Why a model is called through its interface (`basis` of the service's route): the owner's choice, a declaration, its family, or the default. */
const ROUTE_BASES = ["owner", "kept", "declared", "family", "default"];

/** A provider's public fields, and nothing else: whatever an answer carries, no key is ever kept (or passed on). */
export function publicProvider(answer) {
  const p = answer ?? {};
  // The interfaces it has (design 2026-12-04 §10): `{protocol, baseUrl (effective), override}`; an answer of before several
  // interfaces names its one `protocol` instead, which is then what `protocol` holds here.
  const endpoints = (Array.isArray(p.endpoints) ? p.endpoints : [])
    .filter((e) => isInterface(e?.protocol))
    .map((e) => ({ protocol: e.protocol, baseUrl: e.baseUrl ?? null, override: e.override === true }));
  return {
    id: p.id,
    name: p.name,
    protocol: isInterface(p.protocol) ? p.protocol : (endpoints[0]?.protocol ?? p.protocol),
    baseUrl: p.baseUrl,
    keyLast4: p.keyLast4,
    ...(endpoints.length > 0 ? { endpoints } : {}),
    models: (Array.isArray(p.models) ? p.models : []).map((m) => {
      const levels = modelLevels(m.reasoningLevels);
      const reported = modelLevels(m.reportedLevels);
      // What its sources declare it is served on (in the order interfaces are listed); nothing for a model that declares nothing.
      const declared = Array.isArray(m.declared) ? Object.keys(INTERFACE_NAMES).filter((id) => m.declared.includes(id)) : [];
      return {
        name: m.name,
        // An explicit false wins even over a positive hint. Filling a missing field with false here
        // would turn a reload followed by a change to another row into three permanent choices.
        ...(typeof m.vision === "boolean" ? { vision: m.vision } : {}),
        ...(typeof m.pdf === "boolean" ? { pdf: m.pdf } : {}),
        ...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}),
        ...(m.automaticAbilities ? { automaticAbilities: providerAbilities(m.automaticAbilities) } : {}),
        ...(Number.isInteger(m.contextTokens) ? { contextTokens: m.contextTokens } : {}),
        ...(Number.isInteger(m.effectiveContextTokens) ? { effectiveContextTokens: m.effectiveContextTokens } : {}),
        // With a saved size: what clearing it would give (the service, read only).
        ...(Number.isInteger(m.automaticContextTokens) ? { automaticContextTokens: m.automaticContextTokens } : {}),
        ...(levels ? { reasoningLevels: levels } : {}),
        // What the catalogue lists for it (the service, read only): what returning to automatic would use.
        ...(reported ? { reportedLevels: reported } : {}),
        // Whether its replies may be offered tools, only when its entry says it (absent: not known yet, so they are).
        ...(typeof m.tools === "boolean" ? { tools: m.tools } : {}),
        // What the catalogue reports of it (read only, each only as true; never sent back): for the marks (ui/ModelMarks.jsx).
        ...reportedOf(m),
        // Which interface it is called through (`via`, and `basis` for why), or why it cannot be (`unavailable`, with every
        // interface it `declared`); the interface stored for it and whose choice that is (`interface`, `interfaceBy`: the page's 高级).
        ...(isInterface(m.via) ? { via: m.via } : {}),
        ...(ROUTE_BASES.includes(m.basis) ? { basis: m.basis } : {}),
        // With its owner's choice: where 自动 would call it instead (the service's rule; read only).
        ...(isInterface(m.automaticVia) ? { automaticVia: m.automaticVia } : {}),
        ...(m.unavailable === "interface_off" || m.unavailable === "address_changed" ? { unavailable: m.unavailable } : {}),
        ...(declared.length > 0 ? { declared } : {}),
        ...(isInterface(m.interface) ? { interface: m.interface } : {}),
        ...(m.interfaceBy === "owner" || m.interfaceBy === "migration" || m.interfaceBy === "kept" ? { interfaceBy: m.interfaceBy } : {}),
        // Only the interface names travel here. The saved key's generation and the reply record stay at the service.
        ...(Array.isArray(m.replied) ? { replied: m.replied.filter(isInterface) } : {}),
        ...(m.refused === true ? { refused: true } : {}),
        // What was learned of its tools on the interface it is called through (read only, for the page's mark).
        ...(typeof m.learnedTools === "boolean" ? { learnedTools: m.learnedTools } : {}),
      };
    }),
  };
}

/**
 * The three answers as the service resolves them. Keep this separate from the model used for an edit:
 * the form, the picker and the warning under an image need today's answers, a save needs only the choices.
 */
export function providerAbilities(model) {
  return {
    vision: model.vision ?? model.automaticAbilities?.vision ?? false,
    pdf: model.pdf ?? model.automaticAbilities?.pdf ?? false,
    reasoning: model.reasoning ?? model.automaticAbilities?.reasoning ?? false,
  };
}

/** The thinking levels a provider model may list as the ones it supports, in the service's order. */
export const MODEL_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"];
/** A model's `reasoningLevels` as the service gives them: the known levels, in order; null when there is no list. */
export function modelLevels(value) {
  if (!Array.isArray(value)) return null;
  const levels = MODEL_LEVELS.filter((level) => value.includes(level));
  return levels.length > 0 ? levels : null;
}

const isProvider = (p) => p && typeof p.id === "string";

/** `GET /api/providers`: the whole list replaces what is held (oldest first). */
export function applyProviders(state, list) {
  const providers = {};
  for (const p of (Array.isArray(list) ? list : []).filter(isProvider)) providers[p.id] = publicProvider(p);
  return { ...state, providers };
}

/** One provider as an answer returned it (create, edit, refresh). */
export function applyProvider(state, provider) {
  if (!isProvider(provider)) return state;
  return { ...state, providers: { ...state.providers, [provider.id]: publicProvider(provider) } };
}

export function removeProvider(state, providerId) {
  return providerId in state.providers ? { ...state, providers: without(state.providers, providerId) } : state;
}

/** `GET /api/usage` (points stay the service's decimal strings). */
export function applyUsage(state, usage) {
  return usage && typeof usage === "object" ? { ...state, usage } : state;
}

/** A decimal number of points as the service writes money. */
const POINTS_TEXT = /^\d{1,12}(\.\d{1,6})?$/;
/** `{level: points}`: what the service says one reply to someone else can cost at most at each level. */
const ceilingOk = (v) => v !== null && typeof v === "object" && !Array.isArray(v) && Object.values(v).every((p) => typeof p === "string" && POINTS_TEXT.test(p));

/** `GET /api/models`: the site's models and what a provider model gets by default. */
export function applyModels(state, answer) {
  if (!answer || !Array.isArray(answer.siteModels)) return state;
  const siteModelsOf = (list) =>
    (Array.isArray(list) ? list : [])
      .filter((m) => m && typeof m.id === "string")
      .map((m) => ({
        id: m.id,
        label: m.label,
        tier: m.tier,
        ...(typeof m.vendor === "string" && m.vendor ? { vendor: m.vendor } : {}),
        ...(typeof m.standInVendor === "string" && m.standInVendor ? { standInVendor: m.standInVendor } : {}),
        ...(typeof m.replacedBy === "string" && m.replacedBy ? { replacedBy: m.replacedBy } : {}),
        ...(m.trains === true ? { trains: true } : {}),
        vision: Boolean(m.vision),
        pdf: Boolean(m.pdf),
        reasoning: Array.isArray(m.reasoning) ? m.reasoning : [],
        contextTokens: m.contextTokens,
        // Whether its replies may be offered tools (the service says it; absent: not said, so they are).
        ...(typeof m.tools === "boolean" ? { tools: m.tools } : {}),
        // What the catalogue knows it to take and answer with (never `reportedTools`: a site model's tools are the operator's word).
        ...siteReported(m),
        // The most one reply to someone else can cost at each level it runs (decimal points), for the hint under the two levels for others.
        ...(ceilingOk(m.othersCeiling) ? { othersCeiling: { ...m.othersCeiling } } : {}),
      }));
  const siteModels = siteModelsOf(answer.siteModels);
  // The site models taken off the shelf (下架): never a new choice, but what the editor of an Agent that uses one says of it (its name,
  // levels, marks) — listed apart (`offShelfModels`; an older service says none).
  const offShelfModels = siteModelsOf(answer.offShelfModels);
  const d = answer.providerDefaults;
  const providerDefaults = d && typeof d === "object" ? { contextTokens: d.contextTokens, maxOutputTokens: d.maxOutputTokens } : state.providerDefaults;
  const c = answer.memoryCatchUp;
  const whole = (n) => Number.isSafeInteger(n) && n > 0;
  const memoryCatchUp = c && typeof c === "object" && whole(c.days) && whole(c.lines) ? { days: c.days, lines: c.lines } : null;
  // About what one web search costs (`webSearchPoints`: a number of points, one decimal at most), with the site's web search.
  const webSearchPoints = typeof answer.webSearchPoints === "string" && /^\d{1,9}(\.\d)?$/.test(answer.webSearchPoints) ? answer.webSearchPoints : null;
  // What one reply to someone else on an owner's own key counts toward the owner's one number (decimal points).
  const othersOwnKeyPoints = typeof answer.othersOwnKeyPoints === "string" && POINTS_TEXT.test(answer.othersOwnKeyPoints) ? answer.othersOwnKeyPoints : null;
  // Pictures in chat (`picturesAvailable`, only when the site draws): about what one picture costs (a number of points, one decimal at
  // most), the image model's label and the vendor its description is sent to.
  const picturesAvailable = answer.picturesAvailable === true;
  const picturePoints = picturesAvailable && typeof answer.picturePoints === "string" && /^\d{1,9}(\.\d)?$/.test(answer.picturePoints) ? answer.picturePoints : null;
  const named = (v) => (picturesAvailable && typeof v === "string" && v.trim() !== "" ? v : null);
  // The size every picture is asked for (the site's), for a picture's waiting box: whole pixels, or null (an older service says none).
  const size = answer.pictureSize;
  const pictureSize = picturesAvailable && size && typeof size === "object" && whole(size.width) && whole(size.height) ? { width: size.width, height: size.height } : null;
  return {
    ...state,
    siteModels,
    offShelfModels,
    providerDefaults,
    proactiveAvailable: answer.proactiveAvailable === true,
    memoryCatchUp,
    webSearchAvailable: answer.webSearchAvailable === true,
    webSearchPoints,
    othersOwnKeyPoints,
    picturesAvailable,
    picturePoints,
    pictureModel: named(answer.pictureModel),
    pictureVendor: named(answer.pictureVendor),
    // With an engine that takes pictures (`pictureEditVendor`): who a drawing made from pictures sends its description and the chosen
    // pictures to, and about what each picture sent adds (points, one decimal at most); null while the site has none.
    pictureEditVendor: named(answer.pictureEditVendor),
    pictureInputPoints: picturesAvailable && typeof answer.pictureInputPoints === "string" && /^\d{1,9}(\.\d)?$/.test(answer.pictureInputPoints) ? answer.pictureInputPoints : null,
    pictureSize,
  };
}
