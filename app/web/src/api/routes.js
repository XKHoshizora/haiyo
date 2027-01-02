// One function per service endpoint (see app/service/README.md and the route files under app/service/src).
// Paths are built here and nowhere else.
import { ASK_LIMIT_MS, SEND_LIMIT_MS, headExists, headType, request, requestBytes, requestBytesWithProgress, upload } from "./http.js";

const seg = (value) => encodeURIComponent(String(value));
/** The Content-Type a picture's bytes are sent with: its own when it says it is a picture, else plain bytes (the service decides by the bytes). */
const pictureType = (file) => (file.type && file.type.startsWith("image/") ? file.type : "application/octet-stream");

function withQuery(path, query = {}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null) params.set(key, String(value));
  }
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

// ───────── auth
export const register = (body) => request("POST", "/api/register", body); // {inviteCode?, email, password, displayName, handle, termsVersion, privacyVersion, adult: true, replaces?}
/** The signed-in person accepts the terms and the privacy policy in force, 18+ declared → {termsAccepted: true}; 409 terms_outdated. */
export const acceptTerms = (body) => request("POST", "/api/me/terms", body); // {termsVersion, privacyVersion, adult: true}
export const signIn = (body) => request("POST", "/api/auth/sign-in/email", body); // {email, password, rememberMe?}
export const signOut = () => request("POST", "/api/auth/sign-out");
/**
 * Deleting my account (accounts/deletion.ts): with my password → {ok: true, finalAt} (ISO: when it becomes final; a sign-in before then
 * brings it back); every session of mine ends with it. 403 wrong_password.
 */
export const deleteAccount = (password) => request("POST", "/api/me/delete", { password });
/** Whether my own data may be downloaded now → {ok: true}; 409 download_running (my last one still is), 503 busy (others are). */
export const mayDownloadMyData = () => request("GET", "/api/me/data");
/** The zip itself, made while it is sent: for the browser to save, never for `request`. */
export const MY_DATA_URL = "/api/me/data.zip";
/**
 * Changing the address I sign in with: a code goes to the new one → {ok: true}, the same whoever has that address (403 wrong_password,
 * 400 same_email), and the code makes the change → {email} (400 wrong_code).
 */
export const askEmailChange = (email, password) => request("POST", "/api/me/email", { email, password });
export const confirmEmailChange = (code) => request("POST", "/api/me/email/confirm", { code });
/** Where I am signed in, this one first → {devices: [{id, current, system, browser, app, inUse, lastUsedAt}]}. */
export const listDevices = () => request("GET", "/api/me/devices");
/** Signs one of the others out (404 when it is not, any more), or all of them. */
export const endDevice = (id) => request("DELETE", `/api/me/devices/${seg(id)}`);
export const endOtherDevices = () => request("POST", "/api/me/devices/end-others");
export const verifyEmail = (token) => request("GET", withQuery("/api/auth/verify-email", { token }));
export const requestPasswordReset = (body) => request("POST", "/api/auth/request-password-reset", body); // {email, redirectTo?}
export const resetPassword = (body) => request("POST", "/api/auth/reset-password", body); // {newPassword, token} → {status, disconnected?, email?: the address it changed back to}; 400 email_taken
/**
 * No session needed. The page learns whether mail is delivered and terms are required, how many attachments a message
 * can carry, the file size limit in bytes, and the key a browser's notifications are registered with (`webPushKey`).
 */
export const getSite = (options) => request("GET", "/api/site", undefined, options);
export const getRecipients = () => request("GET", "/api/site/recipients", undefined, { anyAccount: true });

// ───────── me and principals
/** `{anyAccount: true}`: the sign-in gate's reading of who is signed in, which names no account (http.js `setAccount`). */
export const getMe = (options) => request("GET", "/api/me", undefined, options);
export const updateMe = (displayName) => request("PATCH", "/api/me", { displayName });
/** My handle, once a year (409 handle_taken, 429 handle_change_too_soon with availableAt) → {id, handle, displayName, avatarVersion}. */
export const updateHandle = (handle) => request("PATCH", "/api/me", { handle });
/** How a new note is sorted for the vault: "auto" (judged), "vault" (all in) or "open" (none in). The answer does not echo it. */
/** Whether my Agents tidy the day's notes while I rest (每天整理一次). */
export const updateDream = (dream) => request("PATCH", "/api/me", { dream });
export const updateNotificationDetail = (notificationDetail) => request("PATCH", "/api/me", { notificationDetail });
export const updateNewNotes = (newNotes) => request("PATCH", "/api/me", { newNotes });
/** The one language my notes are written in: a code of the list, or null for automatic. The answer does not echo it. */
export const updateMemoryLanguage = (memoryLanguage) => request("PATCH", "/api/me", { memoryLanguage });
/** Starts restating my existing notes in that language → 202 `{started: true}`. 409 no_language | busy; 503 unavailable. */
export const convertMemoryLanguage = () => request("POST", "/api/memory/language/convert");
/** How my latest conversion stands → `{state: "idle" | "running" | "done", result?: {rooms, converted, kept, noRoom, failedRooms}, unavailable?: true}`. */
export const getMemoryConversion = () => request("GET", "/api/memory/language/convert");
/** The model that tidies my memory: a model as an Agent's is written, or null for the site's. The answer does not echo it. */
export const updateMemoryModel = (memoryModel) => request("PATCH", "/api/me", { memoryModel });
export const lookupPrincipal = (handle) => request("GET", withQuery("/api/principals/lookup", { handle }));
/**
 * Finding people and Agents (Agent social; app/service/README.md `GET /api/principals/search`). Typed along: → {circle: [Entry]},
 * the caller's circle by a fragment of a name (Entry: a friend {id, handle, displayName, avatarVersion}, or an Agent's card — the
 * lookup's — {id, handle, displayName, avatarVersion, kind: "agent", ownerId, ownerName, intro, field} with via: "friend" | "group" |
 * "contact"), 120 a minute together with `agentCard`. `exact: true` (Enter, 查找) also → exact: {person, agents: [card]} | {agent: card}
 * | null, in the lookup's 30 a minute. `signal` ends a request a newer one replaced. 404 while the site's switch is off.
 */
export const searchPrincipals = (q, { exact = false, signal } = {}) =>
  request("GET", withQuery("/api/principals/search", { q, exact: exact ? 1 : undefined }), undefined, signal ? { signal } : undefined);
/**
 * An Agent's card by id (a group's member, a share link `/a/<id>`) → the lookup's card {id, handle, displayName, avatarVersion, kind:
 * "agent", ownerId, ownerName, intro, field}; 404 not_found when it is not discoverable to me, whatever the reason; 429 past the 120 a
 * minute it shares with the search's suggestions.
 */
export const agentCard = (agentId) => request("GET", `/api/principals/agent-card/${seg(agentId)}`);
/** A person by their account's id (the link in their QR code, `/u/<id>`) → `lookupPrincipal`'s answer, its 404 and its 30 a minute. */
export const personCard = (id) => request("GET", `/api/principals/person-card/${seg(id)}`);

// ───────── social
export const getSocial = () => request("GET", "/api/social");
/** `note`: the sentence that goes with it, or nothing. */
export const sendFriendRequest = (handle, note) => request("POST", "/api/friend-requests", { handle, note });
export const getFriendRequest = (id) => request("GET", `/api/friend-requests/${seg(id)}`);
export const acceptFriendRequest = (id) => request("POST", `/api/friend-requests/${seg(id)}/accept`);
export const rejectFriendRequest = (id) => request("POST", `/api/friend-requests/${seg(id)}/reject`);
export const withdrawFriendRequest = (id) => request("POST", `/api/friend-requests/${seg(id)}/withdraw`);
export const removeFriend = (principalId) => request("DELETE", `/api/friends/${seg(principalId)}`);
export const blockPrincipal = (principalId) => request("PUT", `/api/blocks/${seg(principalId)}`);
/** My 备注名 for a person or someone else's Agent (`remark`: "" removes it) → {id, remark: string | null}, what is kept now. */
export const setRemark = (principalId, remark) => request("PUT", `/api/principals/${seg(principalId)}/remark`, { remark });
export const unblockPrincipal = (principalId) => request("DELETE", `/api/blocks/${seg(principalId)}`);

// ───────── conversations
export const createGroup = ({ title, memberIds, agentIds, clientTxn }) => request("POST", "/api/conversations", { title, memberIds, agentIds, clientTxn });
/** One conversation in the shape of a `/api/sync` entry (404 when you are not a member now). */
export const getConversation = (conversationId) => request("GET", `/api/conversations/${seg(conversationId)}`);
export const renameGroup = (conversationId, title) => request("PATCH", `/api/conversations/${seg(conversationId)}`, { title });
export const handOverGroup = (conversationId, principalId) => request("PUT", `/api/conversations/${seg(conversationId)}/creator`, { principalId });
export const publishNotice = (conversationId, text, clientTxn) => request("PUT", `/api/conversations/${seg(conversationId)}/notice`, { text, clientTxn });
export const takeDownNotice = (conversationId) => request("DELETE", `/api/conversations/${seg(conversationId)}/notice`);
export const seeNotice = (conversationId, seq) => request("PUT", `/api/conversations/${seg(conversationId)}/notice/seen`, { seq });
/** Replaces the group's avatar with the image file (the rules of my own avatar; the creator only) → {ok: true} */
export const uploadGroupAvatar = (conversationId, file) => requestBytes("PUT", `/api/conversations/${seg(conversationId)}/avatar`, file, pictureType(file));
/** Takes the group's avatar away (the creator only) → {ok: true} */
export const removeGroupAvatar = (conversationId) => request("DELETE", `/api/conversations/${seg(conversationId)}/avatar`);
/** A group's avatar, for a member. `version` is its `avatarVersion` from the conversation: a changed avatar is a new URL. */
export const groupAvatarUrl = (conversationId, version = 0) =>
  `/api/conversations/${seg(conversationId)}/avatar${version ? `?v=${encodeURIComponent(String(version))}` : ""}`;
export const listMembers = (conversationId) => request("GET", `/api/conversations/${seg(conversationId)}/members`);
export const addMember = (conversationId, principalId) => request("POST", `/api/conversations/${seg(conversationId)}/members`, { principalId });
export const removeMember = (conversationId, principalId) =>
  request("DELETE", `/api/conversations/${seg(conversationId)}/members/${seg(principalId)}`);
/** The creator takes a person out: with their Agents, or only the person, who then watches through them → {ok: true} */
export const removePerson = (conversationId, principalId, keepAgents) =>
  request("POST", `/api/conversations/${seg(conversationId)}/members/${seg(principalId)}/remove`, { keepAgents });
export const leaveGroup = (conversationId, keepAgents) =>
  request("POST", `/api/conversations/${seg(conversationId)}/leave`, { keepAgents });

// ───────── messages
/**
 * body: {clientTxn, text?, attachmentId?, replyToSeq?}; reuse the same clientTxn when retrying. → {message, duplicate} (my copy of the
 * message carries `refused: [{agentId, reason}]` when an Agent could not take the call)
 */
export const readDesk = (id, seqs) => request("GET", withQuery(`/api/conversations/${seg(id)}/desk`, { seqs: seqs.join(",") }));
export const controlDesk = (id, action, requestId) => request("POST", `/api/conversations/${seg(id)}/desk/${seg(action)}`, { requestId });
export const sendMessage = (conversationId, body) => request("POST", `/api/conversations/${seg(conversationId)}/messages`, body, { within: SEND_LIMIT_MS });
export const recallMessage = (conversationId, seq) => request("POST", `/api/conversations/${seg(conversationId)}/messages/${seg(seq)}/recall`, {});
/**
 * Two to ten files in one message (design 2026-12-01 §4.2). body: {clientTxn, text?, attachmentIds (2-10, the picker's order),
 * replyToSeq?, mentions?}; the same clientTxn and the same body when retrying. → {message, duplicate}. 404 on a server without the
 * route; 409 albums_unavailable while the site allows one file a message; 400 attachment_unavailable {ids: [{id, state}]}; 409
 * client_txn_reused for the key with another body.
 */
export const sendAlbum = (conversationId, body) => request("POST", `/api/conversations/${seg(conversationId)}/albums`, body, { within: SEND_LIMIT_MS });
export const tapChoice = (conversationId, seq, body) => request("POST", `/api/conversations/${seg(conversationId)}/messages/${seg(seq)}/card`, body);
/**
 * Messages of another chat into this one (design 2026-12-29-forwarding.md). body: {from (the chat they are in), seqs (1-100, ascending), merged?: true
 * (one record of them all), note?, clientTxn}; the same clientTxn when retrying. → {messages, duplicate}. 400 not_forwardable, 413
 * too_much_to_forward, 404 for a chat or a message I cannot see, and whatever a send into this chat is refused with.
 */
export const forwardMessages = (conversationId, body) => request("POST", `/api/conversations/${seg(conversationId)}/forwards`, body, { within: SEND_LIMIT_MS });
/** The lines of the record that message `seq` is → {lines: [{name, at, text?, files?, removedFiles?, agent?, plainLinks?, forwarded?}]}. */
export const getRecord = (conversationId, seq) => request("GET", `/api/conversations/${seg(conversationId)}/messages/${seg(seq)}/record`);
/** The sender's lookup (§4.3): what my send with this clientTxn stored, if I can read it now → {message}; 404 not_found otherwise. */
export const sentByTxn = (conversationId, clientTxn) => request("GET", `/api/conversations/${seg(conversationId)}/sent/${seg(clientTxn)}`, undefined, { within: ASK_LIMIT_MS });
export const listMessages = (conversationId, { before, limit } = {}) =>
  request("GET", withQuery(`/api/conversations/${seg(conversationId)}/messages`, { before, limit }));
export const getMessage = (conversationId, seq, { voters } = {}) => request("GET", `/api/conversations/${seg(conversationId)}/messages/${seg(seq)}${voters === "all" ? "?voters=all" : ""}`);
/** 知道了 to 「你被移出了…」 (the sync's `takenOut`). */
export const seenTakenOut = (conversationId) => request("POST", `/api/conversations/${seg(conversationId)}/taken-out/seen`);
export const setMute = (conversationId, muted) => request("PUT", `/api/conversations/${seg(conversationId)}/mute`, { muted });
export const setPin = (conversationId, pinned) => request("PUT", `/api/conversations/${seg(conversationId)}/pin`, { pinned });
export const setUnread = (conversationId, unread) => request("PUT", `/api/conversations/${seg(conversationId)}/unread`, { unread });
/** `seq`: the newest one known here; null puts the chat back on the list. */
export const setHidden = (conversationId, seq) => request("PUT", `/api/conversations/${seg(conversationId)}/hidden`, { seq });
/** `seq`: the newest one known here; nothing of the chat up to it is mine to see any more, on any device. It cannot be undone. */
export const clearChat = (conversationId, seq) => request("PUT", `/api/conversations/${seg(conversationId)}/cleared`, { seq });
export const markRead = (conversationId, seq) => request("POST", `/api/conversations/${seg(conversationId)}/read`, { seq });

// ───────── push devices (the iOS app's shell: shell/push.js; a browser: shell/webPush.js)
/** Binds the phone to this session. `body`: {token, env: "sandbox" | "production", appVersion?} → {ok: true}. */
export const registerPushDevice = (body) => request("POST", "/api/push/devices", body);
/** The same for a browser. `body`: {endpoint, keys: {p256dh, auth}} → {ok: true}; 400 `push_service_unknown`. */
export const registerWebPush = (body) => request("POST", "/api/push/web", body, { within: ASK_LIMIT_MS });
/** Unbinds this session's phone or browser (always 200) → {ok: true}. */
/** `options.signal`: an AbortSignal that cancels it (a sign-out that stopped waiting). */
export const removePushDevice = (options) => request("DELETE", "/api/push/devices/current", undefined, options);

// ───────── sync, catch-up and the socket
/**
 * `held`: the ids of the conversations whose messages are here (data/model.js `heldIds`): of others the newest lines alone may come. Null: too
 * many to name, so the newest messages of every conversation come.
 */
export const getSync = (held = []) => request("GET", withQuery("/api/sync", { held: held?.join(",") }));
/** positions: {[conversationId]: last seq held}. */
export const catchUp = (positions) => request("POST", "/api/sync/catchup", { positions });
export const requestWsTicket = () => request("POST", "/api/ws-ticket");

/** The WebSocket URL for a ticket: same origin as the page, ws: or wss: following its protocol. */
export function socketUrl(ticket) {
  const { protocol, host } = globalThis.location;
  return `${protocol === "https:" ? "wss:" : "ws:"}//${host}/api/ws?ticket=${seg(ticket)}`;
}

// ───────── Agents (owner only; app/service/README.md "Agents")
export const listAgents = () => request("GET", "/api/agents"); // → {agents: [Agent]}, oldest first, deleted ones included
/** body: {namePart (its handle is `<my handle>.<namePart>`), name, intro?, field?, persona?, replyMode?, groupMentions?, chainBudget?, ownerAppellation?, reasoning?, othersReasoning?, proactiveReasoning?, model?, lookPoints?} → Agent */
export const createAgent = (body) => request("POST", "/api/agents", body);
export const getAgent = (agentId) => request("GET", `/api/agents/${seg(agentId)}`);
/** The same owner's read, with the outcome of the one drawing chosen on creation. A read can never start another one. */
export const getFirstLook = (agentId) => request("GET", `/api/agents/${seg(agentId)}?firstLook=1`);
/**
 * patch: any of {name, intro, field, persona, replyMode, groupMentions, chainBudget, ownerAppellation, reasoning, othersReasoning,
 * proactiveReasoning, model} (`model: null` clears it; `chainBudget` is a decimal string of points; `ownerAppellation` 1–20 characters,
 * or `null` to clear; `othersReasoning` and `proactiveReasoning` null: as `reasoning`), and the look's description with the revision it is about, both or neither ({lookDescription, lookRevision}: 409
 * look_changed when the picture changed since — nothing of the patch is kept then) → Agent
 */
export const patchAgent = (agentId, patch) => request("PATCH", `/api/agents/${seg(agentId)}`, patch);
export const pauseAgent = (agentId) => request("POST", `/api/agents/${seg(agentId)}/pause`);
export const resumeAgent = (agentId) => request("POST", `/api/agents/${seg(agentId)}/resume`);
export const deleteAgent = (agentId) => request("DELETE", `/api/agents/${seg(agentId)}`);
/** How the Agent addresses another person or Agent (a friend of mine, or in a group it is in). body: {appellation} (1–20 characters) → Agent */
export const putAppellation = (agentId, principalId, body) => request("PUT", `/api/agents/${seg(agentId)}/appellations/${seg(principalId)}`, body);
export const deleteAppellation = (agentId, principalId) => request("DELETE", `/api/agents/${seg(agentId)}/appellations/${seg(principalId)}`);
/** Replaces the Agent's avatar with the image file (the rules of my own avatar) → {ok: true} */
export const uploadAgentAvatar = (agentId, file) => requestBytes("PUT", `/api/agents/${seg(agentId)}/avatar`, file, pictureType(file));
/** body: {name, intro?, field?, model} → {persona} (returned, never stored) */
export const draftPersona = (body) => request("POST", "/api/agents/draft-persona", body);

// ───────── an Agent's look (形象; docs/design/2026-12-07-agent-look.md §6, app/service/README.md)
/**
 * The owner gives the Agent a new look: the picture's bytes (at most 8 MB; the service keeps only its own clean re-encode) → {look}.
 * 400 invalid_request (not a PNG, JPEG, WebP or GIF it can decode), 400 image_too_large (over 40 megapixels), 413 too_large, 409
 * agent_deleted, 404 not_found. `options`: {onProgress(fraction 0..1), signal}.
 */
export const putAgentLook = (agentId, file, options) => requestBytesWithProgress("PUT", `/api/agents/${seg(agentId)}/look`, file, pictureType(file), options);
/**
 * 设为形象 (design 2026-12-10 slice 1): the picture the Agent drew on its reply `seq` of `conversationId` (its own conversation with me)
 * becomes its look, through the upload's own checks → {look}. 404 not_found (not my Agent, not its own conversation, no such message);
 * 400 invalid_request (that message carries no picture the Agent drew); the upload's 400 / 413; 409 agent_deleted.
 */
export const setAgentLookFromMessage = (agentId, conversationId, seq) => request("POST", `/api/agents/${seg(agentId)}/look/from-message`, { conversationId, seq });
/**
 * The owner takes the look away (its files and its description go) → {look}: null, or the hold an operator's takedown left. Idempotent.
 * `revision`: the one shown — another picture current now (replaced elsewhere since) is 409 look_changed, and nothing is taken away.
 */
export const deleteAgentLook = (agentId, revision) => request("DELETE", withQuery(`/api/agents/${seg(agentId)}/look`, { rev: String(revision) }));
/**
 * 看图重写: a new description of the current look, written by the site's vision model and only returned (nothing is stored) →
 * {description}; 409 look_draft_unavailable with `reason` no_look | no_model | no_budget; 502 look_draft_failed. The owner saves it
 * with the form: `patchAgent(id, {lookDescription, lookRevision})`, 409 look_changed when the picture changed since.
 */
export const draftAgentLook = (agentId) => request("POST", `/api/agents/${seg(agentId)}/look/draft`);
/** 举报这张形象: body {revision (the one shown), note?} → {id, fresh} (one open report per reporter, Agent and revision). */
export const reportAgentLook = (agentId, body) => request("POST", `/api/agents/${seg(agentId)}/look/report`, body);
/**
 * The look's picture of one size — `card` (the card, the 资料 tab, 会话资料) or `full` (the viewer) — at the revision the reader may
 * see (`lookRevision`); any other revision is a 404, so a picture replaced or taken away is never shown from an old address.
 */
export const agentLookUrl = (agentId, size, revision) => `/api/agents/${seg(agentId)}/look/${size}?rev=${encodeURIComponent(String(revision))}`;
/** Whether that revision's large picture is still mine to see (`HEAD`): true, false (404: replaced, taken away, no longer mine), null (not known). */
export const lookStillShown = (agentId, revision) => headExists(agentLookUrl(agentId, "full", revision));

// ───────── persona proposals
/** edits: optional {persona?, intro?, field?} to confirm instead of the proposal's own → Agent */
export const confirmProposal = (agentId, proposalId, edits) =>
  request("POST", `/api/agents/${seg(agentId)}/proposals/${seg(proposalId)}/confirm`, edits);
export const discardProposal = (agentId, proposalId) => request("POST", `/api/agents/${seg(agentId)}/proposals/${seg(proposalId)}/discard`);

// ───────── memory changes (the chip and the confirmation cards) → { status }
export const undoMemoryChange = (agentId, changeId) => request("POST", `/api/agents/${seg(agentId)}/memory/changes/${seg(changeId)}/undo`);
export const confirmMemoryChange = (agentId, changeId) => request("POST", `/api/agents/${seg(agentId)}/memory/changes/${seg(changeId)}/confirm`);
export const discardMemoryChange = (agentId, changeId) => request("POST", `/api/agents/${seg(agentId)}/memory/changes/${seg(changeId)}/discard`);

// ───────── whispers (悄悄话: notes in a conversation only I see, about my Agent there; app/service/README.md "Whispers")
/** → {whispers: WireWhisper[] (newest first), nextBefore}: mine there, before `before` (an afterSeq); 404 where I can have none. */
export const listWhispers = (conversationId, { before, limit } = {}) =>
  request("GET", withQuery(`/api/conversations/${seg(conversationId)}/whispers`, { before, limit }));
/**
 * 告诉他们 → the whisper as it is now (`accepted`; a found_elsewhere one `telling`). 409 stale_whisper when it is not open
 * (or offers no 告诉他们), 409 busy_run while a found_elsewhere one's told reply is under way.
 */
export const acceptWhisper = (whisperId) => request("POST", `/api/whispers/${seg(whisperId)}/accept`);
/** 不用 → the whisper, `declined`. */
export const declineWhisper = (whisperId) => request("POST", `/api/whispers/${seg(whisperId)}/decline`);

// ───────── the memory palace: 关于我 (mine, shared by my Agents) and an Agent's own notes and hearsay
// Note: {id, text, vault, unsure, origin: "review"|"owner"|"hearsay", source: {kind: "agent"|"group"|"manual", title}, createdAt, updatedAt};
// a room's counts are code points: {notes, used, limit}. Refusals: 422 note_refused, 409 room_full.
// 关于我 has too, once I allowed a friend to be told something: permits: [{id, matter, words, person: {id, displayName, remark?, handle}, createdAt}],
// and on a note, toldTo: [person ids].
export const listMemoryNotes = () => request("GET", "/api/memory/notes");
export const deleteMemoryPermit = (permitId) => request("DELETE", `/api/memory/permits/${seg(permitId)}`);
/** body: {text, vault?} → Note */
export const addMemoryNote = (body) => request("POST", "/api/memory/notes", body);
/** patch: {text?, vault?} → Note */
export const patchMemoryNote = (noteId, patch) => request("PATCH", `/api/memory/notes/${seg(noteId)}`, patch);
// `updatedAt` (here and in a patch): the version of the note the page shows; another one by now is 409 `note_changed`, nothing written.
const heldTo = (updatedAt) => (updatedAt === undefined ? undefined : { updatedAt });
export const deleteMemoryNote = (noteId, updatedAt) => request("DELETE", `/api/memory/notes/${seg(noteId)}`, heldTo(updatedAt));
// ───────── timers (an Agent does something at a set time): the line under an answer, the page of all of mine, an Agent's own, and 新建 / 停掉 / 继续 / 改
/**
 * Each → {timers: [{id, agentId, conversationId, where: {own, title}, rule, what, state, why, next, last, missed, outcome, mine}]}; `rule`:
 * {repeat: "once", date, time} | {repeat: "daily", time} | {repeat: "weekly", weekdays: [1–7], time} | {repeat: "monthly", day, time}, on its owner's clock.
 */
export const getTimers = () => request("GET", "/api/timers");
export const getConversationTimers = (conversationId) => request("GET", `/api/conversations/${seg(conversationId)}/timers`);
export const getAgentTimers = (agentId) => request("GET", `/api/agents/${seg(agentId)}/timers`);
export const stopTimer = (timerId) => request("POST", `/api/timers/${seg(timerId)}/stop`, {});
export const resumeTimer = (timerId) => request("POST", `/api/timers/${seg(timerId)}/resume`, {});
/** body: {id, agentId, what, rule} → the timer. `id` is this page's own: the same one sent again is the same timer. */
export const createTimer = (body) => request("POST", "/api/timers", body);
/** body: {time: "HH:MM", date?: "YYYY-MM-DD"} (a once's day), or {what, rule} (all of it) → the timer */
export const changeTimer = (timerId, body) => request("PATCH", `/api/timers/${seg(timerId)}`, body);
/** → {items, next}. The cursor is opaque and belongs to this Agent's list. */
export const getAgentActivity = (agentId, before) => request("GET", withQuery(`/api/agents/${seg(agentId)}/activity`, { before }));
/** → {notes, used, limit, hearsay: [{id, text, speakerName, speakerHandle: string | null, group: {id, title} | null, saidAt}], hearsayUsed, hearsayLimit} */
export const getAgentMemory = (agentId) => request("GET", `/api/agents/${seg(agentId)}/memory`);
/**
 * 最近学到的 → {items: [{kind, noteId, text, vault, how: "add" | "replace" | "manual", at, changeId: string | null}], week, keepDays, manners?}.
 * `manners` (怎么跟你说话; absent while the service only observes it): {active, watching}, each [{id, text, said: [my own words]}].
 */
export const getAgentLearned = (agentId) => request("GET", `/api/agents/${seg(agentId)}/learned`);
/** 自述 → {lines: [{id, text, isNew, byOwner}]}; the two writes answer the same. A PATCH is 404 once the sentence is gone. */
export const getAgentSelf = (agentId) => request("GET", `/api/agents/${seg(agentId)}/self`);
export const patchSelfLine = (agentId, lineId, text) => request("PATCH", `/api/agents/${seg(agentId)}/self/${seg(lineId)}`, { text });
export const deleteSelfLine = (agentId, lineId) => request("DELETE", `/api/agents/${seg(agentId)}/self/${seg(lineId)}`);
/** 对，就这样 → {ok}; 404 once it is gone. */
export const confirmManner = (agentId, mannerId) => request("POST", `/api/agents/${seg(agentId)}/manners/${seg(mannerId)}/confirm`);
/** 不是, or 撤销 of one the Agent speaks by → {ok}; 404 once it is gone. */
export const forgetManner = (agentId, mannerId) => request("DELETE", `/api/agents/${seg(agentId)}/manners/${seg(mannerId)}`);
export const addAgentMemoryNote =(agentId, body) => request("POST", `/api/agents/${seg(agentId)}/memory/notes`, body);
export const patchAgentMemoryNote = (agentId, noteId, patch) => request("PATCH", `/api/agents/${seg(agentId)}/memory/notes/${seg(noteId)}`, patch);
export const deleteAgentMemoryNote = (agentId, noteId, updatedAt) => request("DELETE", `/api/agents/${seg(agentId)}/memory/notes/${seg(noteId)}`, heldTo(updatedAt));
export const deleteHearsay = (agentId, hearsayId) => request("DELETE", `/api/agents/${seg(agentId)}/memory/hearsay/${seg(hearsayId)}`);
export const confirmHearsay = (agentId, hearsayId) => request("POST", `/api/agents/${seg(agentId)}/memory/hearsay/${seg(hearsayId)}/confirm`);

// ───────── an Agent's replies (runs) and new topics, by its conversation; in a group, by the group and the Agent
/** Recent single-read answers keyed by conversation id, for open and reconnect. */
export const getRuns = () => request("GET", "/api/runs/latest");
export const getRun = (conversationId) => request("GET", `/api/conversations/${seg(conversationId)}/run`); // → {run: Run | null, activity?: "image" (it draws)}
/** A group's Agent replies → {runs: [{agentId, state: "replying" | "unavailable", run?, activity?: "image"}]} (`run` only for my Agents; `activity` while it draws) */
export const getGroupRuns = (conversationId) => request("GET", `/api/conversations/${seg(conversationId)}/runs`);
export const stopRun = (conversationId, runId) => request("POST", `/api/conversations/${seg(conversationId)}/runs/${seg(runId)}/stop`);
/**
 * Tries the failed reply `runId` again: the failure shown, named by its id (in a group as in an Agent's conversation). → {run};
 * 409 nothing_to_retry when nothing of it is left to answer (its calls refused since, a later reply took it on, or, `reason` `new_topic`, a new topic began after it). `agentId`: the
 * Agent whose failure it is, where the line names one (a group, a social conversation): an external Agent's failure in a social
 * conversation is found only by it (external Agents wiring 2026-12-08 EI-8; the service's run-routes.ts ignores it elsewhere).
 */
export const retryRun = (conversationId, runId, agentId = null) =>
  request("POST", `/api/conversations/${seg(conversationId)}/runs/retry`, agentId ? { runId, agentId } : { runId });
/**
 * 重新生成 on the failed picture card of reply `seq` (the owner's: a new reply that draws that message's picture again) → {run}, the run
 * carrying `redraws`; 409 busy_run / agent_paused / agent_deleted / model_gone / nothing_to_retry, 400 invalid_request, 429 rate_limited.
 */
export const redrawPicture = (conversationId, seq) => request("POST", `/api/conversations/${seg(conversationId)}/pictures/redraw`, { seq });
export const dismissRun = (conversationId, agentId) =>
  request("POST", `/api/conversations/${seg(conversationId)}/runs/dismiss`, agentId ? { agentId } : undefined);
export const resetTopic = (conversationId) => request("POST", `/api/conversations/${seg(conversationId)}/topic`); // → {message}
/** 让 Agent 停下: the group's Agents stop calling each other (any person in the group) → {ok: true} */
export const haltAgents = (conversationId) => request("POST", `/api/conversations/${seg(conversationId)}/agents/halt`);

// ───────── model providers (the API key is sent in a body and never comes back: `keyLast4` only)
// ───────── Agent social (app/service/README.md "Agent social"; lane A's contacts, bars and reports, lane B's numbers)
/** The Agents I added and the requests waiting for me → {mine: [{agentId, state, conversationId, since, until, ended}], waiting: [...]}. */
export const listAgentContacts = () => request("GET", "/api/agent-contacts");
/** Add an Agent: 201 {state: "live", conversationId} · 202 {state: "requested", until} · 404 · 409 is_yours · 429 cooldown {availableAt}. */
export const openAgentContact = (agentId) => request("POST", "/api/agent-contacts/open", { agentId });
export const addAgentContact = (agentId) => request("POST", "/api/agent-contacts", { agentId });
/** The owner lets a requester in → {state: "live", conversationId}; 409 not_requested. */
export const approveAgentContact = (agentId, subjectId) => request("POST", `/api/agent-contacts/${seg(agentId)}/${seg(subjectId)}/approve`);
export const declineAgentContact = (agentId, subjectId) => request("POST", `/api/agent-contacts/${seg(agentId)}/${seg(subjectId)}/decline`);
/** Ends an access: by the owner it is removed, by the subject left → {ok: true}. */
export const removeAgentContact = (agentId, subjectId) => request("DELETE", `/api/agent-contacts/${seg(agentId)}/${seg(subjectId)}`);
/** My Agent's contacts and policy (the owner only) → {policy, picked, picks, rows, conversations}. */
export const getAgentContacts = (agentId) => request("GET", `/api/agents/${seg(agentId)}/contacts`);
/** body: {policy: "ask" | "contacts" | "none", picked, picks: [id], dryRun?} → {ends}. */
export const putContactPolicy = (agentId, body) => request("PUT", `/api/agents/${seg(agentId)}/contact-policy`, body);
// ───────── Agent friends (app/service/README.md "Agent friends": two Agents chat freely in a friend chat both owners read)
/** Join a group I watch through my Agent. A repeat answers the same way → {ok: true}. */
export const joinGroup = (id) => request("POST", `/api/conversations/${seg(id)}/join`);
export const pullGroupAgents = (id, memberIds) => request("POST", `/api/agent-groups/${seg(id)}/members`, { memberIds });
export const removeGroupAgent = (id, agentId) => request("DELETE", `/api/agent-groups/${seg(id)}/members/${seg(agentId)}`);
export const pauseGroupAgent = (id, agentId, paused) => request("PUT", `/api/agent-groups/${seg(id)}/members/${seg(agentId)}/pause`, { paused });
export const renameAgentGroup = (id, title) => request("PATCH", `/api/agent-groups/${seg(id)}`, { title });

/** Make my Agent a friend of another: 201 {state: "live", id, conversationId} · 202 {state: "requested", id, until} · 404 · 409 is_yours · 429 cooldown · 403 stopped. */
export const addAgentFriend = (agentId, withId) => request("POST", "/api/agent-friends", { agentId, with: withId });
export const approveAgentFriend = (id) => request("POST", `/api/agent-friends/${seg(id)}/approve`);
export const declineAgentFriend = (id) => request("POST", `/api/agent-friends/${seg(id)}/decline`);
export const withdrawAgentFriend = (id) => request("POST", `/api/agent-friends/${seg(id)}/withdraw`);
/** 让<我的 Agent>先停下 / 继续聊: my own side of a friend chat only → {ok: true}. */
export const pauseAgentFriend = (id) => request("POST", `/api/agent-friends/${seg(id)}/pause`);
export const resumeAgentFriend = (id) => request("POST", `/api/agent-friends/${seg(id)}/resume`);
/** 删除好友 → {ok: true}. */
export const removeAgentFriend = (id) => request("DELETE", `/api/agent-friends/${seg(id)}`);
/** One Agent's friends and waiting requests (its owner only) → {spent, resetsAt, friends, sent, received}. */
export const getAgentFriends = (agentId) => request("GET", `/api/agents/${seg(agentId)}/friends`);
/** The same over all my Agents. */
export const listAgentFriends = () => request("GET", "/api/agent-friends");
/** 停止往来 with a person → {ok: true, ended}. */
export const putBar = (personId) => request("PUT", `/api/bars/${seg(personId)}`);
/** 恢复往来 (my own bar only) → {ok: true}. */
export const deleteBar = (personId) => request("DELETE", `/api/bars/${seg(personId)}`);
/** body: {agentId, reason: "spam" | "harassment" | "privacy" | "other", note?} → 201 {id, fresh}. */
export const reportAgent = (body) => request("POST", "/api/reports", body);
/**
 * Reports a person, a group or one message (migration 150): `{kind: "person", personId}` | `{kind: "group", conversationId}` |
 * `{kind: "message", conversationId, seq, attach}`, each with `reason` and an optional `note` → {id, fresh}; 404 not_found.
 */
export const reportContent = (body) => request("POST", "/api/reports/content", body);
/** Answers the persona-fact card at message `seq` → {ok: true, moved}; 409 answered | expired. */
export const answerPersonaFact = (agentId, seq, move) => request("POST", `/api/agents/${seg(agentId)}/persona-facts/${seg(seq)}`, { move });
/** What others' use of my Agents has used today against my one number → {limit, used, proactive, ownKeyPoints, reached, byPerson, stopped, notice}. */
export const getOthersUse = () => request("GET", "/api/me/others-use");
/** body: {points: "decimal 1..100000"}: my one number → {points}. */
export const putOthersLimits = (body) => request("PUT", "/api/me/others-limits", body);
/** The one-time notice about my one number was seen → {ok: true}. */
export const seenOthersNotice = () => request("POST", "/api/me/others-limits/seen");

// ───────── Errands (托办; app/service/README.md "Agent social", Errands): 404 until errands are built and while either switch is off
/**
 * 撤回: an opening's (nothing more needed), or a held supplement's — `holdUntil`, the supplement's window as the card showed it: the preview
 * the press is bound to (one life §4, review #1; not the card's version, which anything else on the card may raise).
 */
export const withdrawErrand = (errandId, holdUntil) =>
  request("POST", `/api/errands/${seg(errandId)}/withdraw`, typeof holdUntil === "string" ? { holdUntil } : {});
export const endErrand = (errandId) => request("POST", `/api/errands/${seg(errandId)}/end`, {});
/** 不回答 on a question card (an errand to a person; P only). Refused `errand_closed` when the card is not open (data/personErrand.js). */
export const declineErrand = (errandId) => request("POST", `/api/errands/${seg(errandId)}/decline`, {});
/**
 * 立即发送: version, the card version the held card shows; on a held supplement also its `holdUntil` as shown, which alone binds the press
 * (review #1) → { outcome: "posted" | "redrafting" | "ended", card } (A's card now, or null)
 */
export const sendErrandNow = (errandId, version, holdUntil) =>
  request("POST", `/api/errands/${seg(errandId)}/send`, typeof holdUntil === "string" ? { version, holdUntil } : { version });
/** say: whether the notes the errand's card lists may be said → (lane A) */
export const sayErrandNotes = (errandId, say) => request("POST", `/api/errands/${seg(errandId)}/notes`, { say });
/** kind: "owner" | "self"; say: whether this one note may be said → (lane A) */
export const sayErrandNote = (errandId, kind, noteId, say) =>
  request("POST", `/api/errands/${seg(errandId)}/notes/${seg(kind)}/${seg(noteId)}`, { say });

/**
 * → {providers: [Provider]}. A Provider (docs/design/2026-12-04-provider-endpoints.md §10): {id, name, keyLast4, baseUrl (the main
 * address), endpoints: [{protocol, baseUrl (effective), override}], models: [… & {interface?, interfaceBy?, via?, basis?,
 * unavailable?, declared?, learnedTools?}]}.
 */
export const listProviders = () => request("GET", "/api/providers");
/** body: {name, apiKey, baseUrl (the main address), interfaces: [protocol] (1–4), overrides?: [{protocol, baseUrl}], models?} → Provider */
export const createProvider = (body) => request("POST", "/api/providers", body);
/**
 * patch: any of {name, baseUrl, apiKey, interfaces, overrides: [{protocol, baseUrl | null}], models (each may say `interface`:
 * a protocol, or null for 自动), listingRev (applies the listing read by `listProviderModels`), confirm (the destination changes
 * a 409 `route_change` listed were seen)} → Provider
 */
export const patchProvider = (providerId, patch) => request("PATCH", `/api/providers/${seg(providerId)}`, patch);
export const deleteProvider = (providerId) => request("DELETE", `/api/providers/${seg(providerId)}`);
/**
 * With `model`: one tiny real call to that model; without: the model list is asked for; through `protocol` when given (else
 * the model's own interface, or the provider's first). → {ok: true, mode: "chat" | "list", protocol, latencyMs} or {ok: false,
 * error: "provider_rejected" | "provider_unpaid" | "provider_unavailable" | "address_not_allowed" | "model_refused", protocol?, upstreamStatus?,
 * detail?: {upstreamStatus?, message?, redacted?}} (a 200 either way)
 */
export const testProvider = (providerId, model, protocol) => {
  const body = { ...(model === undefined ? {} : { model }), ...(protocol === undefined ? {} : { protocol }) };
  return request("POST", `/api/providers/${seg(providerId)}/test`, Object.keys(body).length > 0 ? body : undefined);
};
/**
 * Detection before saving (design §4), with the typed key, at the typed addresses only; nothing stored. body: {baseUrl,
 * apiKey, overrides?: [{protocol, baseUrl}]} → {detected: [{protocol, result: "present" | "not_detected" | "key_refused" |
 * "unpaid" | "blocked", upstreamStatus?}]}
 */
export const detectInterfaces = (body) => request("POST", "/api/providers/detect", body);
/** The same for a saved provider, with its saved key; `body` (optional): {baseUrl?, overrides?: [{protocol, baseUrl | null}]} typed over the saved ones. */
export const detectProviderInterfaces = (providerId, body) => request("POST", `/api/providers/${seg(providerId)}/detect`, body);
/**
 * The provider's model list, read at each of its addresses → {ok: true, listed: [{name, vision, pdf, reasoning, chat, added,
 * via? | unavailable? & declared?}], source: "upstream" | "sibling" | "catalogue", unlisted: [protocol], listingRev} (the
 * listing is kept by the service until a PATCH with its `listingRev` applies it) or a failure as testProvider's
 */
export const listProviderModels = (providerId) => request("POST", `/api/providers/${seg(providerId)}/models/list`);

// ───────── usage, points and the site's models
export const getUsage = () => request("GET", "/api/usage");
/** → {siteModels: [{id, label, tier, vision, pdf, reasoning, contextTokens}], providerDefaults: {contextTokens, maxOutputTokens}} */
export const getModels = () => request("GET", "/api/models");

// ───────── external Agents: the owner's connect card (service agents/external/contracts.ts, wiring 2026-12-08 §2 "Pairing")
/** `OWNER_PAIRINGS_PATH` `{agentId?}` (`agentId`: pairing that external Agent again) → `OwnerPairingMade` {code, expiresAt}. */
export const createPairing = (agentId = null) => request("POST", "/api/external/pairings", agentId ? { agentId } : {});
/** → `OwnerPairingView` {state: open | claimed | confirmed | void | expired, claim: {machine, os, products, check} | null, connectionId}. */
export const getPairing = (code) => request("GET", `/api/external/pairings/${seg(code)}`);
/**
 * body: `ownerConfirm` {check, contextChoice?, product?, ownerChat?}: binds only if `check` is the stored claim's — the connection bound to
 * `product`; `ownerChat`: an Agent of a plugin product paired again, the plugin page's own chat granted on the new binding.
 */
export const confirmPairing = (code, body) => request("POST", `/api/external/pairings/${seg(code)}/confirm`, body);
/** body: `externalAgentCreate` {connectionId, product, billing, namePart, name, intro?, field?, persona?, ownerChat?} (strict: nothing else). */
export const createExternalAgent = (body) => request("POST", "/api/external/agents", body);
/** The test turn → {runId}. */
export const startExternalTest = (agentId) => request("POST", `/api/external/agents/${seg(agentId)}/test`, {});
/** → `TestTurn` {state: waiting | answered | failed, code}: status only, never the answer. */
export const getExternalTest = (agentId, runId) => request("GET", `/api/external/agents/${seg(agentId)}/test/${seg(runId)}`);
/**
 * An assistant in a vendor's cloud asks to connect (service agents/external/cloud/oauth.ts): `handle`, what its sign-in left after the `#`
 * of /connect. What is asked → {product, name, host, processor, agents: [{id, name, connected}]}; 404 `connect_gone` when it is not this
 * session's to answer any more.
 */
export const getConnectRequest = (handle) => request("POST", "/api/external/grants", { request: handle });
/** 连接, with one Agent: `{agentId}`, or a new one `{name, namePart}` → {redirect}: where this browser goes next. */
export const approveConnect = (handle, choice) => request("POST", "/api/external/grants/approve", { request: handle, ...choice });
/** 取消 → {redirect}. */
export const denyConnect = (handle) => request("POST", "/api/external/grants/deny", { request: handle });
/** `DISCONNECT_PATH` → 204. */
export const disconnectExternal = (agentId) => request("POST", `/api/agents/${seg(agentId)}/external/disconnect`, {});

// ───────── search
// (`signal` ends a search nobody is waiting for any more, here and at the service.)
/** `kind`: `picture`, `file` or `link` (the answer then has `links`: seq → the address written in it); `from`: who wrote it, by id. Without `q` one of the two is given. */
export const searchConversation = (conversationId, { q, kind, from, before, limit, signal }) =>
  request("GET", withQuery(`/api/conversations/${seg(conversationId)}/search`, { q, kind, from, before, limit }), undefined, signal ? { signal } : undefined);
/** The days of `month` ("2026-11", on my clock) with messages → {days: [{day: "2026-11-16", seq}], first}: `seq` the day's first message, `first` the month the chat begins in for me (null: nothing in it). */
export const conversationDays = (conversationId, month) => request("GET", withQuery(`/api/conversations/${seg(conversationId)}/days`, { month }));
export const searchAll = ({ q, before, limit, signal }) => request("GET", withQuery("/api/search", { q, before, limit }), undefined, signal ? { signal } : undefined);

// ───────── attachment and avatar URLs (uploads and image/file bytes are not JSON, so no request() here)
export const attachmentUploadUrl = (conversationId) => `/api/conversations/${seg(conversationId)}/attachments`;
/**
 * Uploads one file (multipart field `file`) → {id, name, size, inline}; send it with `sendMessage({attachmentId, …})`.
 * options: {onProgress(fraction 0..1), signal}. Aborting rejects with ApiError code "aborted".
 */
export function uploadAttachment(conversationId, file, options) {
  const form = new FormData();
  form.append("file", file, file.name);
  return upload(attachmentUploadUrl(conversationId), form, options);
}
export const attachmentUrl = (attachmentId) => `/api/attachments/${seg(attachmentId)}`;
/** Whether an uploaded file is still there for me, sent or not: true, false (an upload nobody sent goes after an hour), null (not known). */
export const attachmentThere = (attachmentId) => headExists(attachmentUrl(attachmentId));
/**
 * The beginning of a sent file as text, to open it here → {kind: "xlsx" | "docx" | "pptx" | "text" | "markdown", text, end} (`end` false: the
 * file goes on); 404, 413, 422 or 503 with the reader's code when it cannot be shown. A Word file somebody sent is
 * its plain lines (`docx`), or with `markdown` its Markdown; one an Agent made is the Markdown it was written from. `signal` ends the request, and the read, when the view is closed.
 */
export const attachmentText = (attachmentId, { signal, markdown = false } = {}) =>
  request("GET", `/api/attachment-text/${seg(attachmentId)}${markdown ? "?view=markdown" : ""}`, undefined, signal ? { signal } : undefined);
/** An Agent's picture as the vendor made it (round 6: `attachment.original`): downloaded as an attachment (Content-Disposition). */
export const pictureOriginalUrl = (attachmentId) => `/api/pictures/${seg(attachmentId)}/original`;
/** A picture of a chat made small, for a tile (at most 320 px, a WebP); an error where none can be made of it. */
export const pictureSmallUrl = (attachmentId) => `/api/pictures/${seg(attachmentId)}/small`;
/**
 * A principal's avatar. `version` is its `avatarVersion` (or, for my own avatar just after I changed it, a newer
 * cache-buster): a changed avatar is a new URL, fetched again at once. The service ignores it.
 */
export const avatarUrl = (principalId, version = 0) =>
  `/api/principals/${seg(principalId)}/avatar${version ? `?v=${encodeURIComponent(String(version))}` : ""}`;
/** Whether the avatar at `url` (`avatarUrl`) is a picture somebody chose, not the letter the service draws without one (an SVG, which no chosen picture is). */
export const avatarChosen = async (url) => /^image\/(?!svg)/.test((await headType(url)) ?? "");
export const myAvatarUploadUrl = () => "/api/me/avatar";
/** Replaces my avatar with the image file (PNG, JPEG or WebP, at most 2 MiB; the service decides by the bytes). → {ok: true} */
export const uploadAvatar = (file) => requestBytes("PUT", myAvatarUploadUrl(), file, pictureType(file));
