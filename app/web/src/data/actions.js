// The async actions pages call. Sends are optimistic and keyed by clientTxn (reused on retry); the social
// and group wrappers call their route and then ask the sync engine for fresh state (pushes do the same).
// Principal ids may be given as the view model's "me" alias; they are mapped to the real id here.
//
// The Agent, proposal, reply, provider, usage and model actions (batch 2A) never throw: each resolves
// `{ok: true, value}` or `{ok: false, error: {code, reason, status, resetsAt?, agents?}, text}`, `text` being the Chinese
// sentence for the refusal (errorTexts.js). A provider's API key goes into its request body and nowhere else.
import { ASK_LIMIT_MS } from "../api/http.js";
import * as routes from "../api/routes.js";
import { defaultTimers } from "../timers.js";
import { hasVisibleText, messageText } from "../auth/validation.js";
import { ME } from "./identities.js";
import { cleanWithMentions } from "./mentions.js";
import { isErrandClosed, withReplyOf } from "./personErrand.js";
import { reportedOf } from "./reported.js";
import { agentErrorText, commonErrorText, draftErrorText, isInterface, otherInterfaces, profileErrorText, providerErrorText, redrawErrorText, replyErrorText, timerErrorText, whisperErrorText } from "./errorTexts.js";
import { attachmentsPerMessage } from "./sync.js";
import { createUnsure } from "./unsure.js";
import { recordLineViews } from "./viewmodel.js";
import { agentKey, createOrder, holdAgent, holdAgentList, failedAgentList, holdAgentLook, holdLooks, holdNames, nameKey, everyoneIn } from "./order.js";
import { ALBUMS_OFF_REFILL_TEXT, FORWARD_UNSURE_TEXT, forwardFailureText, goesAgain, ignoredText, isTurnedAway, retryHopeless } from "./uploadErrors.js";
import {
  albumOffers,
  clearStaged,
  composerEmpty,
  heldFilesTwin,
  markSendingAlbum,
  refillAlbum,
  refillFile,
  replaceAlbumIds,
  setSiteLimits,
  setStagedItem,
  setStagedNotice,
  setStagedQuote,
  stageItems,
  stagedOf,
  unstageItem,
  unstageLost,
  applyExternal,
  applyGone,
  applyTakenOut,
  applyNoticeSeen,
  searchedEntries,
  applyGroupRun,
  applyModels,
  applyMyEmail,
  applyMyHandle,
  applyMyName,
  applyNewerInWindow,
  applyOlder,
  applyCatchup,
  applyCleared,
  applyPosted,
  applyMessageUpdate,
  applyPrincipals,
  applyProvider,
  applyRemark,
  applyRemoved,
  applyProviders,
  applyRun,
  applyUsage,
  applyWhisper,
  applyWhispers,
  attentionAfter,
  bumpAvatar,
  closeWindow,
  clearDeclining,
  closeQuestion,
  markDeclining,
  setReplyTo,
  discardPending,
  refillComposer,
  takeRefill,
  handWords,
  keepTakenBack,
  wordsOfHeld,
  writeAgain,
  dismissGroupRunOf,
  dismissRunOf,
  dropWhisper,
  firstUnread,
  unreadBelow,
  forgetCuts,
  forgetShownNote,
  holdsGroupRuns,
  isUnsure,
  waitsForNetwork,
  markFailed,
  markFound,
  markReadDone,
  markReading,
  markSending,

  markUploading,
  messageOffers,
  noteGreeting,
  mayWhisper,
  modelLevels,
  openWindow,
  publicProvider,
  removeProvider,
  setCanSend,
  setDraft,
  setMemoryChangeStatus,
  memoryRoomOf,
  selfTextOf,
  memorySettingsOf,
  notificationDetailOf,
  positionsOf,
  setProposalStatus,
  setUploaded,
  setUploadProgress,
  shownFrom,
  stayOf,
  withoutRemoved,
} from "./model.js";

/** Hits per page of either search (the service's default). */
export const SEARCH_PAGE = 20;
/** A hit is shown in a window of this many messages (at most), the hit being near its middle. */
export const JUMP_WINDOW = 50;
/** The window ends this far after the hit: `before = seq + JUMP_AFTER`. */
export const JUMP_AFTER = 25;

/** Uploads in flight at once across the app (the service allows 3 per person); the rest wait in order. */
export const MAX_UPLOADS = 3;
/** The most files one message may carry, and so the most chips a conversation stages (design 2026-12-01 §9). */
export const STAGE_MAX = 10;
/** A chip refused `busy` (another tab of mine holds the upload places) is tried again by itself this long after, at most this often. */
export const BUSY_RETRY_MS = 2000;
export const BUSY_RETRIES = 5;
/** Whether an upload refused `busy`, after `tries` such retries, is tried again by itself: a chip's and an album's re-upload alike (T7). */
/** `externalCloud` as the site sends it (`GET /api/models`), or null for anything else. */
const cloudOf = (raw) =>
  raw && typeof raw.address === "string" && Array.isArray(raw.products) && raw.products.length > 0 ? { address: raw.address, products: raw.products.filter((p) => typeof p === "string") } : null;
const busyAgain = (error, tries) => error.code === "rate_limited" && error.reason === "busy" && tries < BUSY_RETRIES;
/** My whispers are asked for this many at a time (the service's most), at most `WHISPER_PAGES` pages for one page of messages. */
export const WHISPER_PAGE = 100;
export const WHISPER_PAGES = 3;
/** A page of them refused for going too fast (429) is asked for once more, this long after. */
export const WHISPER_RETRY_MS = 1000;
/** How long 不回答 on a person's question card can be taken back (撤销) before its request is sent. */
export const DECLINE_UNDO_MS = 5000;

/** Lone surrogates → U+FFFD (`String.prototype.toWellFormed`, by hand where a browser lacks it). */
function wellFormed(text) {
  if (typeof text.toWellFormed === "function") return text.toWellFormed();
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    const next = text.charCodeAt(i + 1);
    if (unit >= 0xd800 && unit <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      out += text[i] + text[i + 1];
      i += 1;
    } else if (unit >= 0xd800 && unit <= 0xdfff) out += "\uFFFD";
    else out += text[i];
  }
  return out;
}

/** A refusal's code and what came with it; an album's refusal also its `ids` (design 2026-12-01 §4.2), no other error has the key. */
const errorOf = (err) => ({
  code: err?.code ?? "unknown",
  reason: err?.reason ?? null,
  status: err?.status ?? 0,
  ...(Array.isArray(err?.ids) ? { ids: err.ids } : {}),
});
/** A file whose bytes cannot be read (a folder some browsers hand over as one). */
const unreadableFile = () => Object.assign(new Error("unreadable"), { code: "unreadable" });
const refused = (code, clientTxn = null) => Promise.resolve({ ok: false, clientTxn, error: { code, reason: null, status: 0 } });
const dropped = (code) => ({ code, reason: null, status: 0 });

/**
 * @param {object} deps
 * @param {() => object} deps.getModel
 * @param {(model: object) => void} deps.setModel
 * @param {object} [deps.api] the routes module (or a fake with the same functions)
 * @param {() => string} deps.uuid clientTxn generator
 * @param {() => number} deps.now
 * @param {() => number} deps.epoch changes on every stop(); answers to older requests are dropped
 * @param {(needs: {sync?: boolean, social?: boolean, conversation?: string}) => void} deps.request
 * @param {() => void} deps.signedOut called on a 401
 * @param {object} [deps.order] the order of answers about records, shared with the sync engine (data/order.js)
 * @param {object} [deps.timers]
 * @param {() => boolean} [deps.offline] whether the browser itself says that there is no network
 * @returns {{actions: object, unsure: object, backAgain: () => void, reset: () => void}} `unsure`: the owner of the sends nobody knows the fate of
 *   (data/unsure.js); `reset()` forgets requests in flight (call it on stop).
 */
export function createActions({ getModel, setModel, api = routes, uuid, now, epoch, request, signedOut, order = createOrder(), timers = defaultTimers, offline = () => false }) {
  const realId = (id) => (id === ME ? getModel().me?.id ?? id : id);
  const peerConversation = (principalId) =>
    Object.values(getModel().conversations).find((c) => c.type === "direct" && c.peerId === principalId)?.id ?? null;

  /** When a request about a conversation was made: its answer counts only in the same run and the same stay. */
  const tokenFor = (conversationId) => ({ epoch: epoch(), stay: stayOf(getModel(), conversationId), conversationId });
  /** "stopped" (stop() since), "stale" (I left the conversation since, maybe to come back), or null. */
  const staleness = (token) =>
    token.epoch !== epoch() ? "stopped" : token.stay !== stayOf(getModel(), token.conversationId) ? "stale" : null;

  async function deliver(clientTxn, first = false) {
    const p = getModel().pending[clientTxn];
    const token = tokenFor(p.conversationId);
    const body = { clientTxn };
    // Only this screen knows a delivery is the first of its key. In my own chat with an Agent it says so (`fresh`): only such a
    // send can be run on the computer. A retry never says it, so a line that never reached the site cannot become a command by
    // being tried again after the computer's switch changed; one that did arrive gets its original decision back by its key.
    if (first && getModel().conversations[p.conversationId]?.type === "agent") body.fresh = true;
    if (p.attachment) body.attachmentId = p.attachment.id;
    if (p.text) body.text = p.text;
    if (p.replyToSeq !== null && p.replyToSeq !== undefined) body.replyToSeq = p.replyToSeq;
    // The mentions picked from the @ list: who each means, and its range of the text sent (Task M).
    if (Array.isArray(p.mentions) && p.mentions.length > 0) body.mentions = p.mentions;
    try {
      const res = await api.sendMessage(p.conversationId, withReplyOf(body, p.errandReplyOf));
      const why = staleness(token);
      if (why) return { ok: false, clientTxn, error: dropped(why) };
      return arrived(clientTxn, res.message, Boolean(res.duplicate));
    } catch (err) {
      return notSent(clientTxn, p.conversationId, token, errorOf(err));
    }
  }

  // ───────── whether a send is stored (design 2026-12-01 §4.3): one way for a text, one file and an album

  /** The answer did not come (no answer, a 5xx): the message may be stored. */
  const lostAnswer = (error) => error.status === 0 || error.status >= 500;

  /**
   * The sender's lookup: what a send with this clientTxn stored → {message}; {message: null, askedAt} when nothing is (the conversation
   * stood at that seq when it was asked); {error} when that is not known. Only the service's own two answers say either: anything else
   * (a page of something between us and it, a 404 that is not its own) is no answer.
   */
  async function lookup(conversationId, clientTxn, token) {
    if (unsure.isRefused()) return { error: { ...dropped("rate_limited"), status: 429 } };
    const askedAt = getModel().conversations[conversationId]?.position ?? 0;
    try {
      const res = await api.sentByTxn(conversationId, clientTxn);
      const ours = res?.message?.conversationId === conversationId && Number.isSafeInteger(res.message.seq);
      return ours ? { message: res.message, askedAt } : { error: errorOf(null) };
    } catch (err) {
      const error = errorOf(err);
      if (error.status === 404 && error.code === "not_found") return { message: null, askedAt };
      if (token.epoch === epoch()) {
        if (error.status === 401) signedOut();
        if (error.status === 429) unsure.tooFast();
      }
      return { error };
    }
  }

  /** It is stored: the entry becomes the service's message (one found older than those held only goes, F3), and its files are let go. */
  function arrived(clientTxn, message, duplicate = false) {
    setModel(markFound(getModel(), clientTxn, message));
    sweepFiles();
    return { ok: true, clientTxn, duplicate };
  }

  /**
   * An attempt to send did not get its message (`error`). A refusal is a refusal; but an answer that never came — of this attempt, or of
   * an earlier one still not known about — says nothing, so the lookup is asked first, the entry reading as still being sent meanwhile.
   * Stored: it becomes that message. Not stored, or not known either: the entry fails and keeps which of the two it is (`lost`); one not
   * known is `unsure`'s from then on. `ask`: asked in any case (an album about to go back to its composer). A failure whose lookup found
   * nothing says so: `absent`.
   */
  async function notSent(clientTxn, conversationId, token, error, ask = false) {
    if (staleness(token) || error.status === 401) return failed(clientTxn, conversationId, token, error);
    let lost = lostAnswer(error) ? "unknown" : getModel().pending[clientTxn]?.lost;
    let found = null;
    if (ask || lost === "unknown") {
      found = await lookup(conversationId, clientTxn, token);
      if (staleness(token)) return failed(clientTxn, conversationId, token, error);
      if (!getModel().pending[clientTxn]) return { ok: false, clientTxn, error: dropped("not_found") };
      if (found.message) return arrived(clientTxn, found.message);
      if (!found.error && lost) lost = "absent";
    }
    // Its push came meanwhile: it is that message, not also a failed card (fix round 1, F4).
    const twin = heldFilesTwin(getModel(), clientTxn);
    if (twin) return arrived(clientTxn, twin);
    const result = failed(clientTxn, conversationId, token, error, { lost, askedAt: found?.askedAt });
    return found && !found.error ? { ...result, absent: true } : result;
  }

  /**
   * Asks about one entry nobody knows the fate of: stored, it becomes that message; not stored, it is failed for certain. No answer: it is
   * as it was, and so are all that waited for theirs to be shown (`checking`) — they say now that it is not known. → whether there was one.
   */
  async function askAbout({ clientTxn, conversationId }) {
    const token = tokenFor(conversationId);
    const res = await lookup(conversationId, clientTxn, token);
    if (token.epoch !== epoch()) return false;
    if (res.error) {
      const waiting = Object.values(getModel().pending).filter((p) => p.status === "checking");
      setModel(waiting.reduce((model, p) => markFailed(model, p.clientTxn, p.error), getModel()));
      return false;
    }
    // (重试 pressed meanwhile is a send of its own: what becomes of it is said there. An answer about an earlier stay says nothing.)
    const now = getModel().pending[clientTxn];
    if (!now || staleness(token)) return true;
    if (res.message) arrived(clientTxn, res.message);
    else if (now.status !== "sending") setModel(markFailed(getModel(), clientTxn, now.error, { lost: "absent", askedAt: res.askedAt }));
    return true;
  }

  // ───────── what waits for the network goes out by itself (design 2026-12-24 C)

  /** clientTxn → the end of that, for each waiting line `settleLine` has in hand (one in a chat). It reads as being sent while its request is out. */
  const going = new Map();
  /** The lines 改一下 was pressed on and is asking about (`reviseAsking`): they are the edit's, and do not go out by themselves. */
  const editing = new Set();
  /** Whether `p` holds up what was written after it in its chat: it waits for the network, or is on its way after having waited. */
  const holdsUp = (p) => waitsForNetwork(p, now()) || going.has(p.clientTxn);

  /** The staged files only the network kept back, as `unsure` takes its lines (`chip`). */
  const chipsToSettle = () =>
    Object.entries(getModel().staged ?? {}).flatMap(([conversationId, { items }]) =>
      items
        .filter((i) => i.status === "failed" && goesAgain(i) && stagedFiles.has(i.key))
        .map((i) => ({ clientTxn: i.key, conversationId, status: i.status, chip: true })),
    );

  /**
   * The lines `unsure` settles, as they were written: those nobody knows the fate of, and of those that wait for the network each chat's
   * first. The next one has its turn when that one is gone: a chat's lines go out in the order they were written. Then the staged files
   * that wait for the same.
   */
  function linesToSettle() {
    const heldUp = new Set();
    const lines = Object.values(getModel().pending).filter((p) => {
      if (!holdsUp(p)) return isUnsure(p);
      const first = !heldUp.has(p.conversationId);
      heldUp.add(p.conversationId);
      return first && waitsForNetwork(p, now()) && !editing.has(p.clientTxn);
    });
    return [...lines, ...chipsToSettle()];
  }

  /**
   * Staged files that wait for the network: all go up again once the service answers a small question. Where it does not, nothing of them
   * moves on the page and no file is sent for nothing. → whether it answered.
   */
  async function settleChips() {
    if (offline()) return false;
    const at = epoch();
    try {
      await api.getSite?.({ within: ASK_LIMIT_MS });
    } catch (err) {
      if (lostAnswer(errorOf(err))) return false;
    }
    if (at !== epoch()) return false;
    for (const { clientTxn: key, conversationId } of chipsToSettle()) uploadChip(conversationId, key);
    return true;
  }

  /**
   * Settles one of them → whether it is. It is asked about first where it may be stored, where the browser says that it is offline (a line
   * does not read as being sent every time the network is tried), and where the line has broken its upload (no try of those that are left
   * goes while nobody answers); one that waits and is not stored is then sent as 重试 sends it, by the same key: the service stores it once,
   * whatever became of the attempts before. A refusal is the line's own from then on.
   */
  async function settleLine(line) {
    if (line.chip) return settleChips();
    const { clientTxn } = line;
    const held = () => getModel().pending[clientTxn];
    const waits = () => Boolean(held()) && waitsForNetwork(held(), now());
    const settle = async () => {
      if ((isUnsure(line) || offline() || line.cut > 0) && !(await askAbout(line))) return false;
      if (editing.has(clientTxn)) return true;
      if (waits() && !isUnsure(held())) await sendAgain(clientTxn);
      return !waits();
    };
    if (!waits()) return settle();
    const done = settle();
    going.set(clientTxn, done);
    try {
      return await done;
    } finally {
      if (going.get(clientTxn) === done) going.delete(clientTxn);
    }
  }

  /**
   * The first attempt of a message just written (`attempt`) — or its place among those that wait: where the browser says there is no network,
   * and where it would pass an earlier one of its chat. Nothing of it has left this page then, which its entry says by having no `lost`.
   */
  function sendOrWait(clientTxn, attempt) {
    const { conversationId } = getModel().pending[clientTxn];
    const behind = Object.values(getModel().pending).some((p) => p.conversationId === conversationId && holdsUp(p));
    if (!offline() && !behind) return attempt();
    const error = dropped("network_error");
    setModel(markFailed(getModel(), clientTxn, error));
    if (!offline()) unsure.wake();
    return Promise.resolve({ ok: false, clientTxn, error });
  }

  const unsure = createUnsure({ lines: linesToSettle, ask: settleLine, timers });

  /** Something of mine was refused in this chat: what the refusal says of the chat itself is taken, or asked for. */
  function refusedThere(conversationId, error) {
    if (error.code === "cannot_send" && !isTurnedAway(error)) {
      setModel(setCanSend(getModel(), conversationId, { ok: false, reason: error.reason ?? "not_friends" }));
      request({ social: true, conversation: conversationId });
    } else if (error.status === 404) request({ conversation: conversationId });
  }

  /** A send or an upload was refused or failed: the unsent entry fails (unless it is of an earlier stay). `known`: as `markFailed`. */
  function failed(clientTxn, conversationId, token, error, known) {
    if (token.epoch === epoch() && error.status === 401) signedOut();
    if (staleness(token)) return { ok: false, clientTxn, error };
    const errandReplyOf = getModel().pending[clientTxn]?.errandReplyOf ?? null;
    setModel(markFailed(getModel(), clientTxn, error, known));
    // A reply to a person's question that closed meanwhile (`errand_closed`): no failed message — its words go back to the composer, the
    // question reads ended here, and S is fetched for what it is now (the composer says 「这个问题已经结束」).
    if (errandReplyOf !== null && isErrandClosed(error)) {
      setModel(refillComposer(closeQuestion(getModel(), conversationId, errandReplyOf), clientTxn, { ended: true }));
      request({ conversation: conversationId });
      return { ok: false, clientTxn, error, refilled: true };
    }
    refusedThere(conversationId, error);
    return { ok: false, clientTxn, error };
  }

  /** What I send goes to the end of the conversation: a detached window is left first. */
  const toNewest = (conversationId) => setModel(closeWindow(getModel(), conversationId));

  function send(conversationId, { text = "", replyToSeq = null, attachment = null, mentions = [], errandReplyOf = null, clientTxn: given = null }) {
    if (!getModel().conversations[conversationId]) return refused("not_found");
    toNewest(conversationId);
    // (A key given by the caller names the send itself: the one resend of a line the computer did not run, on any screen.)
    const clientTxn = given ?? uuid();
    setModel(markSending(getModel(), { clientTxn, conversationId, text, replyToSeq, attachment, mentions, at: now(), errandReplyOf }));
    return sendOrWait(clientTxn, () => deliver(clientTxn, true));
  }

  /**
   * Sends text as the service stores it (bidi overrides and isolates removed, trimmed; NUL dropped and lone
   * surrogates replaced, which the service refuses); text with nothing visible is refused without a request.
   * `mentions`: those picked from the @ list (`{id, start, length}` in `text` as given), sent as ranges of the text as
   * it is sent (data/mentions.js `cleanWithMentions`, the same rules). Resolves {ok, clientTxn, duplicate?, error?}.
   */
  function sendText(conversationId, text, { replyToSeq = null, mentions = [], clientTxn = null } = {}) {
    const cleaned = typeof text === "string" ? cleanWithMentions(text, mentions) : { text: "", mentions: [] };
    const body = messageText(wellFormed(cleaned.text));
    if (!hasVisibleText(body)) return refused("invalid_request");
    return send(conversationId, { text: body, replyToSeq, mentions: body === cleaned.text ? cleaned.mentions : [], clientTxn });
  }

  // ───────── upload slots shared by staged files, single-file retries and album re-uploads

  /** clientTxn → the File being sent; kept until the message is sent or discarded, so a failed upload can retry. */
  const files = new Map();
  /** A retry after rejoining needs a new upload under the original clientTxn. */
  const jobs = new Map();
  const waiting = [];
  let uploading = 0;

  /** The job no longer uploads: its slot (if it held one) is free for the next waiting file. */
  const releaseSlot = (job) => {
    if (!job.counted) return;
    job.counted = false;
    uploading -= 1;
    pump();
  };
  const endJob = (clientTxn, job, result) => {
    if (jobs.get(clientTxn) === job) jobs.delete(clientTxn);
    if (job.counted) {
      job.counted = false;
      uploading -= 1;
    }
    job.resolve(result);
    pump();
  };
  /** Stops the job of an entry (running or waiting), if there is one, and frees its slot. */
  const dropJob = (clientTxn, error) => {
    const job = jobs.get(clientTxn);
    if (!job) return;
    job.cancelled = true;
    job.controller?.abort();
    const at = waiting.indexOf(clientTxn);
    if (at >= 0) waiting.splice(at, 1);
    endJob(clientTxn, job, { ok: false, clientTxn, error: dropped(error) });
  };

  function pump() {
    while (uploading < MAX_UPLOADS && waiting.length > 0) {
      const clientTxn = waiting.shift();
      // A staged file's (or an album's re-upload's) turn: it starts now with a slot, unless it is no longer wanted (`requestSlot`).
      if (typeof clientTxn !== "string") {
        if (!clientTxn.wanted()) {
          clientTxn.dropped?.();
          continue;
        }
        uploading += 1;
        clientTxn.start(slotRelease());
        continue;
      }
      const job = jobs.get(clientTxn);
      if (!job) continue;
      const p = getModel().pending[clientTxn];
      const why = staleness(job.token);
      // Gone, or failed meanwhile (stop, or I left the conversation and came back): not uploaded.
      if (!p || p.status !== "sending" || why) {
        endJob(clientTxn, job, { ok: false, clientTxn, error: dropped(why ?? "stale") });
        continue;
      }
      job.counted = true;
      uploading += 1;
      runUpload(clientTxn, job, p);
    }
  }

  async function runUpload(clientTxn, job, p) {
    job.controller = new AbortController();
    setModel(setUploadProgress(getModel(), clientTxn));
    let percent = 0;
    const onProgress = (fraction) => {
      const next = Math.floor(fraction * 100);
      if (job.cancelled || next === percent || staleness(job.token)) return;
      percent = next;
      setModel(setUploadProgress(getModel(), clientTxn, next / 100));
    };
    let attachment;
    try {
      attachment = await api.uploadAttachment(p.conversationId, files.get(clientTxn), { onProgress, signal: job.controller.signal });
    } catch (err) {
      if (job.cancelled || jobs.get(clientTxn) !== job) return releaseSlot(job); // cancelled, replaced or stopped
      const error = errorOf(err);
      endJob(clientTxn, job, failed(clientTxn, p.conversationId, job.token, error, { cut: true }));
      return;
    }
    if (job.cancelled || jobs.get(clientTxn) !== job) return releaseSlot(job);
    const why = staleness(job.token);
    if (why) {
      // The upload belongs to an earlier stay: it is not posted into this one (the entry, if kept, failed already).
      endJob(clientTxn, job, { ok: false, clientTxn, error: dropped(why) });
      return;
    }
    setModel(setUploaded(getModel(), clientTxn, attachment));
    // Uploading is over (the next waiting file may start); the message send below is not limited.
    releaseSlot(job);
    endJob(clientTxn, job, await deliver(clientTxn));
  }

  function queueUpload(clientTxn, conversationId) {
    // An earlier job of this entry (a stay that ended while it ran) must not outlive it: it would hold a slot or upload twice.
    dropJob(clientTxn, "stale");
    return new Promise((resolve) => {
      jobs.set(clientTxn, { resolve, token: tokenFor(conversationId), controller: null, counted: false, cancelled: false });
      waiting.push(clientTxn);
      pump();
    });
  }

  /**
   * Stops an upload that is queued or running, or removes a failed one, and removes its message. Not possible
   * once the file is uploaded (the message is being sent, or waits for a retry). Returns {ok} or {ok: false, error}.
   */
  function cancelUpload(clientTxn) {
    const p = getModel().pending[clientTxn];
    if (!p || p.attachment || !p.file) return { ok: false, error: dropped("not_found") };
    dropJob(clientTxn, "cancelled");
    files.delete(clientTxn);
    setModel(discardPending(getModel(), clientTxn));
    return { ok: true };
  }

  /**
   * Sends a failed message again with the same clientTxn. A file whose upload failed is uploaded again (queued like
   * any other); one that was uploaded is only sent again, never uploaded twice. One that would be refused the same way again (a stale
   * mention, its upload swept: `messageOffers`) is not sent as it is: it goes back to its composer instead (`reviseFailed`; F6).
   */
  function sendAgain(clientTxn) {
    const p = getModel().pending[clientTxn];
    if (!p || p.status !== "failed") return refused("not_found", clientTxn);
    // An album: the same key and the same payload — unless what refused it would refuse it again (it offers 编辑 instead).
    if (p.attachments) {
      if (albumOffers(p.error)[0] !== "retry") return refused(p.error?.code ?? "unknown", clientTxn);
      setModel(markSending(getModel(), { clientTxn, conversationId: p.conversationId }));
      return deliverAlbum(clientTxn);
    }
    if (messageOffers(p.error)[0] !== "retry") return refused(p.error?.code ?? "unknown", clientTxn);
    // (An upload of an earlier stay is not reused either: it is uploaded again into this one.)
    if (p.file && (!p.attachment || p.error?.code === "stale")) {
      if (!files.has(clientTxn)) return refused("not_found", clientTxn);
      setModel(markUploading(getModel(), { clientTxn, conversationId: p.conversationId }));
      return queueUpload(clientTxn, p.conversationId);
    }
    setModel(markSending(getModel(), { clientTxn, conversationId: p.conversationId }));
    return deliver(clientTxn);
  }
  /** 重试 on it. */
  function retrySend(clientTxn) {
    setModel(forgetCuts(getModel(), clientTxn));
    return sendAgain(clientTxn);
  }

  // ───────── files staged for one message, and albums (design 2026-12-01 §5, §4.2-4.3)
  //
  // Each conversation stages its own chips and quote. Chips start uploading as slots open. 发送 sends text or one file
  // through sendMessage, and 2-10 files through sendAlbum under one clientTxn with a frozen payload.

  /** A slot's release: once, and never into the places of an earlier stop() (they were all freed then). */
  let slotEpoch = 0;
  const slotRelease = () => {
    const at = slotEpoch;
    let done = false;
    return () => {
      if (done || at !== slotEpoch) return;
      done = true;
      uploading -= 1;
      pump();
    };
  };
  /**
   * `start(release)` runs as soon as an upload place is free (now, if one is), unless `wanted()` says no by then; then, or when the wait
   * itself is given up (a sign-out: `reset`), `dropped()` — a request is never left without an end (T7).
   */
  const requestSlot = (wanted, start, dropped = null) => {
    waiting.push({ wanted, start, dropped });
    pump();
  };

  /** chip key → `{file, thumb}`: kept while a chip or an unsent album holds it (an expired file goes up again from it). */
  const stagedFiles = new Map();
  /** chip key → its upload now: `{key, conversationId, controller, timer, busyTries, epoch}`. */
  const stagedJobs = new Map();
  /** The controllers of an album's re-uploads in flight (stop() aborts them). */
  const keptUploads = new Set();
  /** An album's re-uploads pausing after a `busy` refusal: each pause's timer → how its upload ends if it is stopped (reset). */
  const keptPauses = new Map();
  let chips = 0;

  const objectUrl = (file) => {
    try {
      return typeof globalThis.URL?.createObjectURL === "function" ? globalThis.URL.createObjectURL(file) ?? null : null;
    } catch {
      return null;
    }
  };
  /** The chip's file and its thumbnail are let go. */
  const releaseFile = (key) => {
    const held = stagedFiles.get(key);
    if (!held) return;
    stagedFiles.delete(key);
    if (held.thumb) {
      try {
        globalThis.URL?.revokeObjectURL?.(held.thumb);
      } catch {
        /* nothing to free */
      }
    }
  };
  /** Whether the file of chip `key` is still held here (a sign-out lets every one go). */
  const keptFile = (key) => stagedFiles.has(key);
  /** The keys a chip or an unsent album still holds. */
  const heldKeys = () => {
    const model = getModel();
    const keys = new Set();
    for (const s of Object.values(model.staged ?? {})) for (const i of s.items) keys.add(i.key);
    for (const p of Object.values(model.pending)) for (const a of p.attachments ?? []) keys.add(a.key);
    return keys;
  };
  /** Files nothing holds any more (a conversation left, another account, a sent or discarded album) are let go. */
  const sweepFiles = () => {
    const keys = heldKeys();
    for (const key of [...stagedFiles.keys()]) if (!keys.has(key)) releaseFile(key);
    for (const clientTxn of [...files.keys()]) if (!(clientTxn in getModel().pending)) files.delete(clientTxn);
  };
  const stopChipJob = (key) => {
    const job = stagedJobs.get(key);
    if (!job) return;
    stagedJobs.delete(key);
    job.controller?.abort();
    if (job.timer !== null) clearTimeout(job.timer);
  };
  const chipAlive = (job) =>
    stagedJobs.get(job.key) === job && job.epoch === epoch() && stagedOf(getModel(), job.conversationId).items.some((i) => i.key === job.key);
  const patchChip = (job, patch) => setModel(setStagedItem(getModel(), job.conversationId, job.key, patch));

  /** Whether the bytes can be read at all: a folder some browsers hand over as a file cannot (§5). */
  async function readable(file) {
    const head = typeof file.slice === "function" ? file.slice(0, 1) : null;
    if (typeof head?.arrayBuffer !== "function") return true;
    try {
      await head.arrayBuffer();
      return true;
    } catch {
      return false;
    }
  }

  /** A chip's upload, queued for a place (again, after a failure or a `busy` refusal). */
  function uploadChip(conversationId, key, busyTries = 0) {
    stopChipJob(key);
    const job = { key, conversationId, controller: null, timer: null, busyTries, epoch: epoch() };
    stagedJobs.set(key, job);
    patchChip(job, { status: "queued", progress: 0, id: null, error: null });
    requestSlot(() => chipAlive(job), (release) => void runChip(job, release));
  }

  async function runChip(job, release) {
    const file = stagedFiles.get(job.key)?.file;
    job.controller = new AbortController();
    patchChip(job, { status: "uploading", progress: 0 });
    let percent = 0;
    const onProgress = (fraction) => {
      // A chip gone meanwhile (×, the conversation left, another account): its upload ends here.
      if (!chipAlive(job)) return job.controller.abort();
      const next = Math.floor(fraction * 100);
      if (next === percent) return;
      percent = next;
      patchChip(job, { progress: next / 100 });
    };
    let attachment;
    try {
      if (!file) throw unreadableFile();
      if (!file.type && !(await readable(file))) throw unreadableFile();
      if (!chipAlive(job)) return release();
      attachment = await api.uploadAttachment(job.conversationId, file, { onProgress, signal: job.controller.signal });
    } catch (err) {
      release();
      if (!chipAlive(job)) return;
      const error = errorOf(err);
      if (error.status === 401) signedOut();
      // Another tab of mine holds the places: tried again by itself after a pause, a few times (costing nothing of the hour, §4.4).
      if (busyAgain(error, job.busyTries)) {
        patchChip(job, { status: "queued", progress: 0 });
        job.timer = setTimeout(() => {
          job.timer = null;
          if (!chipAlive(job)) return;
          job.busyTries += 1;
          requestSlot(() => chipAlive(job), (again) => void runChip(job, again));
        }, BUSY_RETRY_MS);
        return;
      }
      stagedJobs.delete(job.key);
      const { cut = 0 } = stagedOf(getModel(), job.conversationId).items.find((i) => i.key === job.key);
      patchChip(job, { status: "failed", progress: 0, error, cut: cut + 1 });
      if (error.code === "cannot_send") {
        setModel(setCanSend(getModel(), job.conversationId, { ok: false, reason: error.reason ?? "not_friends" }));
        request({ social: true, conversation: job.conversationId });
      } else if (error.status === 404) request({ conversation: job.conversationId });
      return;
    }
    release();
    if (!chipAlive(job)) return;
    stagedJobs.delete(job.key);
    // The name and size the service stored (it may clean a name): what the chip, the message being sent and the message say (F7).
    const stored = {
      ...(typeof attachment.name === "string" && attachment.name !== "" ? { name: attachment.name } : {}),
      ...(Number.isFinite(attachment.size) ? { size: attachment.size } : {}),
    };
    patchChip(job, { status: "done", progress: 1, id: attachment.id, inline: Boolean(attachment.inline), error: null, ...stored });
  }

  /**
   * Pick, paste or drop (§5): one chip per file, in order, after those staged; each uploads at once (MAX_UPLOADS at a time). Past
   * STAGE_MAX the rest are not staged and the conversation's notice says how many; a file over the site's limit is a failed chip, never
   * uploaded. Where sending is held nothing is staged. → {ok, added, ignored, text?} or {ok: false, error}.
   */
  function stage(conversationId, picked) {
    const conv = getModel().conversations[conversationId];
    if (!conv) return { ok: false, error: dropped("not_found") };
    if (conv.canSend?.ok === false) return { ok: false, error: { code: "cannot_send", reason: conv.canSend.reason ?? null, status: 0 } };
    sweepFiles();
    const list = [...(picked ?? [])].filter((f) => f && typeof f === "object" && Number.isFinite(f.size));
    const room = Math.max(0, STAGE_MAX - stagedOf(getModel(), conversationId).items.length);
    const taken = list.slice(0, room);
    const ignored = list.length - taken.length;
    const maxBytes = getModel().site?.attachmentMaxBytes;
    const items = taken.map((file) => {
      const key = `chip-${++chips}`;
      const mime = typeof file.type === "string" && file.type !== "" ? file.type : null;
      const thumb = mime?.startsWith("image/") ? objectUrl(file) : null;
      stagedFiles.set(key, { file, thumb });
      // Until the site answers, the server decides. Keep the limit that refused this file even across a reconnect.
      const error = maxBytes != null && file.size > maxBytes ? { ...dropped("too_large"), maxBytes } : null;
      return { key, name: String(file.name ?? ""), size: file.size, mime, thumb, status: error ? "failed" : "queued", progress: 0, id: null, inline: false, error };
    });
    setModel(stageItems(getModel(), conversationId, items));
    const text = ignored > 0 ? ignoredText(ignored, STAGE_MAX) : null;
    if (text) setModel(setStagedNotice(getModel(), conversationId, text));
    for (const item of items) if (item.status === "queued") uploadChip(conversationId, item.key);
    return { ok: true, added: items.length, ignored, ...(text ? { text } : {}) };
  }

  /** × on a chip: it goes; its upload in flight is aborted (an answer still on its way is ignored). */
  function unstage(conversationId, key) {
    if (!stagedOf(getModel(), conversationId).items.some((i) => i.key === key)) return { ok: false, error: dropped("not_found") };
    stopChipJob(key);
    setModel(unstageItem(getModel(), conversationId, key));
    sweepFiles();
    return { ok: true };
  }

  /** 重试 on a failed chip: its file uploads again (a new upload; the old one, if it was stored, is swept). */
  function retryStaged(conversationId, key) {
    const item = stagedOf(getModel(), conversationId).items.find((i) => i.key === key);
    if (!item || item.status !== "failed" || retryHopeless(item.error) || !stagedFiles.has(key)) {
      return { ok: false, error: dropped("not_found") };
    }
    setModel(setStagedItem(getModel(), conversationId, key, { cut: 0 }));
    uploadChip(conversationId, key);
    return { ok: true };
  }

  /**
   * Whether the staged files that only the service has (the page was loaded again since they went up) are still there: it holds what nobody
   * sent for an hour. One that is gone is said to be, now, and not when it is sent; each as its own answer comes.
   */
  function askKept() {
    const at = epoch();
    const ask = async (conversationId, { key, id }) => {
      if ((await api.attachmentThere?.(id)) !== false || at !== epoch()) return;
      if (stagedOf(getModel(), conversationId).items.some((i) => i.key === key)) setModel(unstageLost(getModel(), conversationId, [key]));
    };
    for (const [conversationId, { items }] of Object.entries(getModel().staged ?? {}))
      for (const item of items) if (item.status === "done" && !stagedFiles.has(item.key)) void ask(conversationId, item);
  }

  /** The site said no to albums (404, 409 albums_unavailable): 1 a message until it is read again, now. */
  function rereadSite() {
    setModel(setSiteLimits(getModel(), { attachmentMaxBytes: getModel().site?.attachmentMaxBytes }));
    if (typeof api.getSite !== "function") return;
    const at = epoch();
    Promise.resolve()
      .then(() => api.getSite())
      .then((res) => {
        if (at === epoch()) setModel(setSiteLimits(getModel(), res));
      })
      .catch(() => {});
  }

  /**
   * One kept file uploaded once more (an expired file of an album) → {attachment} or {error}. Refused `busy` (another tab of mine holds
   * the places), it is tried again by itself as a chip is (`busyAgain`, T7); a sign-out ends it (`stopped`) whether it runs, waits for a
   * place or pauses — never left without an answer.
   */
  function uploadKept(conversationId, file) {
    return new Promise((resolve) => {
      const at = epoch();
      let tries = 0;
      const stopped = () => resolve({ error: dropped("stopped") });
      const go = () =>
        requestSlot(
          () => at === epoch(),
          (release) => {
            const controller = new AbortController();
            keptUploads.add(controller);
            Promise.resolve()
              .then(() => api.uploadAttachment(conversationId, file, { signal: controller.signal }))
              .then(
                (attachment) => resolve({ attachment }),
                (err) => {
                  const error = errorOf(err);
                  if (at !== epoch() || !busyAgain(error, tries)) return resolve({ error });
                  tries += 1;
                  const timer = setTimeout(() => {
                    keptPauses.delete(timer);
                    go();
                  }, BUSY_RETRY_MS);
                  keptPauses.set(timer, stopped);
                },
              )
              .finally(() => {
                keptUploads.delete(controller);
                release();
              });
          },
          stopped,
        );
      go();
    });
  }

  /** Every refused file of an album expired: those kept files go up again once, and the album is sent under the same key (§4.3). */
  async function reuploadExpired(clientTxn, error, token) {
    const p = getModel().pending[clientTxn];
    const expired = new Set(error.ids.map((x) => x.id));
    const targets = p.attachments.filter((a) => expired.has(a.id));
    if (targets.length === 0 || targets.some((a) => !stagedFiles.has(a.key))) return failed(clientTxn, p.conversationId, token, error);
    const results = await Promise.all(targets.map((a) => uploadKept(p.conversationId, stagedFiles.get(a.key).file)));
    if (staleness(token)) return failed(clientTxn, p.conversationId, token, dropped(staleness(token)));
    if (!getModel().pending[clientTxn]) return { ok: false, clientTxn, error: dropped("not_found") };
    // The uploads that went through replace their ids even when another failed: 重试 then uploads only what is still missing (F8).
    setModel(replaceAlbumIds(getModel(), clientTxn, new Map(targets.flatMap((a, i) => (results[i].attachment ? [[a.id, results[i].attachment]] : [])))));
    // A rejected re-upload needs editing. Keep which chips failed so that successful uploads survive the edit.
    const rejected = results.find((r) => retryHopeless(r.error));
    if (rejected) {
      const ids = targets.flatMap((a, i) => results[i].error ? [{ id: a.id, state: retryHopeless(results[i].error) ? "too_large" : "expired" }] : []);
      return failed(clientTxn, p.conversationId, token, { ...rejected.error, ids });
    }
    const bad = results.find((r) => r.error);
    if (bad) return failed(clientTxn, p.conversationId, token, bad.error, { cut: true });
    return deliverAlbum(clientTxn, { reuploaded: true });
  }

  /** The album route is not there or not open here. */
  const albumsOff = (error) => error.status === 404 || error.code === "albums_unavailable";

  /** Sends the frozen album of `clientTxn` (§4.2): the same key and the same payload every time; only expired ids are ever replaced. */
  async function deliverAlbum(clientTxn, { reuploaded = false } = {}) {
    const p = getModel().pending[clientTxn];
    const conversationId = p.conversationId;
    const token = tokenFor(conversationId);
    const body = { clientTxn };
    if (p.text) body.text = p.text;
    body.attachmentIds = p.attachments.map((a) => a.id);
    if (p.replyToSeq !== null && p.replyToSeq !== undefined) body.replyToSeq = p.replyToSeq;
    if (Array.isArray(p.mentions) && p.mentions.length > 0) body.mentions = p.mentions;
    let error;
    try {
      const res = await api.sendAlbum(conversationId, body);
      const why = staleness(token);
      if (why) return { ok: false, clientTxn, error: dropped(why) };
      return arrived(clientTxn, res.message, Boolean(res.duplicate));
    } catch (err) {
      error = errorOf(err);
    }
    if (staleness(token)) return failed(clientTxn, conversationId, token, error);
    if (error.code === "attachment_unavailable" && !reuploaded && error.ids?.length > 0 && error.ids.every((x) => x.state === "expired")) {
      return reuploadExpired(clientTxn, error, token);
    }
    // The route said no here: the site is read again whatever the lookup finds (fix round 1, F10).
    if (albumsOff(error)) rereadSite();
    // The whole draft goes back to the composer; the lookup is asked before anything is given back (§4.3).
    const givenBack = albumsOff(error) || error.code === "bad_mentions";
    const { absent = false, ...result } = await notSent(clientTxn, conversationId, token, error, givenBack);
    if (!givenBack || !absent || !composerEmpty(getModel(), conversationId)) return result;
    setModel(refillAlbum(getModel(), clientTxn, keptFile));
    if (albumsOff(error)) setModel(setStagedNotice(getModel(), conversationId, ALBUMS_OFF_REFILL_TEXT));
    sweepFiles();
    return { ...result, refilled: true };
  }

  /**
   * 发送 (§5): the staged chips (all uploaded), the quote, and `text` with its picked `mentions` (as `sendText` takes them) become one
   * message; the composer's chips and quote clear at once. 0 chips: the text, as `sendText`; 1 chip: today's route, today's body; 2-10:
   * the album route (refused without a request while the site allows 1). → {ok, clientTxn, duplicate?, error?, refilled?}.
   */
  function sendStaged(conversationId, text = "", { mentions = [], errandReplyOf = null } = {}) {
    const model = getModel();
    if (!model.conversations[conversationId]) return refused("not_found");
    const held = stagedOf(model, conversationId);
    const items = held.items;
    if (items.some((i) => i.status === "failed")) return refused("upload_failed");
    if (items.some((i) => i.status !== "done")) return refused("uploading");
    if (items.length > 1 && items.length > attachmentsPerMessage(model)) return refused("albums_unavailable");
    const cleaned = typeof text === "string" ? cleanWithMentions(text, mentions) : { text: "", mentions: [] };
    const body = messageText(wellFormed(cleaned.text));
    const visible = hasVisibleText(body);
    const picked = visible && body === cleaned.text ? cleaned.mentions : [];
    const quote = held.quote;
    if (items.length === 0) {
      if (!visible) return refused("invalid_request");
      setModel(clearStaged(getModel(), conversationId));
      // (`errandReplyOf`: the composer's chip on a person's open question card — text only; the composer holds 发送 while files are staged.)
      return send(conversationId, { text: body, replyToSeq: quote, mentions: picked, errandReplyOf });
    }
    if (typeof errandReplyOf === "string") return refused("invalid_request");
    const caption = visible ? body : "";
    setModel(clearStaged(getModel(), conversationId));
    toNewest(conversationId);
    const clientTxn = uuid();
    if (items.length === 1) {
      // Keep the file with the pending message so it can be uploaded again after a change of stay.
      const [item] = items;
      const file = stagedFiles.get(item.key)?.file;
      releaseFile(item.key);
      if (file) files.set(clientTxn, file);
      setModel(markUploading(getModel(), { clientTxn, conversationId, text: caption, replyToSeq: quote, file: { name: item.name, size: item.size }, at: now(), mentions: picked }));
      setModel(setUploaded(getModel(), clientTxn, { id: item.id, name: item.name, size: item.size, inline: item.inline }));
      return sendOrWait(clientTxn, () => deliver(clientTxn));
    }
    const attachments = items.map((i) => ({ key: i.key, id: i.id, name: i.name, size: i.size, inline: Boolean(i.inline), mime: i.mime ?? null, thumb: i.thumb ?? null }));
    setModel(markSendingAlbum(getModel(), { clientTxn, conversationId, text: caption, replyToSeq: quote, mentions: picked, attachments, at: now() }));
    return sendOrWait(clientTxn, () => deliverAlbum(clientTxn));
  }

  /**
   * Check the server first. A failed send may have arrived, and must not go back into the composer twice. From the press on the line is the
   * edit's: it does not go out by itself meanwhile — and where that had begun, what becomes of it is what the edit goes by, asked anew.
   */
  async function reviseAsking(clientTxn) {
    const p = getModel().pending[clientTxn];
    if (!p) return { ok: false, error: dropped("not_found") };
    if (editing.has(clientTxn)) return { ok: false, error: dropped("stale") };
    const token = tokenFor(p.conversationId);
    editing.add(clientTxn);
    try {
      if (going.has(clientTxn) && (p.lost || p.status !== "failed")) {
        await going.get(clientTxn);
        if (staleness(token) || getModel().pending[clientTxn]?.status !== "failed") return { ok: false, error: dropped("stale") };
      }
      return await takeBack(clientTxn, token);
    } finally {
      editing.delete(clientTxn);
      // (It, or what was written after it, has its turn again.)
      if (token.epoch === epoch() && Object.values(getModel().pending).some((q) => q.conversationId === p.conversationId && waitsForNetwork(q, now()))) unsure.wake();
    }
  }

  async function takeBack(clientTxn, token) {
    const p = getModel().pending[clientTxn];
    const waits = waitsForNetwork(p, now());
    if (p.status !== "failed" || (p.file && !p.attachment && !waits && !messageOffers(p.error).includes("revise"))) return { ok: false, error: dropped("not_found") };
    // (One that waits and never left this page cannot have arrived: it comes back without a network too.)
    const found = waits && !p.lost ? {} : await lookup(p.conversationId, clientTxn, token);
    if (staleness(token) || getModel().pending[clientTxn]?.status !== "failed") return { ok: false, error: dropped("stale") };
    if (found.message) return { ...arrived(clientTxn, found.message), sent: true };
    if (found.error) return { ok: false, error: found.error };
    if (!p.attachments && !p.file) {
      setModel(refillComposer(getModel(), clientTxn));
      return { ok: true };
    }
    if (!composerEmpty(getModel(), p.conversationId)) return { ok: false, error: dropped("composer_busy") };
    if (p.attachments) {
      setModel(refillAlbum(getModel(), clientTxn, keptFile));
      sweepFiles();
      return { ok: true };
    }
    // Keep a staged file for another upload, together with its quote, caption and mentions.
    const file = files.get(clientTxn);
    files.delete(clientTxn);
    const key = `chip-${++chips}`;
    const mime = typeof file?.type === "string" && file.type !== "" ? file.type : null;
    const thumb = file && mime?.startsWith("image/") ? objectUrl(file) : null;
    if (file) stagedFiles.set(key, { file, thumb });
    setModel(refillFile(getModel(), clientTxn, { key, mime, thumb, kept: Boolean(file) }));
    return { ok: true };
  }

  /** 删除 on a failed message: it goes, and its files are let go. */
  function discardFailed(clientTxn) {
    const p = getModel().pending[clientTxn];
    if (!p || p.status !== "failed") return { ok: false, error: dropped("not_found") };
    dropJob(clientTxn, "cancelled");
    files.delete(clientTxn);
    setModel(discardPending(getModel(), clientTxn));
    sweepFiles();
    return { ok: true };
  }

  /**
   * Marks read up to `seq` (default: the newest held message). Only forward; shown at once. If the request
   * fails, the marker goes back to the one the service confirmed, so the next call sends it again.
   */
  async function markRead(conversationId, seq) {
    const conv = getModel().conversations[conversationId];
    if (!conv) return { ok: false, error: { code: "not_found", reason: null, status: 0 } };
    // A detached window is not the newest messages: nothing there says the newest were seen (`seq`: whoever asks says so).
    if (seq === undefined && getModel().windows[conversationId]) return { ok: true, readSeq: conv.readSeq };
    const target = seq ?? conv.position;
    if (!Number.isSafeInteger(target) || target < 1 || target <= conv.readSeq) return { ok: true, readSeq: conv.readSeq };
    const token = tokenFor(conversationId);
    setModel(markReading(getModel(), conversationId, target));
    // (Where the lines after the marker are not all held, the service says how many they are: model.js `countUnread`.)
    const answered = (confirmed) => {
      setModel(markReadDone(getModel(), conversationId, confirmed));
      if (getModel().conversations[conversationId]?.recount) request({ conversation: conversationId });
    };
    try {
      const res = await api.markRead(conversationId, target);
      const confirmed = Number.isSafeInteger(res?.readSeq) ? res.readSeq : target;
      if (!staleness(token)) answered(confirmed);
      return { ok: true, readSeq: confirmed };
    } catch (err) {
      const error = errorOf(err);
      if (token.epoch === epoch() && error.status === 401) signedOut();
      if (!staleness(token)) {
        answered(null);
        if (error.status === 404) request({ conversation: conversationId });
      }
      return { ok: false, error };
    }
  }

  /** `gone`: the place the page was asked for is no longer shown, and that it did not come is nobody's failure. */
  function historyFailure(err, token, conversationId, gone = false) {
    const error = errorOf(err);
    if (token.epoch === epoch() && error.status === 401) signedOut();
    if (!staleness(token) && error.status === 404) request({ conversation: conversationId });
    return { ok: false, error: gone ? dropped("stale") : error };
  }

  /** `next`, the model with an answer of `ticket` applied: whom the answer names (`people`) is called by the newest word (order.js `holdNames`). */
  const named = (next, people, ticket) => holdNames(order, getModel(), next, people, ticket);
  /** `call` of what a page keeps for itself: everyone its answer names is called so wherever this layer holds them, unless a later word is held. */
  function callNaming(run, after) {
    const ticket = order.send();
    return call(run, (answer) => {
      setModel(named(getModel(), everyoneIn(answer), ticket));
      after?.(answer, ticket);
    });
  }
  /** `next`, the model with a name, an account name or a 备注名 of `id` as the service has just taken it from me: the newest word on it, as its push is (sync.js). */
  function calledNow(id, next) {
    order.word(nameKey(id));
    setModel(next);
  }

  /**
   * What was asked for and is on its way, by the page it is: a scroll and a jump that want the same one share it. Each page with the ticket
   * of its request (`asked`): whom it names may have been renamed while it was on its way.
   */
  const pagesInFlight = new Map();
  function pageBefore(conversationId, before, limit) {
    const key = `${conversationId}#${stayOf(getModel(), conversationId)}#${before}#${limit}`;
    const send = async () => {
      const ticket = order.send();
      return { ...(await api.listMessages(conversationId, { before, limit })), asked: ticket };
    };
    const asked = pagesInFlight.get(key) ?? send();
    pagesInFlight.set(key, asked);
    const done = () => {
      if (pagesInFlight.get(key) === asked) pagesInFlight.delete(key);
    };
    asked.then(done, done);
    return asked;
  }

  /** `conversation id#seq` → {promise} of the request in flight for the messages before that one. */
  const olderInFlight = new Map();
  /**
   * Loads the page before the oldest message shown (the window's, when one is open); one request at a time for a place. What is shown may be
   * another list by the time it comes, or the same one reaching further: whose page it is then, model.js `applyOlder` says.
   */
  function loadOlder(conversationId, { limit = 50 } = {}) {
    const win = getModel().windows[conversationId] ?? null;
    const conv = getModel().conversations[conversationId];
    if (!conv || !(win ?? conv).hasOlder) return Promise.resolve({ ok: true, loaded: 0, hasOlder: false });
    const before = shownFrom(getModel(), conversationId);
    const key = `${conversationId}#${before}`;
    const inFlight = olderInFlight.get(key);
    if (inFlight) return inFlight.promise;
    const token = tokenFor(conversationId);
    const entry = { promise: null };
    olderInFlight.set(key, entry);
    entry.promise = (async () => {
      try {
        const page = await pageBefore(conversationId, before, limit);
        // My whispers that follow these messages come with them (one update: nothing moves under the place kept).
        const whispers = staleness(token) ? [] : await whispersBefore(conversationId, before, page.messages?.[0]?.seq ?? 0, token);
        const why = staleness(token);
        if (why) return { ok: false, error: dropped(why) };
        const next = applyOlder(getModel(), conversationId, page, before);
        if (next === getModel()) {
          // (A sync began the list anew meanwhile, from a newer line: this page above it would leave out what lies between.)
          if (!win && !getModel().windows[conversationId]) return loadOlder(conversationId, { limit });
          return { ok: false, error: dropped("stale") };
        }
        setModel(named(applyWhispers(next, whispers), page.principals, page.asked));
        return { ok: true, loaded: page.messages.length, hasOlder: page.nextBefore !== null };
      } catch (err) {
        return historyFailure(err, token, conversationId, shownFrom(getModel(), conversationId) !== before);
      } finally {
        if (olderInFlight.get(key) === entry) olderInFlight.delete(key);
      }
    })();
    return entry.promise;
  }

  /** `conversation id#window number` → {promise} of the newer-messages request in flight. */
  const newerInFlight = new Map();
  /**
   * Loads the messages after the newest one of the detached window. Once the window reaches the held messages it is
   * absorbed (`attached: true`) and the conversation shows its newest messages again. No window: nothing to load.
   */
  function loadNewer(conversationId, { limit = 50 } = {}) {
    const win = getModel().windows[conversationId] ?? null;
    if (!win) return Promise.resolve({ ok: true, loaded: 0, attached: true });
    const key = `${conversationId}#${win.n}`;
    const inFlight = newerInFlight.get(key);
    if (inFlight) return inFlight.promise;
    const newest = win.messages.length > 0 ? win.messages[win.messages.length - 1].seq : win.focusSeq;
    const token = tokenFor(conversationId);
    const entry = { promise: null };
    newerInFlight.set(key, entry);
    /** Whether the window is no longer what is shown: a page of what follows it is nobody's then. */
    const replaced = () => getModel().windows[conversationId]?.n !== win.n;
    entry.promise = (async () => {
      try {
        // The service pages backwards only: the page below `newest + 1 + limit` holds the messages after `newest`.
        const page = await pageBefore(conversationId, newest + 1 + limit, limit);
        const whispers = staleness(token) ? [] : await whispersBefore(conversationId, newest + 1 + limit, page.messages?.[0]?.seq ?? 0, token);
        const why = staleness(token);
        if (why) return { ok: false, error: dropped(why) };
        if (replaced()) return { ok: false, error: dropped("stale") };
        const had = getModel().windows[conversationId].messages.length;
        setModel(named(applyWhispers(applyNewerInWindow(getModel(), conversationId, page, win.n, newest), whispers), page.principals, page.asked));
        const now = getModel().windows[conversationId];
        return { ok: true, loaded: now ? now.messages.length - had : page.messages.length, attached: !now };
      } catch (err) {
        return historyFailure(err, token, conversationId, replaced());
      } finally {
        if (newerInFlight.get(key) === entry) newerInFlight.delete(key);
      }
    })();
    return entry.promise;
  }

  /**
   * My whispers (README "Whispers") before `before` — an afterSeq: the `before` of the page of messages loaded with them —
   * down to `from` (the oldest seq of that page), newest first, a page of WHISPER_PAGE at a time (at most WHISPER_PAGES).
   * Only where I may have some (model.js `mayWhisper`: elsewhere the route is a 404 anyway). Never fails: a refusal or an
   * error is no more whispers (an open one comes with the next sync), but a page refused for going too fast (429) is asked
   * for once more, WHISPER_RETRY_MS later — unless the request it was for is stale by then (`token`: signed out, the layer
   * stopped, or I left the conversation), when nothing more is asked.
   */
  async function whispersBefore(conversationId, before, from, token) {
    if (!mayWhisper(getModel(), conversationId)) return [];
    const found = [];
    let next = before;
    let retried = false;
    const ask = (b) => api.listWhispers(conversationId, { before: b, limit: WHISPER_PAGE });
    for (let i = 0; i < WHISPER_PAGES && next !== null; i += 1) {
      let page;
      try {
        page = await ask(next);
      } catch (err) {
        if (retried || errorOf(err).status !== 429) break;
        retried = true;
        await new Promise((resolve) => setTimeout(resolve, WHISPER_RETRY_MS));
        if (staleness(token)) break;
        try {
          page = await ask(next);
        } catch {
          break;
        }
      }
      if (Array.isArray(page?.whispers)) found.push(...page.whispers);
      next = Number.isSafeInteger(page?.nextBefore) && page.nextBefore > from ? page.nextBefore : null;
    }
    return found;
  }

  /** A whisper held is not what the service has (an answer was refused as stale): the page around it is read again. */
  async function refreshWhisper(conversationId, whisperId) {
    const held = getModel().whispers?.[conversationId]?.[whisperId];
    if (!held) return;
    const token = tokenFor(conversationId);
    const found = await whispersBefore(conversationId, held.afterSeq + 1, held.afterSeq, token);
    if (!staleness(token)) setModel(applyWhispers(getModel(), found));
  }

  /** Back to the newest messages: the detached window (if any) is dropped, and so is a jump still on its way. */
  function closeWindowOf(conversationId) {
    jumps.set(conversationId, ++windowCounter);
    setModel(closeWindow(getModel(), conversationId));
  }

  /** conversation id → number of the latest jump asked for: an answer of an earlier one is dropped. */
  const jumps = new Map();
  let windowCounter = 0;
  /**
   * Makes message `seq` of a conversation shown: it is already held (the detached window, if any, is dropped), or
   * it is already in the open window, or the window around it is loaded (`before = seq + JUMP_AFTER`, `JUMP_WINDOW`
   * messages) and replaces what is shown, detached from the newest messages. Resolves {ok: true} or {ok: false,
   * error}: `not_found` when the message is no longer visible to me (the service says so, or the page lacks it).
   */
  async function jumpToMessage(conversationId, seq) {
    const model = getModel();
    if (!model.conversations[conversationId]) return { ok: false, error: dropped("not_found") };
    if (!Number.isSafeInteger(seq) || seq < 1) return { ok: false, error: dropped("invalid_request") };
    // Whatever way this jump goes, it is the latest: a far jump still loading must not replace it afterwards.
    const n = ++windowCounter;
    jumps.set(conversationId, n);
    if ((model.messages[conversationId] ?? []).some((m) => m.seq === seq)) {
      closeWindowOf(conversationId);
      return { ok: true };
    }
    if (model.windows[conversationId]?.messages.some((m) => m.seq === seq)) return { ok: true };
    return loadAround(conversationId, seq, n, (messages) => messages.some((m) => m.seq === seq));
  }

  /**
   * Makes the first unread line after `after` (a read mark) shown, as `jumpToMessage` does a line whose seq is known: when it is not held, the
   * window around that mark is loaded, and what follows it until a line counts (a group may have taken in thirty people meanwhile, a notice
   * each). Resolves {ok: true, seq}: that line (model.js `firstUnread`), or the last of the lines just after the mark when none counts.
   */
  async function jumpToUnread(conversationId, after) {
    const conv = getModel().conversations[conversationId];
    if (!conv) return { ok: false, error: dropped("not_found") };
    const n = ++windowCounter;
    jumps.set(conversationId, n);
    let first = firstUnread(getModel(), conversationId, after);
    if (first !== null) return { ok: true, seq: first };
    let near = null;
    let res = await loadAround(conversationId, Math.max(after, attentionAfter(conv)) + 1, n, (messages) => {
      near = messages.at(-1)?.seq ?? null;
      return near !== null;
    });
    first = firstUnread(getModel(), conversationId, after);
    while (res.ok && first === null && getModel().windows[conversationId]?.n === n) {
      res = await loadNewer(conversationId);
      if (jumps.get(conversationId) !== n) return { ok: false, error: dropped("superseded") };
      first = firstUnread(getModel(), conversationId, after);
    }
    // (Found all the same where the last page came too late: an older one may have joined the window to the newest messages meanwhile.)
    return res.ok || first !== null ? { ok: true, seq: first ?? near } : res;
  }

  /** Loads the window around `seq` for jump `n` and shows it, when `has` finds in it what the jump is for. */
  async function loadAround(conversationId, seq, n, has) {
    const token = tokenFor(conversationId);
    try {
      const page = await pageBefore(conversationId, seq + JUMP_AFTER, JUMP_WINDOW);
      // (As it is now: I may have cleared the chat since it was asked for, and again while its private lines were.)
      const found = () => has(withoutRemoved(getModel(), page.messages ?? []));
      const whispers = !staleness(token) && found() ? await whispersBefore(conversationId, seq + JUMP_AFTER, page.messages[0].seq, token) : [];
      const why = staleness(token);
      if (why) return { ok: false, error: dropped(why) };
      if (jumps.get(conversationId) !== n) return { ok: false, error: dropped("superseded") };
      if (!found()) return { ok: false, error: { code: "not_found", reason: null, status: 404 } };
      setModel(named(applyWhispers(openWindow(getModel(), conversationId, page, { focusSeq: seq, n }), whispers), page.principals, page.asked));
      return { ok: true };
    } catch (err) {
      return historyFailure(err, token, conversationId);
    }
  }

  /**
   * One message a reply's tools found (`GET /api/conversations/:id/messages/:seq`), for the list under the reply: the
   * people it names join the model (its sender's name and avatar); the message itself is not kept here (it may lie far
   * from the loaded ones). Resolves {ok: true, message} or {ok: false, error} (404: I cannot see it now).
   */
  async function foundMessage(conversationId, seq) {
    const token = epoch();
    const ticket = order.send();
    try {
      const res = await api.getMessage(conversationId, seq);
      if (token !== epoch()) return { ok: false, error: dropped("stopped") };
      setModel(named(applyPrincipals(getModel(), res?.principals), res?.principals, ticket));
      return res?.message ? { ok: true, message: res.message } : { ok: false, error: dropped("not_found") };
    } catch (err) {
      const error = errorOf(err);
      if (token === epoch() && error.status === 401) signedOut();
      return { ok: false, error };
    }
  }

  /**
   * One search request: the people it names join the model (so hits show names and avatars); the hits themselves are
   * not kept here (they may lie far from the loaded messages). Resolves {ok, hits, links, nextBefore, lookedTo} or {ok: false, error}:
   * `nextBefore` goes on from where it stopped, `lookedTo` is when the last message it looked at was sent; both null at the beginning.
   * `links`: seq → the address in it, of a search for links.
   */
  async function runSearch(run, conversationId = null) {
    const token = epoch();
    const ticket = order.send();
    try {
      const page = await run();
      if (token !== epoch()) return { ok: false, error: dropped("stopped") };
      setModel(named(applyPrincipals(getModel(), page.principals), page.principals, ticket));
      return { ok: true, hits: page.messages ?? [], links: page.links ?? {}, nextBefore: page.nextBefore ?? null, lookedTo: page.lookedTo ?? null };
    } catch (err) {
      const error = errorOf(err);
      if (token === epoch()) {
        if (error.status === 401) signedOut();
        else if (error.status === 404 && conversationId) request({ conversation: conversationId });
      }
      return { ok: false, error };
    }
  }

  /**
   * Composer text kept in the store (survives stop() for the same account). Not kept for a conversation I am
   * no longer in (a composer saving on its way out after I was removed); while stopped every draft is kept.
   */
  function saveDraft(conversationId, text, mentions = []) {
    const model = getModel();
    if (model.synced && !model.conversations[conversationId]) return;
    setModel(setDraft(model, conversationId, typeof text === "string" ? text : "", mentions));
  }

  /**
   * Runs a route; on success `after(result)`, on failure `onFail(error)` (to refresh what the refusal shows is stale);
   * a 401 signs out; errors reach the caller unchanged.
   */
  /** A route of Agent friends, or — on a layer whose routes do not know it — one that fails as a route not found. */
  const friendRoute = (name) => (typeof api[name] === "function" ? api[name] : () => Promise.reject(Object.assign(new Error("not_found"), { status: 404, code: "not_found" })));

  /** The group last asked for that has not been answered with an id: `{ wish, clientTxn }`. */
  let unmadeGroup = null;
  let unsentNotice = null;

  /**
   * The seq a chat is taken off the list, or cleared, at: the newest message of it here when it was asked. What is said after that is news, and does
   * not go with the rest. My own message can be here before the ones ahead of it (its answer came before their pushes): those are fetched first, so
   * that nothing goes unseen.
   */
  async function shownThrough(conversationId) {
    const token = tokenFor(conversationId);
    const position = () => getModel().conversations[conversationId]?.position ?? 0;
    const newest = Math.max(position(), getModel().messages[conversationId]?.at(-1)?.seq ?? 0);
    while (position() < newest) {
      const from = position();
      const caught = await api.catchUp(positionsOf(getModel(), [conversationId]));
      if (!staleness(token)) setModel(applyCatchup(getModel(), caught).state);
      // (I was out of the chat and in again meanwhile: a sync says what there is of the new stay, as after sync.js's own catch-up.)
      if (staleness(token) === "stale") request({ sync: true });
      if (staleness(token) || position() <= from) throw new Error("the messages before the newest did not come");
    }
    return newest;
  }

  async function call(run, after, onFail) {
    const token = epoch();
    try {
      const res = await run();
      if (token === epoch()) after?.(res);
      return res;
    } catch (err) {
      if (token === epoch()) {
        if (err?.status === 401) signedOut();
        else onFail?.(err);
      }
      throw err;
    }
  }
  // ── 不回答 on a person's question card (R2-9; fix round 1, item 10): seamless and undoable. The card reads 「已选择不回答」 at once, with
  // 撤销; the request goes when DECLINE_UNDO_MS have passed — or at once when P leaves the conversation (`declineNow`, ChatView) or the tab
  // is hidden or the page goes (`visibilitychange` / `pagehide`, listened to only while one waits). 撤销 sends nothing.
  /** errand id → {conversationId, timer} of a 不回答 waiting for its 撤销 window. */
  const declines = new Map();
  const onHidden = () => {
    if (typeof document === "undefined" || document.visibilityState === "hidden") declineNow();
  };
  const listenHidden = (on) => {
    if (typeof document === "undefined" || typeof window === "undefined") return;
    const method = on ? "addEventListener" : "removeEventListener";
    document[method]("visibilitychange", onHidden);
    window[method]("pagehide", declineNow);
  };
  /** 不回答 pressed on card `errandId` of S `conversationId`: the card reads declined here at once; the request waits (above). */
  function declineErrand(errandId, conversationId) {
    if (declines.has(errandId)) return;
    setModel(markDeclining(getModel(), conversationId, errandId));
    if (declines.size === 0) listenHidden(true);
    declines.set(errandId, { conversationId, timer: setTimeout(() => sendDecline(errandId), DECLINE_UNDO_MS) });
  }
  /** 撤销: the card is open again; nothing was sent. */
  function undoDecline(errandId) {
    const held = declines.get(errandId);
    if (!held) return;
    forgetDecline(errandId);
    setModel(clearDeclining(getModel(), held.conversationId, errandId));
  }
  function forgetDecline(errandId) {
    clearTimeout(declines.get(errandId)?.timer);
    declines.delete(errandId);
    if (declines.size === 0) listenHidden(false);
  }
  /** Every 不回答 still waiting (of `conversationId` only, when given) is sent now: P left the conversation, the tab was hidden. */
  function declineNow(conversationId = null) {
    const which = typeof conversationId === "string" ? conversationId : null;
    for (const [errandId, held] of [...declines]) if (which === null || held.conversationId === which) sendDecline(errandId);
  }
  /**
   * The request of a 不回答 whose window is over: answered, or refused `errand_closed` (it closed meanwhile), the card is closed here for
   * the session and S is fetched for what it is now; any other refusal opens the card again and is said on it (`declineError`).
   */
  async function sendDecline(errandId) {
    const held = declines.get(errandId);
    if (!held) return;
    forgetDecline(errandId);
    const { conversationId } = held;
    try {
      await call(() => api.declineErrand(errandId));
    } catch (err) {
      if (!isErrandClosed(err)) {
        setModel(clearDeclining(getModel(), conversationId, errandId, err));
        return;
      }
    }
    setModel(closeQuestion(getModel(), conversationId, errandId));
    request({ conversation: conversationId });
  }

  /** A refusal that says the other side or the request is not what the screen showed: fetch the real state. */
  const staleSocial = (err) => {
    if (err?.status === 404 || err?.status === 409 || err?.status === 403) request({ social: true });
  };
  const staleConversation = (conversationId) => (err) => {
    if (err?.status === 404 || err?.status === 409 || err?.status === 403) request({ conversation: conversationId });
  };
  const socialChanged = (principalId) => () => request({ social: true, conversation: principalId ? peerConversation(principalId) : null });

  function removeMember(conversationId, principalId, keepAgents) {
    const target = realId(principalId);
    const leaving = target === getModel().me?.id;
    const token = tokenFor(conversationId);
    return call(
      () => keepAgents === undefined ? api.removeMember(conversationId, target) : api.leaveGroup(conversationId, keepAgents),
      () => {
        // The watching seat still owns the whole history. Removing the conversation even for
        // one render would discard its drafts and make the open chat look like a removal.
        if (keepAgents) request({ sync: true });
        else if (!leaving) request({ conversation: conversationId });
        else if (!staleness(token)) setModel(applyGone(getModel(), conversationId));
      },
      staleConversation(conversationId),
    );
  }

  // ───────── Agents, proposals, replies, providers, usage, models (batch 2A)

  /** The error an action resolves with: the code and what the service said with it. */
  const failureOf = (err) => {
    const error = errorOf(err);
    if (err?.resetsAt) error.resetsAt = err.resetsAt;
    if (err?.agents) error.agents = err.agents;
    if (Number.isFinite(err?.left)) error.left = err.left;
    if (err?.count === true) error.count = true;
    if (err?.availableAt) error.availableAt = err.availableAt;
    if (Array.isArray(err?.changes)) error.changes = err.changes;
    return error;
  };
  const failure = (error, text) => ({ ok: false, error, text });

  /**
   * Runs a route. Only the request decides the outcome:
   * - it failed: a 401 signs out, `onFail(error)` may fetch what the refusal shows is stale, and the action resolves
   *   `{ok: false, error, text: text(error)}`;
   * - it succeeded: the action resolves `{ok: true, value}`, `value` being `map(answer)` (null if mapping fails). The
   *   service has made the change, so a failure while keeping its answer (`map`, `after`: a malformed answer, a bug)
   *   does not make it a failure: `refetch()` asks for that state again instead.
   * Nothing is kept from an answer that arrives after stop().
   */
  async function attempt(send, { map = (answer) => answer, after, refetch, text, onFail } = {}) {
    const token = epoch();
    let answer;
    try {
      answer = await send();
    } catch (err) {
      const error = failureOf(err);
      if (token === epoch()) {
        if (error.status === 401) signedOut();
        else onFail?.(error);
      }
      return failure(error, text(error));
    }
    let value = null;
    try {
      value = map(answer);
      if (token === epoch()) after?.(value);
    } catch {
      if (token === epoch()) refetch?.();
    }
    return { ok: true, value };
  }

  const agentText = (action) => (error) => agentErrorText(action, error, now());
  const replyText = (action) => (error) => replyErrorText(action, error);
  const providerText = (action) => (error) => providerErrorText(action, error);
  const isStale = (error) => error.status === 400 || error.status === 404 || error.status === 409;

  /** The conversation of one of my Agents. */
  const conversationOfAgent = (agentId) =>
    getModel().agents[agentId]?.conversationId ?? Object.values(getModel().conversations).find((c) => c.agentId === agentId)?.id ?? null;
  /** That Agent (and its open proposal cards) again, and its conversation's flags (paused, deleted, canSend). */
  const refetchAgent = (agentId) => () => request({ agent: agentId, conversation: conversationOfAgent(agentId) });
  /** A refusal says my picture of the Agent is out of date (deleted elsewhere, not mine): fetch it and its cards again. */
  const staleAgent = (agentId) => (error) => {
    if (isStale(error)) request({ agent: agentId });
  };
  /** A refusal says the reply (in a group: the group's replies) or the conversation is not what the screen shows: fetch both. */
  const staleReply = (conversationId, agentId = null) => (error) => {
    if (isStale(error)) request(agentId ? { groupRuns: conversationId, conversation: conversationId } : { run: conversationId, conversation: conversationId });
  };
  /** The run held of `agentId` in a group (only my Agents', and the answer I asked somebody else's for, are ever held), or of an Agent's conversation. */
  const heldRun = (conversationId, agentId) =>
    agentId ? getModel().groupRuns[conversationId]?.[agentId]?.run ?? null : getModel().runs[conversationId] ?? null;
  /**
   * An Agent changed by my own request (its answer, of `ticket`): kept at once unless a later answer about it is (data/order.js), and its
   * conversation's flags (paused, deleted, canSend) refreshed.
   */
  const agentChanged = (agent, ticket) => {
    setModel(holdAgent(order, getModel(), agent, ticket));
    if (agent?.conversationId) request({ conversation: agent.conversationId });
  };
  /** A write of my Agent's record: its ticket is taken as it is sent (now), and handed to `after(value, ticket)` with its answer. */
  const agentWrite = (action, agentId, after) => {
    const ticket = order.send();
    return { after: (value) => after(value, ticket), refetch: refetchAgent(agentId), text: agentText(action), onFail: staleAgent(agentId) };
  };
  /** A write's answer that is my Agent's record (`agent`, of `ticket`): held unless a later answer about it is. */
  const agentHeld = (agent, ticket) => setModel(holdAgent(order, getModel(), agent, ticket));
  /** An appellation write: its 400 and 404 are about the person named, so only an Agent deleted elsewhere makes the picture stale. */
  const appellationWrite = (agentId) => ({
    ...agentWrite("appellation", agentId, agentHeld),
    onFail: (error) => {
      if (error.code === "agent_deleted") request({ agent: agentId });
    },
  });
  const providerWrite = (action, after, onFail) => ({ after, refetch: () => agentActions.loadProviders(), text: providerText(action), onFail });
  const forgetProvider = (providerId) => (error) => {
    if (error.status === 404) setModel(removeProvider(getModel(), providerId));
  };
  /** One entry of a provider's model list as `/models/list` gives it, with only what it should hold. */
  const listedModel = (m) => {
    const known = m.known === true;
    const levels = known ? modelLevels(m.reasoningLevels) : null;
    return {
      name: m.name,
      vision: m.vision === true,
      pdf: m.pdf === true,
      reasoning: m.reasoning === true,
      chat: m.chat !== false,
      known,
      ...(known && typeof m.label === "string" && m.label !== "" ? { label: m.label } : {}),
      ...(known && Number.isInteger(m.contextTokens) && m.contextTokens > 0 ? { contextTokens: m.contextTokens } : {}),
      ...(levels ? { reasoningLevels: levels } : {}),
      // What the catalogue reports of a model it knows (`reportedTools`, what it takes and answers with), each only as true: for the row's marks.
      ...(known ? reportedOf(m) : {}),
      added: m.added === true,
      // How it would be called with what this listing says of it (design 2026-12-04 §5): its interface, or why none.
      ...(isInterface(m.via) ? { via: m.via } : {}),
      ...(m.unavailable === "interface_off" || m.unavailable === "address_changed"
        ? { unavailable: m.unavailable, declared: Array.isArray(m.declared) ? m.declared.filter(isInterface) : [] }
        : {}),
    };
  };
  /**
   * A call to my provider (`action`: test | chat | list): the service answers 200 either way, `{ok: false, error,
   * protocol?, upstreamStatus?}` when the provider failed. That failure resolves as a refused action's, with the provider's own
   * HTTP status as `upstreamStatus` when it answered with one (a 404 or 405: it has no model list) and the interface it went
   * through (`protocol`), whose sentence names the provider's other interfaces (`otherInterfaces`, of the provider held here).
   */
  const providerCall = async (action, sent, providerId = null) => {
    const result = await attempt(() => sent, { text: providerText(action) });
    if (!result.ok || result.value?.ok !== false) return result;
    const error = { code: typeof result.value.error === "string" ? result.value.error : "unknown", reason: null, status: 200 };
    if (isInterface(result.value.protocol)) error.protocol = result.value.protocol;
    if (typeof result.value.upstreamStatus === "string") error.upstreamStatus = result.value.upstreamStatus;
    const detail = upstreamDetail(result.value.detail);
    if (detail) error.detail = detail;
    const others = providerId === null ? [] : otherInterfaces(getModel().providers[providerId], error.protocol);
    return failure(error, providerErrorText(action, error, others));
  };
  /** What detection found (design 2026-12-04 §4), only as the service may say it: each interface once, a known result. */
  const DETECTION_RESULTS = ["present", "not_detected", "failed", "key_refused", "unpaid", "blocked"];
  const detectedOf = (answer) => {
    const seen = new Set();
    const detected = [];
    for (const d of Array.isArray(answer?.detected) ? answer.detected : []) {
      if (!isInterface(d?.protocol) || seen.has(d.protocol) || !DETECTION_RESULTS.includes(d.result)) continue;
      seen.add(d.protocol);
      detected.push({ protocol: d.protocol, result: d.result, ...(typeof d.upstreamStatus === "string" && /^\d{3}$/.test(d.upstreamStatus) ? { upstreamStatus: d.upstreamStatus } : {}) });
    }
    return { detected };
  };
  /**
   * What the provider itself said about a failed call (its owner's only, batch 2C): its status (three digits) and its
   * own text, at most 300 characters, as plain strings; `redacted` when the service dropped a text that held a piece of
   * the key. Null when there is nothing of that.
   */
  const upstreamDetail = (d) => {
    if (!d || typeof d !== "object") return null;
    const out = {};
    if (typeof d.upstreamStatus === "string" && /^\d{3}$/.test(d.upstreamStatus)) out.upstreamStatus = d.upstreamStatus;
    if (typeof d.message === "string" && d.message.trim() !== "") out.message = [...d.message].slice(0, 300).join("");
    if (d.redacted === true) out.redacted = true;
    return Object.keys(out).length > 0 ? out : null;
  };

  const memoryDecision = (action, agentId, changeId, route) =>
    attempt(() => route(agentId, changeId), {
      map: (answer) => (typeof answer?.status === "string" ? { status: answer.status, dropped: Number(answer.dropped) || 0 } : null),
      after: (decided) => {
        if (decided !== null) setModel(setMemoryChangeStatus(getModel(), conversationOfAgent(agentId), changeId, decided.status));
      },
      refetch: refetchAgent(agentId),
      text: agentText(action),
      onFail: staleAgent(agentId),
    });

  /** A write in the memory palace: `agentId` is the Agent whose room it is (null: 关于我). An Agent deleted elsewhere makes its record stale. */
  const memoryWrite = (agentId) => ({
    text: agentText("memoryNote"),
    onFail: (error) => {
      if (agentId && error.code === "agent_deleted") request({ agent: agentId });
    },
  });
  /** A write to an Agent's 自述: it answers with the whole text. */
  /** The timers of an answer that lists some. */
  const timersIn = (answer) => (Array.isArray(answer?.timers) ? answer.timers : []);
  const selfWrite = (agentId) => ({ ...memoryWrite(agentId), text: agentText("selfLine"), map: selfTextOf });

  const agentActions = {
    /** The list of my Agents read again: held for every Agent no later answer is held of (data/order.js). */
    loadAgents: () => {
      const ticket = order.send();
      return attempt(() => api.listAgents(), {
        after: (res) => setModel(holdAgentList(order, getModel(), res?.agents, ticket)),
        onFail: () => setModel(failedAgentList(order, getModel(), ticket)),
        text: commonErrorText,
      });
    },
    /**
     * An external Agent's connection changed, as a route's answer confirmed it (`patch`: what changed of its `external` — 断开, 重新连接,
     * 定时处理, 门铃): held at once in its record, the only place its connection state is kept, then the records read again (here, so it
     * runs whatever page asked it). → loadAgents' result.
     */
    confirmExternal: (agentId, patch) => {
      // (The latest word on it: an answer of a request sent before now — the sync engine's list read included — is older.)
      order.word(agentKey(agentId));
      setModel(applyExternal(getModel(), agentId, patch));
      return agentActions.loadAgents();
    },
    /** A newly connected external Agent: held in the store at once, then the records read again (even if the connect page unmounted). */
    confirmExternalAgent: (agent) => {
      setModel(holdAgent(order, getModel(), agent, order.send()));
      return agentActions.loadAgents();
    },
    /**
     * body: {namePart, name, intro?, field?, persona?, replyMode?, groupMentions?, reasoning?, model?, lookPoints?} → value: the Agent. Its
     * conversation follows by sync; its greeting's run (`greeting`, when one was queued) is held for it (`noteGreeting`), so the
     * chat shows it being written from its first frame.
     */
    createAgent: (body) => {
      // (Its ticket as it is sent: a list read sent before does not drop it.)
      const ticket = order.send();
      return attempt(() => api.createAgent(body), {
        after: (agent) => {
          const { greeting, firstLook, ...view } = agent ?? {};
          setModel(noteGreeting(holdAgent(order, getModel(), agent ? view : agent, ticket), view.conversationId, greeting));
          request({ sync: true });
        },
        refetch: () => request({ agents: true, sync: true }),
        text: agentText("create"),
      });
    },
    /** While a new Agent draws: a read of its record. A late answer must not put back a picture removed in another tab. */
    readFirstLook: (agentId) => {
      const ticket = order.send();
      return attempt(() => api.getFirstLook(agentId), {
        after: ({ firstLook, ...agent }) => agentHeld(agent, ticket),
        text: commonErrorText,
      });
    },
    patchAgent: (agentId, patch) =>
      attempt(() => api.patchAgent(agentId, patch), agentWrite("edit", agentId, agentHeld)),
    pauseAgent: (agentId) => attempt(() => api.pauseAgent(agentId), agentWrite("pause", agentId, agentChanged)),
    resumeAgent: (agentId) => attempt(() => api.resumeAgent(agentId), agentWrite("resume", agentId, agentChanged)),
    deleteAgent: (agentId) => attempt(() => api.deleteAgent(agentId), agentWrite("delete", agentId, agentChanged)),
    /** How the Agent addresses `principalId` (set, or removed): the Agent's view as the service answers it is kept. */
    setAppellation: (agentId, principalId, appellation) =>
      attempt(() => api.putAppellation(agentId, principalId, { appellation }), appellationWrite(agentId)),
    /**
     * Takes it back. A 404 says it is gone already (taken back elsewhere): what was asked is so, and nothing is said —
     * the Agent is fetched again, so its row goes too.
     */
    removeAppellation: async (agentId, principalId) => {
      const res = await attempt(() => api.deleteAppellation(agentId, principalId), appellationWrite(agentId));
      if (res.ok || res.error.status !== 404) return res;
      request({ agent: agentId });
      return { ok: true, value: null };
    },
    /** Uploads the Agent's new avatar; on success its URL gets the next version at once. */
    uploadAgentAvatar: (agentId, file) =>
      attempt(() => api.uploadAgentAvatar(agentId, file), agentWrite("avatar", agentId, () => setModel(bumpAvatar(getModel(), uuid(), agentId)))),
    /** body: {name, intro?, field?, model} → value: {persona}, for the persona box (nothing is stored). */
    draftPersona: (body) => attempt(() => api.draftPersona(body), { text: (error) => draftErrorText(error, body?.model?.source, now()) }),
    /**
     * The Agent's new look (形象, design 2026-12-07 §3): the picture as the page made it (`shrinkLook`), its sending told to
     * `onProgress(fraction)` → value: the look; the Agent's record and its look's revision follow at once (the pushes say the same).
     */
    uploadAgentLook: (agentId, file, onProgress) =>
      attempt(() => api.putAgentLook(agentId, file, { onProgress }), {
        ...agentWrite("look", agentId, (look, ticket) => setModel(holdAgentLook(order, getModel(), agentId, look, ticket))),
        map: (answer) => answer?.look ?? null,
      }),
    /**
     * 设为形象: the picture my Agent drew on its reply `seq` of `conversationId` (its own conversation with me) becomes its look → value: the
     * look; the Agent's record and its look's revision follow at once, as after an upload. A refusal's sentence is `text`.
     */
    setAgentLookFromMessage: (agentId, conversationId, seq) =>
      attempt(() => api.setAgentLookFromMessage(agentId, conversationId, seq), {
        ...agentWrite("lookFromMessage", agentId, (look, ticket) => setModel(holdAgentLook(order, getModel(), agentId, look, ticket))),
        map: (answer) => answer?.look ?? null,
      }),
    /**
     * Takes the look shown (`revision`) away (its files and its description go at once) → value: what the record's look is now (null, or a
     * takedown's hold). Replaced elsewhere since: 409 look_changed, nothing taken away, and the Agent read again (the new picture shown).
     */
    removeAgentLook: (agentId, revision) =>
      attempt(() => api.deleteAgentLook(agentId, revision), {
        ...agentWrite("lookRemove", agentId, (look, ticket) => setModel(holdAgentLook(order, getModel(), agentId, look, ticket))),
        map: (answer) => answer?.look ?? null,
      }),
    /**
     * 看图重写 → value: the new description (nothing is stored: the form saves it). A refusal's `error.reason` says why (no_look | no_model
     * | no_budget); the Agent is fetched again then, so its look's state is the service's.
     */
    draftAgentLook: (agentId) =>
      attempt(() => api.draftAgentLook(agentId), {
        map: (answer) => (typeof answer?.description === "string" ? answer.description : null),
        text: agentText("lookDraft"),
        onFail: staleAgent(agentId),
      }),
    /** edits: optional {persona?, intro?, field?}. On success the Agent is kept and the card reads confirmed. */
    confirmProposal: (agentId, proposalId, edits) =>
      attempt(
        () => api.confirmProposal(agentId, proposalId, edits),
        agentWrite("confirm", agentId, (agent, ticket) => {
          agentHeld(agent, ticket);
          setModel(setProposalStatus(getModel(), conversationOfAgent(agentId), proposalId, "confirmed"));
        }),
      ),
    /**
     * Undoes, confirms or discards one change of my Agent's memory (the chip and the cards) → value `{status, dropped}`: the answer's
     * `status` is kept on the notice at once; `dropped` (a confirmation, else 0) is how many of its in-place ops were left out because
     * their note changed since. A refusal (stale: something changed since) fetches the Agent and its open cards again.
     */
    undoMemoryChange: (agentId, changeId) => memoryDecision("memoryUndo", agentId, changeId, api.undoMemoryChange),
    confirmMemoryChange: (agentId, changeId) => memoryDecision("memoryConfirm", agentId, changeId, api.confirmMemoryChange),
    discardMemoryChange: (agentId, changeId) => memoryDecision("memoryDiscard", agentId, changeId, api.discardMemoryChange),

    // ───────── the memory palace. `agentId` null is 关于我 (mine, shared by my Agents); an Agent's id is its own room. The rooms
    // are not held in the model: the page that shows one reads it when it opens and again after every write.
    /**
     * 最近学到的 of my Agent (`GET /api/agents/:id/learned`) → value `{items, week, keepDays, manners}`: what it really learned lately (a
     * review's adds and corrections whose note is still there, and what I typed), or null when the answer was not that. `manners`
     * (`{active, watching}`): how it speaks to me because of what I complained about, and what it only noticed; both empty when not told.
     */
    loadLearned: (agentId) =>
      attempt(() => api.getAgentLearned(agentId), {
        map: (answer) =>
          Array.isArray(answer?.items)
            ? {
                items: answer.items.filter((i) => typeof i?.noteId === "string" && typeof i.text === "string" && (i.kind === "owner" || i.kind === "self")),
                week: Number(answer.week) || 0,
                keepDays: Number(answer.keepDays) || 30,
                manners: Object.fromEntries(
                  ["active", "watching"].map((list) => [
                    list,
                    (Array.isArray(answer.manners?.[list]) ? answer.manners[list] : []).filter((m) => typeof m?.id === "string" && typeof m.text === "string" && Array.isArray(m.said)),
                  ]),
                ),
              }
            : null,
        text: commonErrorText,
      }),
    /** 自述 of my Agent (pages/SelfText.jsx), and what I change in it → value: its sentences as they are now (`selfTextOf`), or null when the answer was not one. */
    loadSelf: (agentId) => attempt(() => api.getAgentSelf(agentId), { map: selfTextOf, text: commonErrorText }),
    rewriteSelfLine: (agentId, lineId, text) => attempt(() => api.patchSelfLine(agentId, lineId, text), selfWrite(agentId)),
    dropSelfLine: (agentId, lineId) => attempt(() => api.deleteSelfLine(agentId, lineId), selfWrite(agentId)),
    /**
     * Timers (pages/useTimers.js): a conversation's (the lines under its answers), all of mine (the page 「定时任务」) and an Agent's (its tab) →
     * value: the list; 新建, 停掉, 继续 and 改 → value: the timer as it is now.
     */
    loadRoomTimers: (conversationId) => attempt(() => api.getConversationTimers(conversationId), { map: timersIn, text: commonErrorText }),
    loadTimers: () => attempt(() => api.getTimers(), { map: timersIn, text: commonErrorText }),
    loadAgentTimers: (agentId) => attempt(() => api.getAgentTimers(agentId), { map: timersIn, text: commonErrorText }),
    createTimer: (body) => attempt(() => api.createTimer(body), { text: (error) => timerErrorText("create", error) }),
    stopTimer: (timerId) => attempt(() => api.stopTimer(timerId), { text: commonErrorText }),
    resumeTimer: (timerId) => attempt(() => api.resumeTimer(timerId), { text: (error) => timerErrorText("resume", error) }),
    changeTimer: (timerId, body) => attempt(() => api.changeTimer(timerId, body), { text: (error) => timerErrorText("change", error) }),
    confirmManner: (agentId, mannerId) => attempt(() => api.confirmManner(agentId, mannerId), memoryWrite(agentId)),
    forgetManner: (agentId, mannerId) => attempt(() => api.forgetManner(agentId, mannerId), memoryWrite(agentId)),
    /** → value: the room (`memoryRoomOf`), or null when the answer was not one. */
    loadAgentActivity: (agentId, before) =>
      attempt(() => api.getAgentActivity(agentId, before), { text: commonErrorText }),

    loadMemoryRoom: (agentId) => {
      const ticket = order.send();
      return attempt(() => (agentId ? api.getAgentMemory(agentId) : api.listMemoryNotes()), {
        map: memoryRoomOf,
        after: (answer) => setModel(named(getModel(), everyoneIn(answer?.permits), ticket)),
        text: commonErrorText,
      });
    },
    /** body: {text, vault?} → value: the note. 409 room_full, 422 note_refused. */
    addMemoryNote: (agentId, body) => attempt(() => (agentId ? api.addAgentMemoryNote(agentId, body) : api.addMemoryNote(body)), memoryWrite(agentId)),
    /**
     * patch: {text?, vault?, updatedAt?} → value: the note. `updatedAt`, here and for a deletion: the version of the note the page shows; when
     * it is another by now nothing is written (409 `note_changed`).
     */
    patchMemoryNote: (agentId, noteId, patch) =>
      attempt(() => (agentId ? api.patchAgentMemoryNote(agentId, noteId, patch) : api.patchMemoryNote(noteId, patch)), memoryWrite(agentId)),
    deleteMemoryNote: (agentId, noteId, updatedAt) =>
      attempt(() => (agentId ? api.deleteAgentMemoryNote(agentId, noteId, updatedAt) : api.deleteMemoryNote(noteId, updatedAt)), memoryWrite(agentId)),
    /** 可以告诉谁: what I allowed a friend to be told, taken back. */
    deleteMemoryPermit: (permitId) => attempt(() => api.deleteMemoryPermit(permitId), memoryWrite(null)),
    /**
     * 以后别说 under a social reply (ring 1b): the note (`agentId` null: one about me; else that Agent's own) goes into the vault, held to the
     * reply it was pressed under (`from`: `{conversationId, seq}`) → value: the note. 409 `note_changed`: it is not as that reply was shown
     * it any more (nothing was written). Either way the note is not as any reply was shown it now: every reply held that lists it reads
     * it text-free (`forgetShownNote`, fix round 1, F3).
     */
    vaultFromReply: (agentId, noteId, from) => {
      const forget = () => setModel(forgetShownNote(getModel(), agentId ? "self" : "owner", noteId));
      const write = memoryWrite(agentId);
      return attempt(() => (agentId ? api.patchAgentMemoryNote(agentId, noteId, { vault: true, from }) : api.patchMemoryNote(noteId, { vault: true, from })), {
        ...write,
        after: forget,
        onFail: (error) => {
          write.onFail(error);
          if (error.code === "note_changed") forget();
        },
      });
    },
    /** What the Agent heard: forgotten, or taken as true (it becomes one of its own notes). */
    deleteHearsay: (agentId, hearsayId) => attempt(() => api.deleteHearsay(agentId, hearsayId), memoryWrite(agentId)),
    confirmHearsay: (agentId, hearsayId) => attempt(() => api.confirmHearsay(agentId, hearsayId), memoryWrite(agentId)),
    /** value: `{newNotes: "auto" | "vault" | "open", dream, memoryLanguage, memoryModel, memoryModelUsable}`, my memory settings (`GET /api/me`). */
    loadMemorySettings: () => attempt(() => api.getMe(), { map: memorySettingsOf, text: commonErrorText }),
    /** value: the setting as sent (the answer does not echo it). */
    setNewNotes: (newNotes) => attempt(() => api.updateNewNotes(newNotes), { map: () => newNotes, text: commonErrorText }),
    /** value: `"full" | "sender" | "none"`, what a notification on my devices shows (`GET /api/me`). */
    loadNotificationDetail: () => attempt(() => api.getMe(), { map: notificationDetailOf, text: commonErrorText }),
    /** value: the setting as sent (the answer does not echo it); the service reads it at the next push. */
    setNotificationDetail: (detail) => attempt(() => api.updateNotificationDetail(detail), { map: () => detail, text: commonErrorText }),
    /** value: the setting as sent (the answer does not echo it). */
    setDream: (dream) => attempt(() => api.updateDream(dream), { map: () => dream, text: commonErrorText }),
    /** value: the language code as sent, or null (automatic). */
    setMemoryLanguage: (memoryLanguage) => attempt(() => api.updateMemoryLanguage(memoryLanguage), { map: () => memoryLanguage, text: commonErrorText }),
    /** Starts restating my existing notes in the chosen language; value: true (how it stands is `loadMemoryConversion`'s). */
    convertMemoryLanguage: () => attempt(() => api.convertMemoryLanguage(), { map: () => true, text: commonErrorText }),
    /**
     * value: `{state: "idle" | "running" | "done", result, unavailable}`, how my latest conversion stands: once `done`, `result` is
     * `{rooms, converted, kept, noRoom, failedRooms}` (what could not be done is counted), and `unavailable` is true when nothing could be done at all.
     */
    loadMemoryConversion: () =>
      attempt(() => api.getMemoryConversion(), {
        map: (answer) => ({
          state: answer?.state === "running" || answer?.state === "done" ? answer.state : "idle",
          result: {
            rooms: Number(answer?.result?.rooms) || 0,
            converted: Number(answer?.result?.converted) || 0,
            kept: Number(answer?.result?.kept) || 0,
            noRoom: Number(answer?.result?.noRoom) || 0,
            failedRooms: Number(answer?.result?.failedRooms) || 0,
          },
          unavailable: answer?.unavailable === true,
        }),
        text: commonErrorText,
      }),
    /** value: the model as sent, or null (the site's). */
    setMemoryModel: (memoryModel) => attempt(() => api.updateMemoryModel(memoryModel), { map: () => memoryModel, text: commonErrorText }),
    discardProposal: (agentId, proposalId) =>
      attempt(
        () => api.discardProposal(agentId, proposalId),
        agentWrite("discard", agentId, () => setModel(setProposalStatus(getModel(), conversationOfAgent(agentId), proposalId, "discarded"))),
      ),

    /**
     * Stops the reply in progress in an Agent conversation, or (`agentId`) of my Agent in a group, or somebody else's Agent's answer to me in
     * our chat — by its run each time (the `run` push says when it has stopped). Any other reply of someone else's Agent is not mine to
     * stop: nothing is sent.
     */
    stopRun: (conversationId, agentId = null) => {
      const run = heldRun(conversationId, agentId);
      if (!run || (run.status !== "queued" && run.status !== "running")) {
        const error = dropped("no_run");
        return Promise.resolve(failure(error, replyErrorText("stop", error)));
      }
      return attempt(() => api.stopRun(conversationId, run.id), { text: replyText("stop"), onFail: staleReply(conversationId, agentId) });
    },
    /**
     * Tries the failed reply again (in a group: of my Agent `agentId`) — the failure shown, named by its id (`runId`: the one the
     * line rendered; else the one held), so a later failure pushed meanwhile is never the one answered: the new run replaces the
     * failed one (unless a newer one was pushed meanwhile). Nothing left of it to answer (409 `nothing_to_retry`: its calls refused
     * since, a later reply took it on, or, its `reason` `new_topic`, a new topic began that this page had not heard of): that failure is closed here,
     * as a dismissal closes it, and the reply's state fetched again.
     */
    retryRun: (conversationId, agentId = null, runId = null) => {
      const failed = runId ?? heldRun(conversationId, agentId)?.id ?? null;
      // No run held (in a group someone else's is a bare state): nothing to try again, nothing is sent.
      if (failed === null) {
        const error = dropped("no_run");
        return Promise.resolve(failure(error, replyErrorText("retry", error)));
      }
      const keep = (run) =>
        setModel(agentId ? applyGroupRun(getModel(), conversationId, agentId, { run }, { ordered: true }) : applyRun(getModel(), conversationId, run, { ordered: true }));
      // (The Agent is named where the line names one: an external Agent's failure in a social conversation is found only by it — EI-8.)
      return attempt(() => (agentId ? api.retryRun(conversationId, failed, agentId) : api.retryRun(conversationId, failed)), {
        after: (res) => {
          // In order: nothing of this reply's runs happened between the failed run and its retry.
          if ((heldRun(conversationId, agentId)?.id ?? null) === failed && res?.run) keep(res.run);
        },
        refetch: () => request(agentId ? { groupRuns: conversationId } : { run: conversationId }),
        text: replyText("retry"),
        onFail: (error) => {
          if (error.code === "nothing_to_retry") {
            setModel(agentId ? dismissGroupRunOf(getModel(), conversationId, agentId, failed) : dismissRunOf(getModel(), conversationId, failed));
          }
          staleReply(conversationId, agentId)(error);
        },
      });
    },
    /**
     * 重新生成 on the failed picture card of my Agent's reply `seq` (in a group: my Agent `agentId`'s): a new reply that draws that message's
     * picture again; its run, which says what it redraws, is held at once — while the run held is still the one held at the press (as
     * `retryRun`: a run pushed meanwhile is newer than the answer). Refused, why — the Agent by its `name` (the page's).
     */
    redrawPicture: (conversationId, seq, { agentId = null, name } = {}) => {
      const pressedOn = heldRun(conversationId, agentId)?.id ?? null;
      const keep = (run) =>
        setModel(agentId ? applyGroupRun(getModel(), conversationId, agentId, { run }, { ordered: true }) : applyRun(getModel(), conversationId, run, { ordered: true }));
      return attempt(() => api.redrawPicture(conversationId, seq), {
        after: (res) => {
          if ((heldRun(conversationId, agentId)?.id ?? null) === pressedOn && res?.run) keep(res.run);
        },
        refetch: () => request(agentId ? { groupRuns: conversationId } : { run: conversationId }),
        text: (error) => redrawErrorText(error, name ?? "这个 Agent"),
      });
    },
    /**
     * Closes the failure notice (in a group: of my Agent `agentId`, which the request names): the failed run is shown no
     * more, not even by an answer already on its way.
     */
    dismissRun: (conversationId, agentId = null) => {
      const held = heldRun(conversationId, agentId);
      const failed = held?.id ?? null;
      if (agentId && failed === null) {
        const error = dropped("no_run");
        return Promise.resolve(failure(error, replyErrorText("dismiss", error)));
      }
      // A group's reply that ended without failing (halted, its Agent taken out): the service keeps nothing to dismiss
      // (and the Agent may be gone from the group), so the line is closed here only.
      if (agentId && held && held.status !== "failed") {
        setModel(dismissGroupRunOf(getModel(), conversationId, agentId, held.id));
        return Promise.resolve({ ok: true, value: null });
      }
      return attempt(() => (agentId ? api.dismissRun(conversationId, agentId) : api.dismissRun(conversationId)), {
        after: () => {
          if (failed === null) return;
          setModel(agentId ? dismissGroupRunOf(getModel(), conversationId, agentId, failed) : dismissRunOf(getModel(), conversationId, failed));
        },
        refetch: () => request(agentId ? { groupRuns: conversationId } : { run: conversationId }),
        text: replyText("dismiss"),
        onFail: staleReply(conversationId, agentId),
      });
    },
    /** The open chat needs a single read if the connection's batch did not cover it. */
    loadChatRuns: (conversationId) => request({ openRun: conversationId }),
    /** 让 Agent 停下: the group's Agents stop calling each other until a person speaks (its notice and runs are pushed). */
    haltAgents: (conversationId) =>
      attempt(() => api.haltAgents(conversationId), {
        text: replyText("halt"),
        onFail: (error) => {
          if (error.status === 404) request({ conversation: conversationId });
        },
      }),
    /** Starts a new topic: the notice shows at once (it is pushed too). */
    resetTopic: (conversationId) =>
      attempt(() => api.resetTopic(conversationId), {
        after: (res) => {
          if (res?.message?.conversationId === conversationId) setModel(applyPosted(getModel(), res.message));
        },
        refetch: () => request({ conversation: conversationId }),
        text: replyText("topic"),
        onFail: (error) => {
          if (error.code === "cannot_send") setModel(setCanSend(getModel(), conversationId, { ok: false, reason: error.reason ?? "agent_deleted" }));
          if (error.code === "cannot_send" || error.status === 404) request({ conversation: conversationId });
        },
      }),

    loadProviders: () => attempt(() => api.listProviders(), { after: (res) => setModel(applyProviders(getModel(), res?.providers)), text: commonErrorText }),
    /**
     * body: {name, baseUrl, apiKey, interfaces, overrides?, models?}. The key is sent once and kept nowhere: neither the model nor the
     * value resolved holds it (value: the provider's public fields, `keyLast4` only).
     */
    createProvider: (body) =>
      attempt(() => api.createProvider(body), { map: publicProvider, ...providerWrite("create", (p) => setModel(applyProvider(getModel(), p))) }),
    /**
     * Which interfaces answer (design 2026-12-04 §4), nothing stored → value {detected: [{protocol, result, upstreamStatus?}]}.
     * With `providerId`: the saved provider's key, `baseUrl` and `overrides` (when given) typed over its saved addresses; without:
     * the typed `apiKey`, sent to the typed addresses only (the key is kept nowhere here either).
     */
    detectInterfaces: ({ providerId = null, baseUrl, apiKey, overrides } = {}) => {
      const typed = { ...(baseUrl === undefined ? {} : { baseUrl }), ...(overrides && overrides.length > 0 ? { overrides } : {}) };
      const send =
        providerId === null
          ? () => api.detectInterfaces({ baseUrl, apiKey, ...typed })
          : () => api.detectProviderInterfaces(providerId, Object.keys(typed).length > 0 ? typed : undefined);
      return attempt(send, { map: detectedOf, text: providerText(providerId === null ? "create" : "edit") });
    },
    /** patch: any of {name, baseUrl, apiKey, interfaces, overrides, models, listingRev, confirm}; the same as createProvider for a new key. */
    patchProvider: (providerId, patch) =>
      attempt(() => api.patchProvider(providerId, patch), {
        map: publicProvider,
        ...providerWrite("edit", (p) => setModel(applyProvider(getModel(), p)), forgetProvider(providerId)),
      }),
    /** Refused with `provider_in_use` while Agents use it: the text names them. */
    deleteProvider: (providerId) =>
      attempt(() => api.deleteProvider(providerId), providerWrite("delete", () => setModel(removeProvider(getModel(), providerId)), forgetProvider(providerId))),
    /**
     * One call to the provider: with `model` one tiny real call to that model, else its model list is asked for →
     * value {ok: true, mode: "chat" | "list", latencyMs}, or the reason it failed (the service answers 200 either way),
     * with the provider's own HTTP status as `upstreamStatus` when it answered with one (without a model, a 404 or 405:
     * it has no model list) and `detail`, what it said (`upstreamDetail`).
     */
    testProvider: (providerId, model, protocol) =>
      providerCall(model === undefined ? "test" : "chat", protocol === undefined ? api.testProvider(providerId, model) : api.testProvider(providerId, model, protocol), providerId),
    /**
     * The provider's own model list, for its owner to choose from (nothing kept here; the service keeps what it read until a
     * save with its `listingRev` applies it) → value: {listed: [{name, vision, pdf, reasoning, chat, known, label?, contextTokens?,
     * reasoningLevels?, added, via? | unavailable? & declared?}], source?, unlisted?, listingRev?}: hints, the catalogue's when
     * `known` (with its display name, context and levels), else guesses from the name; `unlisted`, the interfaces whose address
     * gave no list; a failure as testProvider's.
     */
    listProviderModels: async (providerId) => {
      const result = await providerCall("list", api.listProviderModels(providerId), providerId);
      if (!result.ok) return result;
      const listed = Array.isArray(result.value?.listed) ? result.value.listed : [];
      // `source: "catalogue"`: the provider has no model list there, these are the public catalogue's models at its host.
      // `source: "sibling"`: the list came from another address of the same provider (the service's listing-siblings table).
      const source = result.value?.source === "catalogue" || result.value?.source === "sibling" ? { source: result.value.source } : {};
      const unlisted = Array.isArray(result.value?.unlisted) ? result.value.unlisted.filter(isInterface) : [];
      const rev = Number.isSafeInteger(result.value?.listingRev) && result.value.listingRev >= 0 ? { listingRev: result.value.listingRev } : {};
      return {
        ok: true,
        value: { listed: listed.filter((m) => typeof m?.name === "string").map(listedModel), ...source, ...(unlisted.length > 0 ? { unlisted } : {}), ...rev },
      };
    },

    loadUsage: () => attempt(() => api.getUsage(), { after: (usage) => setModel(applyUsage(getModel(), usage)), text: commonErrorText }),
    /**
     * My answer to my whisper `whisperId` in `conversationId`: `accept` (告诉他们) or `decline` (不用) → value: the whisper as
     * it is now, kept at once (the service pushes it to my other tabs too). Refused as stale (answered or expired meanwhile):
     * the whisper is read again; gone (404): it goes.
     */
    answerWhisper: (conversationId, whisperId, answer) =>
      attempt(() => (answer === "accept" ? api.acceptWhisper(whisperId) : api.declineWhisper(whisperId)), {
        after: (whisper) => setModel(applyWhisper(getModel(), whisper)),
        text: whisperErrorText,
        onFail: (error) => {
          if (error.status === 404) setModel(dropWhisper(getModel(), conversationId, whisperId));
          // Only a stale answer means the whisper changed; a refusal of the reply 告诉他们 would start leaves it open.
          else if (error.code === "stale_whisper") void refreshWhisper(conversationId, whisperId);
        },
      }),
    /**
     * The site's models again (Settings and the Agent form open) — and whether external Agents are on (`external`, the service's switch:
     * only `true` is on; absent or anything else is off). Held as `externalAvailable`, which `applyModels` leaves as it is.
     */
    loadModels: () =>
      attempt(() => api.getModels(), {
        after: (res) =>
          setModel({
            ...applyModels(getModel(), res),
            ...(res && typeof res === "object"
              ? {
                  externalAvailable: res.external === true,
                  externalOffers: Array.isArray(res.externalOffers) ? res.externalOffers : null,
                  connectorDownload: res.connectorDownload === true,
                  externalCloud: cloudOf(res.externalCloud),
                }
              : {}),
          }),
        text: commonErrorText,
      }),
    /**
     * Whether the site said external Agents are on, as the last read of its models held it (`externalAvailable`); false before any. (A
     * reader of the model's own field while the view model does not carry it: the page re-renders on every model change, so it is current.)
     */
    externalOn: () => getModel().externalAvailable === true,
    /**
     * What the connect card may offer, as the site said it (`externalOffers`: each product with its billings and forms — the service's
     * `FORMS`, key billing D8); null before any read or from a site that does not say (the card then offers what it always did).
     */
    externalOffers: () => getModel().externalOffers ?? null,
    /**
     * Whether the site hands out the connector itself (`connectorDownload`: the service's EXTERNAL `download`, off until the post-quantum
     * identity is in); false before any read. Off, the connect card tells testers to run it from Haiyo's code.
     */
    connectorHandedOut: () => getModel().connectorDownload === true,
    /** The assistants that may connect by URL and the address to paste into them (`externalCloud`); null while the site opens none. */
    externalCloud: () => getModel().externalCloud ?? null,
  };

  const actions = {
    ...agentActions,
    readDesk: (id, seqs) => attempt(() => api.readDesk(id, seqs), { text: commonErrorText }),
    controlDesk: (id, action, requestId) => attempt(() => api.controlDesk(id, action, requestId), { text: commonErrorText }),
    sendText,
    async recallMessage(conversationId, seq) {
      const token = tokenFor(conversationId);
      const pending = { conversationId, seq };
      const model = getModel();
      const words = wordsOfHeld(model, conversationId, seq);
      setModel({ ...model, recalling: [...(model.recalling ?? []), pending] });
      const result = await attempt(() => api.recallMessage(conversationId, seq), {
        text: (error) => error.code === "recall_expired" ? "消息发出已超过 2 分钟，不能撤回了。" : "没能撤回消息，请再试一次。",
      });
      const current = getModel();
      const next = { ...current, recalling: current.recalling?.filter(item => item !== pending) };
      if (token.epoch === epoch()) setModel(result.ok && !staleness(token) ? keepTakenBack(applyRemoved(next, conversationId, seq, true), conversationId, seq, words) : next);
      return result;
    },
    /**
     * Messages `seqs` of the chat `from` into `conversationId`, `merged` as one record of them, with a `note` of mine after them. Nothing of it
     * stands in the chat before the answer, whose messages are held at once. `clientTxn`: the caller's, the same on a retry, so what was stored and
     * whose answer was lost is not stored again. (Asked again for fewer of them, one having been taken back meanwhile, the service says the key was
     * used: the chat has what went the first time.) → {ok} or {ok: false, text, unsure}, `unsure`: no answer came, so it may be there.
     */
    async forwardMessages(conversationId, { from, seqs, merged = false, note = "", clientTxn }) {
      const token = tokenFor(conversationId);
      const words = messageText(wellFormed(note));
      const body = { from, seqs, ...(merged ? { merged: true } : {}), ...(hasVisibleText(words) ? { note: words } : {}), clientTxn };
      const sent = () => api.forwardMessages(conversationId, body).catch((err) => {
        if (failureOf(err).code !== "client_txn_reused") throw err;
        request({ conversation: conversationId });
        return { messages: [] };
      });
      const res = await attempt(sent, {
        text: (error) => (lostAnswer(error) ? FORWARD_UNSURE_TEXT : forwardFailureText(error)),
        after: ({ messages }) => {
          if (!staleness(token)) setModel(messages.reduce(applyPosted, getModel()));
        },
        refetch: () => request({ conversation: conversationId }),
        onFail: (error) => {
          if (!staleness(token)) refusedThere(conversationId, error);
        },
      });
      return res.ok ? res : { ...res, unsure: lostAnswer(res.error) };
    },
    /** A new `clientTxn`, for one forward into one chat. */
    newTxn: () => uuid(),
    /** The lines of the record that message `seq` is, as they are drawn. */
    readRecord: (conversationId, seq) => attempt(() => api.getRecord(conversationId, seq), { map: (answer) => recordLineViews(answer.lines, now()), text: commonErrorText }),
    // Keep the full roster only in the open disclosure. A newer version invalidates it.
    pollVoters: async (conversationId, seq, version) => {
      const token = tokenFor(conversationId);
      try {
        const { message } = await api.getMessage(conversationId, seq, { voters: "all" });
        if (staleness(token) || message?.seq !== seq || message.conversationId !== conversationId) return null;
        if (message.card?.version !== version) {
          await actions.refreshMessage(conversationId, seq);
          return null;
        }
        return message.card.voters;
      } catch (err) {
        if (!staleness(token) && errorOf(err).status === 401) signedOut();
        return null;
      }
    },
    // A choice never enters the draft or the optimistic text queue. Keep a newer draft intact.
    tapChoice: async (conversationId, seq, option, chosen) => {
      const token = tokenFor(conversationId);
      const clientTxn = uuid();
      try {
        const res = await api.tapChoice(conversationId, seq, { option, clientTxn, ...(chosen === undefined ? {} : { chosen }) });
        if (staleness(token)) return { ok: false };
        if (res.message.card?.mode) {
          const model = applyMessageUpdate(getModel(), res.message);
          setModel(model);
          const held = [...(model.windows[conversationId]?.messages ?? []), ...(model.messages[conversationId] ?? [])].find(m => m.seq === seq);
          return held?.card ? { ok: true, picks: held.card.picks } : { ok: false };
        }
        const model = applyPosted(getModel(), res.message);
        const held = [...(model.windows[conversationId]?.messages ?? []), ...(model.messages[conversationId] ?? [])].find(m => m.seq === seq);
        setModel(held?.card && !held.card.closed && res.message.tap
          ? applyMessageUpdate(model, { ...held, card: { ...held.card, selected: res.message.tap.option, closed: "answered" } })
          : model);
        return { ok: true };
      } catch (err) {
        const error = errorOf(err);
        if (!staleness(token)) {
          if (error.status === 401) signedOut();
          else void actions.refreshMessage(conversationId, seq);
        }
        return { ok: false, code: error.code };
      }
    },
    cancelUpload,
    retrySend,
    markRead,
    loadOlder,
    loadNewer,
    jumpToMessage,
    jumpToUnread,
    /** The first line shown after `after` that the number on the chat counts (model.js `firstUnread`), or null. */
    firstUnread: (conversationId, after) => firstUnread(getModel(), conversationId, after),
    /** What is new in the chat below the line `seen` (model.js `unreadBelow`): `{count, call}`, or null. */
    unreadBelow: (conversationId, seen) => unreadBelow(getModel(), conversationId, seen),
    foundMessage,
    closeWindow: closeWindowOf,
    /** `before`: the previous page's `nextBefore` (a seq here); `kind`, `from`: api/routes.js. */
    searchConversation: (conversationId, { q, kind, from, before, signal } = {}) =>
      runSearch(() => api.searchConversation(conversationId, { q, kind, from, before, limit: SEARCH_PAGE, signal }), conversationId),
    /** The days of a month ("2026-11") something was said on → `{ok, value: {seqs: {day: seq}, first}}` (api/routes.js), or `{ok: false}`. */
    conversationDays: (conversationId, month) =>
      attempt(() => api.conversationDays(conversationId, month), {
        map: ({ days, first }) => ({ seqs: Object.fromEntries(days.map(({ day, seq }) => [day, seq])), first: first ?? null }),
        text: commonErrorText,
      }),
    /** `before`: the previous page's `nextBefore` (an opaque cursor). */
    searchAll: ({ q, before, signal } = {}) => runSearch(() => api.searchAll({ q, before, limit: SEARCH_PAGE, signal })),
    setDraft: saveDraft,
    /**
     * A failed text message back into its composer, text and mentions (model.js `refillComposer`; 改一下). Failed files (编辑) are
     * looked up first and come back only into an empty composer; a text is looked up first when it may be stored all the same. Either
     * then resolves {ok, sent?} or {ok: false, error} (`reviseAsking`).
     */
    reviseFailed: (clientTxn) => {
      const p = getModel().pending[clientTxn];
      if (p?.attachments || p?.file || p?.lost === "unknown" || (p?.status === "sending" && going.has(clientTxn))) return reviseAsking(clientTxn);
      return setModel(refillComposer(getModel(), clientTxn));
    },
    // Several files in one message (design 2026-12-01 §5; the composer is T8's).
    stage,
    unstage,
    retryStaged,
    /** The message the next one in `conversationId` replies to (a seq), or null: kept with its conversation, chips beside it. */
    setQuote: (conversationId, seq) => setModel(setStagedQuote(getModel(), conversationId, seq)),
    /** The composer showed (and said) the conversation's staging notice. */
    clearNotice: (conversationId) => setModel(setStagedNotice(getModel(), conversationId, null)),
    sendStaged,
    discardFailed,
    /** The composer of `conversationId` took what was put back for it. */
    takeRefill: (conversationId) => setModel(takeRefill(getModel(), conversationId)),
    /** `words` (`{text, …}`), written in another chat that is over or deleted here, go into the composer of `conversationId` (model.js `handWords`); nothing is sent. */
    handWords: (conversationId, words) => setModel(handWords(getModel(), conversationId, words)),
    /** 重新编辑 on my line 「你撤回了一条消息」: the words I took back go into the composer of their chat again; nothing is sent. */
    writeAgain: (conversationId, seq) => setModel(writeAgain(getModel(), conversationId, seq)),
    // my profile
    /** Resolves the name as stored; throws the route's error (a 401 signs out). */
    updateDisplayName: (displayName) =>
      call(() => api.updateMe(displayName), (res) => calledNow(realId(ME), applyMyName(getModel(), res?.displayName ?? displayName))),
    /**
     * My handle, once a year: value the handle as stored; me, my entry and my Agents' full handles change at once. A
     * refusal's text is `profileErrorText("handle")`'s (`handle_taken`, `handle_change_too_soon` with its date).
     */
    changeHandle: (handle) =>
      attempt(() => api.updateHandle(handle), {
        map: (res) => (typeof res?.handle === "string" ? res.handle : handle),
        after: (stored) => calledNow(realId(ME), applyMyHandle(getModel(), stored)),
        text: (error) => profileErrorText("handle", error),
      }),
    /**
     * What `GET /api/me` says of my account and the sync does not. value: `handleAt`, when my handle may change again (an ISO time; null when
     * it may now), and `emailChangeable`, whether my e-mail can be changed here (not on a site that sends no mail). My e-mail itself is taken
     * from it too: another device may have changed it since this page's sync.
     */
    loadProfile: () =>
      attempt(() => api.getMe(), {
        map: (me) => {
          if (me?.email) setModel(applyMyEmail(getModel(), me.email));
          return { handleAt: typeof me?.handleChangeAvailableAt === "string" ? me.handleChangeAvailableAt : null, emailChangeable: me?.emailChangeable === true };
        },
        text: commonErrorText,
      }),
    /** 更换邮箱: my password, and a code goes to `email`; then the code, and it is my address at once. A refusal's text is `profileErrorText("email")`'s. */
    askEmailChange: (email, password) => attempt(() => api.askEmailChange(email, password), { text: (error) => profileErrorText("email", error) }),
    confirmEmailChange: (code) =>
      attempt(() => api.confirmEmailChange(code), { map: (res) => res.email, after: (email) => setModel(applyMyEmail(getModel(), email)), text: (error) => profileErrorText("email", error) }),
    /** 登录的设备: value the list, this one first (api/routes.js). */
    loadDevices: () => attempt(() => api.listDevices(), { map: (res) => res.devices, text: commonErrorText }),
    endDevice: (id) => attempt(() => api.endDevice(id), { text: commonErrorText }),
    endOtherDevices: () => attempt(() => api.endOtherDevices(), { text: commonErrorText }),
    /**
     * 删除账号 with my password: value when it becomes final (an ISO time). Every session of mine has ended with it: the caller signs out
     * here too. A refusal's text is `profileErrorText("delete")`'s (`wrong_password`).
     */
    deleteAccount: (password) =>
      attempt(() => api.deleteAccount(password), { map: (res) => (typeof res?.finalAt === "string" ? res.finalAt : null), text: (error) => profileErrorText("delete", error) }),
    /** Whether 下载我的数据 may start now; a refusal's text is `profileErrorText("data")`'s. */
    mayDownloadMyData: () => attempt(() => api.mayDownloadMyData(), { text: (error) => profileErrorText("data", error) }),
    /** Uploads my new avatar; on success every URL of it gets a new version. */
    uploadAvatar: (file) => call(() => api.uploadAvatar(file), () => setModel(bumpAvatar(getModel(), uuid()))),
    // social
    lookupPrincipal: (handle) => callNaming(() => api.lookupPrincipal(handle)),
    sendFriendRequest: (handle, note) => call(() => api.sendFriendRequest(handle, ...(note ? [note] : [])), () => request({ social: true }), staleSocial),
    acceptFriendRequest: (requestId) =>
      call(
        () => api.acceptFriendRequest(requestId),
        (res) => request({ social: true, conversation: res?.conversationId ?? null }),
        staleSocial,
      ),
    rejectFriendRequest: (requestId) => call(() => api.rejectFriendRequest(requestId), () => request({ social: true }), staleSocial),
    withdrawFriendRequest: (requestId) => call(() => api.withdrawFriendRequest(requestId), () => request({ social: true }), staleSocial),
    removeFriend: (principalId) => call(() => api.removeFriend(realId(principalId)), socialChanged(realId(principalId)), staleSocial),
    blockPrincipal: (principalId) => call(() => api.blockPrincipal(realId(principalId)), socialChanged(realId(principalId)), staleSocial),
    unblockPrincipal: (principalId) => call(() => api.unblockPrincipal(realId(principalId)), socialChanged(realId(principalId)), staleSocial),
    /**
     * My 备注名 for someone (a person, or someone else's Agent): `remark` as typed, "" to remove it; the service cleans it and answers what
     * it keeps ({id, remark}), set at once wherever they are held (`applyRemark`; my other devices hear of it from the service). A refusal's
     * text is `friendErrorText("remark")`'s.
     */
    setRemark: (principalId, remark) =>
      call(
        () => api.setRemark(realId(principalId), remark),
        (res) => calledNow(realId(principalId), applyRemark(getModel(), realId(principalId), res && "remark" in res ? res.remark : null)),
      ),
    // Agent social (lane A, lane B): thin on purpose: the route's answer, or its error as it came (a 401 signs out). What a page
    // keeps of it is the page's: nothing is held here, and none is called while the site's switch is off (state.social.enabled).
    // (Whom an answer names is called so everywhere, `callNaming`: the page that keeps the answer reads their names from the store.)
    listAgentContacts: () => callNaming(() => api.listAgentContacts()),
    /**
     * Finding people and Agents: my circle by a fragment; `exact: true` also the exact account name (routes.js `searchPrincipals`). The
     * looks of the Agents it names are kept (their cards show them).
     */
    searchPrincipals: (q, options) => callNaming(() => api.searchPrincipals(q, options), (answer, ticket) => setModel(holdLooks(order, getModel(), searchedEntries(answer), ticket))),
    /** An Agent's card by its id (a group's member, a share link): 404 when it is not to be found by me, whatever the reason. Its look is kept. */
    agentCard: (agentId) => callNaming(() => api.agentCard(agentId), (card, ticket) => setModel(holdLooks(order, getModel(), [card], ticket))),
    /** A person by their account's id (the link in their QR code): the lookup's answer, 404 as the lookup's. */
    personCard: (id) => callNaming(() => api.personCard(id)),
    // (What these change reaches the held `agentContacts` through the `social` fetch they ask for: nothing is kept here.)
    openAgentContact: (agentId) => call(() => api.openAgentContact(agentId), (answer) => {
      if (answer.state === "live") request({ social: true, sync: true });
    }),
    addAgentContact: (agentId) => call(() => api.addAgentContact(agentId), () => request({ social: true, sync: true })),
    approveAgentContact: (agentId, subjectId) => call(() => api.approveAgentContact(agentId, subjectId), () => request({ social: true, sync: true })),
    declineAgentContact: (agentId, subjectId) => call(() => api.declineAgentContact(agentId, subjectId), () => request({ social: true })),
    removeAgentContact: (agentId, subjectId) => call(() => api.removeAgentContact(agentId, subjectId), () => request({ social: true, sync: true })),
    getAgentContacts: (agentId) => callNaming(() => api.getAgentContacts(agentId)),
    putContactPolicy: (agentId, body) => call(() => api.putContactPolicy(agentId, body)),
    putBar: (personId) => call(() => api.putBar(realId(personId)), () => request({ social: true, sync: true })),
    deleteBar: (personId) => call(() => api.deleteBar(realId(personId)), () => request({ social: true })),
    // Agent friends: thin as the contacts' — the route's answer or its error; a change asks for a fresh sync (the friend chat appears,
    // shuts, or its pauses change there). A layer whose routes do not know them (an older fake) answers as a route that failed.
    // Joining belongs to my seat in the conversation, even at a site without Agent groups.
    // The same request after a late sync succeeds without moving my attention floor again.
    joinGroup: (id) => call(() => api.joinGroup(id), () => request({ sync: true })),
    pullGroupAgents: (id, memberIds) => call(() => api.pullGroupAgents(id, memberIds), () => request({ sync: true })),
    removeGroupAgent: (id, agentId) => call(() => api.removeGroupAgent(id, agentId), () => request({ sync: true })),
    pauseGroupAgent: (id, agentId, paused) => call(() => api.pauseGroupAgent(id, agentId, paused), () => request({ sync: true })),
    renameAgentGroup: (id, title) => call(() => api.renameAgentGroup(id, title), () => request({ sync: true })),
    addAgentFriend: (agentId, withId) => call(() => friendRoute("addAgentFriend")(agentId, realId(withId)), () => request({ social: true, sync: true })),
    approveAgentFriend: (id) => call(() => friendRoute("approveAgentFriend")(id), () => request({ social: true, sync: true })),
    declineAgentFriend: (id) => call(() => friendRoute("declineAgentFriend")(id), () => request({ social: true })),
    withdrawAgentFriend: (id) => call(() => friendRoute("withdrawAgentFriend")(id), () => request({ social: true })),
    pauseAgentFriend: (id) => call(() => friendRoute("pauseAgentFriend")(id), () => request({ sync: true })),
    resumeAgentFriend: (id) => call(() => friendRoute("resumeAgentFriend")(id), () => request({ sync: true })),
    removeAgentFriend: (id) => call(() => friendRoute("removeAgentFriend")(id), () => request({ social: true, sync: true })),
    getAgentFriends: (agentId) => callNaming(() => friendRoute("getAgentFriends")(agentId)),
    listAgentFriends: () => callNaming(() => friendRoute("listAgentFriends")()),
    reportAgent: (body) => call(() => api.reportAgent(body)),
    /** A person, a group or one message reported (pages/ReportModal.jsx): the service's answer; a refusal's code for its words. */
    reportContent: (body) => call(() => api.reportContent(body)),
    /**
     * 举报这张形象 (design 2026-12-07 §5): the revision shown, and a note when one was written. Not Agent social's: it is offered whether
     * the site's switch is on or off.
     */
    reportAgentLook: (agentId, revision, note) => call(() => api.reportAgentLook(agentId, { revision, ...(note ? { note } : {}) })),
    /**
     * Whether the look an open viewer shows is still mine to see (asked again after a reconnect: the pushes sent while away were missed) →
     * true, false (replaced, taken away, no longer mine), or null when that cannot be known now. Never throws.
     */
    lookStillShown: async (agentId, revision) => {
      try {
        return await api.lookStillShown(agentId, revision);
      } catch {
        return null;
      }
    },
    /** Whether the avatar at `url` is a picture to be shown large (pages/FaceButton.jsx); not known: no. Never throws. */
    avatarChosen: async (url) => {
      try {
        return (await api.avatarChosen(url)) === true;
      } catch {
        return false;
      }
    },
    answerPersonaFact: (agentId, seq, move) => call(() => api.answerPersonaFact(agentId, seq, move)),
    // The people it names (who used my Agents today, whom I stopped) join the model: each is then a person the pages can draw by id,
    // a friend or not (the use page links to their profile, where 停止往来 lives).
    getOthersUse: () =>
      callNaming(
        () => api.getOthersUse(),
        (use) => {
          // (Both lists hold people only; one the model already holds is left as the sync said it, but for the name.)
          const held = getModel().principals;
          const named = [...(Array.isArray(use?.byPerson) ? use.byPerson : []), ...(Array.isArray(use?.stopped) ? use.stopped : [])]
            .map((row) => row?.person)
            .filter((p) => p && typeof p.id === "string" && !held[p.id])
            .map((p) => ({ ...p, kind: "human" }));
          if (named.length > 0) setModel(applyPrincipals(getModel(), named));
        },
      ),
    putOthersLimits: (body) => call(() => api.putOthersLimits(body)),
    seenOthersNotice: () => call(() => api.seenOthersNotice()),
    // (`holdUntil`: a held supplement's window as shown — the preview its 撤回 is bound to; an opening's 撤回 passes none.)
    withdrawErrand: (errandId, holdUntil) => call(() => (holdUntil === undefined ? api.withdrawErrand(errandId) : api.withdrawErrand(errandId, holdUntil))),
    endErrand: (errandId) => call(() => api.endErrand(errandId)),
    declineErrand,
    undoDecline,
    declineNow,
    /**
     * The question card the composer of `conversationId` answers (`errandId`), or none (null: the chip's ×). `offered`: put on by itself;
     * `pressed`: by 「回复这个问题」 (the composer takes the focus).
     */
    setReplyTo: (conversationId, errandId, { offered = false, pressed = false } = {}) => setModel(setReplyTo(getModel(), conversationId, errandId, { offered, pressed })),
    /**
     * 立即发送 on A's held card (`seq` in `conversationId`; `version` the card version it shows): the answer's card (A's card now) is put in
     * place of the copy held at once (`applyMessageUpdate`: never over a newer copy), before the service's re-publish arrives. Resolves
     * the answer ({ outcome, card }). On a held supplement `holdUntil` is its window as shown (the press is bound to it, review #1).
     */
    sendErrandNow: (conversationId, seq, errandId, version, holdUntil) =>
      call(
        () => (holdUntil === undefined ? api.sendErrandNow(errandId, version) : api.sendErrandNow(errandId, version, holdUntil)),
        (res) => {
          if (!res?.card || typeof res.card !== "object") return;
          const model = getModel();
          const held = [...(model.windows[conversationId]?.messages ?? []), ...(model.messages[conversationId] ?? [])].find((m) => m.seq === seq);
          if (held?.system?.event !== "errand" || held.system.errandId !== errandId) return;
          setModel(applyMessageUpdate(model, { ...held, system: { ...held.system, card: res.card } }));
        },
      ),
    sayErrandNotes: (errandId, say) => call(() => api.sayErrandNotes(errandId, say)),
    sayErrandNote: (errandId, kind, noteId, say) => call(() => api.sayErrandNote(errandId, kind, noteId, say)),
    /**
     * One held message fetched again (`GET /api/conversations/:id/messages/:seq`) and put in place of the copy held (`applyMessageUpdate`,
     * which never takes an earlier copy of an errand's card): an errand's card after a press the service refused, or one made past its
     * window, shows the true state instead of a stale control. Resolves whether it was fetched; a failure leaves what is shown.
     */
    refreshMessage: async (conversationId, seq) => {
      const token = epoch();
      const ticket = order.send();
      try {
        const res = await api.getMessage(conversationId, seq);
        if (token !== epoch() || res?.message?.conversationId !== conversationId) return false;
        setModel(named(applyMessageUpdate(applyPrincipals(getModel(), res.principals), res.message), res.principals, ticket));
        return true;
      } catch (err) {
        if (token === epoch() && err?.status === 401) signedOut();
        return false;
      }
    },
    /** Asks for one held conversation's entry again (what a `conversation` push asks for): S's banner after 结束 was refused. */
    refreshConversation: (conversationId) => request({ conversation: conversationId }),
    /** Asks for a full refresh (a conversation the screen expects is not held yet). */
    syncNow: () => request({ sync: true }),
    /** Asks for /api/social again, and with it the requests on my Agents (what a `social` push asks for): a held request ran out, or 通讯录's
        read of my Agents' contacts failed (its 重试). */
    refreshSocial: () => request({ social: true }),
    /** 立即重试: the connection is tried again now instead of after its back-off. */
    retryNow: () => request({ retryNow: true, sync: true }),
    // groups
    /** The same title and members again after a failure are the same press: its answer may be all that was lost, and the group already made. */
    createGroup: (title, memberIds, agentIds = []) => {
      const wish = { title, memberIds: memberIds.map(realId), ...(agentIds.length ? { agentIds } : {}) };
      if (JSON.stringify(unmadeGroup?.wish) !== JSON.stringify(wish)) unmadeGroup = { wish, clientTxn: uuid() };
      return call(() => api.createGroup({ ...wish, clientTxn: unmadeGroup.clientTxn }), () => {
        unmadeGroup = null;
        request({ sync: true });
      });
    },
    setMute: (conversationId, muted) =>
      call(() => api.setMute(conversationId, muted), () => request({ conversation: conversationId }), staleConversation(conversationId)),
    setPin: (conversationId, pinned) =>
      call(() => api.setPin(conversationId, pinned), () => request({ conversation: conversationId }), staleConversation(conversationId)),
    /** 标为未读, or that mark taken off: mine alone, and it moves no read marker (`markRead` does). */
    setUnread: (conversationId, unread) =>
      call(() => api.setUnread(conversationId, unread), () => request({ conversation: conversationId }), staleConversation(conversationId)),
    /** 不显示该聊天 (`hidden` false: back on the list). */
    setHidden: (conversationId, hidden) =>
      call(async () => api.setHidden(conversationId, hidden ? await shownThrough(conversationId) : null), () => request({ conversation: conversationId }), staleConversation(conversationId)),
    /**
     * 清空聊天记录: nothing said in the chat up to the newest line here is mine to see any more, on any device of mine; nobody else's view changes,
     * and it cannot be undone. Which replies there are still to be told of is read again with the chat.
     */
    clearChat: (conversationId) => {
      let through;
      return call(async () => api.clearChat(conversationId, (through = await shownThrough(conversationId))), () => {
        setModel(applyCleared(getModel(), conversationId, through));
        const type = getModel().conversations[conversationId]?.type;
        request({ conversation: conversationId, run: type === "agent" ? conversationId : null, groupRuns: holdsGroupRuns(type) ? conversationId : null });
      }, staleConversation(conversationId));
    },
    seenTakenOut: (conversationId) => call(() => api.seenTakenOut(conversationId), () => setModel(applyTakenOut(getModel(), conversationId))),
    renameGroup: (conversationId, title) =>
      call(() => api.renameGroup(conversationId, title), () => request({ conversation: conversationId }), staleConversation(conversationId)),
    /** 转让群主: another person in the group is its creator from now on. */
    handOverGroup: (conversationId, principalId) =>
      call(() => api.handOverGroup(conversationId, realId(principalId)), () => request({ conversation: conversationId }), staleConversation(conversationId)),
    /** 群公告. Published, it arrives as the message it is; the conversation is fetched again for what the group has now. */
    publishNotice: (conversationId, text) => {
      // (As with a group made: the same words again after a failure are the same press, whose first answer may be all that was lost.)
      if (unsentNotice?.conversationId !== conversationId || unsentNotice.text !== text) unsentNotice = { conversationId, text, clientTxn: uuid() };
      return call(() => api.publishNotice(conversationId, text, unsentNotice.clientTxn), () => {
        unsentNotice = null;
        request({ conversation: conversationId });
      }, staleConversation(conversationId));
    },
    takeDownNotice: (conversationId) =>
      call(() => api.takeDownNotice(conversationId), () => {
        unsentNotice = null; // (The same words published after this are another notice.)
        request({ conversation: conversationId });
      }, staleConversation(conversationId)),
    seeNotice: (conversationId, seq) => {
      setModel(applyNoticeSeen(getModel(), conversationId, seq));
      return call(() => api.seeNotice(conversationId, seq), () => {}, () => request({ conversation: conversationId }));
    },
    /** The group's new avatar (the creator): the conversation is fetched again, with its new avatar version. */
    uploadGroupAvatar: (conversationId, file) =>
      call(() => api.uploadGroupAvatar(conversationId, file), () => request({ conversation: conversationId }), staleConversation(conversationId)),
    removeGroupAvatar: (conversationId) =>
      call(() => api.removeGroupAvatar(conversationId), () => request({ conversation: conversationId }), staleConversation(conversationId)),
    addMember: (conversationId, principalId) =>
      call(
        () => api.addMember(conversationId, realId(principalId)),
        () => request({ conversation: conversationId }),
        staleConversation(conversationId),
      ),
    removeMember,
    removePerson: (conversationId, principalId, keepAgents) =>
      call(() => api.removePerson(conversationId, realId(principalId), keepAgents), () => request({ conversation: conversationId }), staleConversation(conversationId)),
    leaveGroup: (conversationId, keepAgents = false) => removeMember(conversationId, ME, keepAgents),
  };
  return {
    actions,
    unsure,
    /** The way to the service is there again: what waited for it goes. */
    backAgain() {
      unsure.wake();
      askKept();
    },
    reset() {
      // (A 不回答 still in its 撤销 window was P's decision: it goes now, never lost with the page's state.)
      declineNow();
      pagesInFlight.clear();
      olderInFlight.clear();
      newerInFlight.clear();
      jumps.clear();
      unsure.stop();
      going.clear();
      editing.clear();
      // Uploads stop; their entries become failed (the model's reset) and can be retried from the files kept here.
      for (const [clientTxn, job] of jobs) {
        job.counted = false;
        job.controller?.abort();
        job.resolve({ ok: false, clientTxn, error: dropped("stopped") });
      }
      jobs.clear();
      // (A staged file's or a re-upload's request waiting for a place is told it was given up: its upload ends now.)
      for (const request of waiting.splice(0)) if (typeof request !== "string") request.dropped?.();
      uploading = 0;
      slotEpoch += 1;
      // Staged chips go with the model (`resetKeepingDrafts`): their uploads end, their files and thumbnails are let go — an unsent
      // album's too (§5: sign-out releases every File and object URL; fix round 1, F1). Its entry stays (the model drops its previews);
      // 重试 sends the same ids, and a file that expired meanwhile can no longer go up again by itself.
      for (const key of [...stagedJobs.keys()]) stopChipJob(key);
      for (const controller of keptUploads) controller.abort();
      keptUploads.clear();
      for (const [timer, stopped] of keptPauses) {
        clearTimeout(timer);
        stopped();
      }
      keptPauses.clear();
      for (const key of [...stagedFiles.keys()]) releaseFile(key);
    },
  };
}
