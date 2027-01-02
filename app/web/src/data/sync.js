// First load, pushes, gap repair and the reconnect procedure (app/service/README.md, "Client contract").
//
// Every connection: get a ticket and open the socket, buffering its pushes; then GET /api/sync, which after a short break
// is all there is to ask. Where it does not reach what is held, those conversations are caught up (while `more`) and the
// sync is asked for once more, so that what is applied is never older than what was caught up; then GET /api/social; then
// apply the buffered pushes. While live, a gap, an unknown conversation, a `conversation` or `social` push starts the
// same kind of repair, and pushes are buffered again until it is done.
//
// A service that stops says goodbye (CLOSE_RESTARTING) and how wide the pages are to spread their return, so that not everybody
// is back in the same second. That wait is no failure and is not shown as one, and it is over as soon as the person does
// something in the page or looks at it again (`wake`); so is the wait of a page whose place a newer one took (CLOSE_REPLACED).
// A page in front waits a fifth as long as a hidden one, and one where somebody waits for an answer has no turn to wait for.
//
// Agents (README "Agents and runs", "Replies"). Nothing about Agents delays or breaks the connection: its critical
// path (above) and the moment it goes live are batch 1's. What was streamed of a reply before a connection stays in sight
// until the service, which tells every page that comes what is written so far, has replaced it.
// Once live it loads, in the background and each on its own: my Agents (then
// single Agents after `agent` pushes, and the proposal cards still open — on a reconnect all of them, since `agent`
// pushes are not replayed either), one snapshot of recent runs (GET /api/runs/latest), and on the first connection that
// manages it the site's models. The snapshot is tried once more on failure, then stale replies are shown as unknown.
// A failure there is isolated: what it was to load is loaded again by the next connection. These answers arrive while
// pushes are applied live, so they are applied by the rules that make a late answer harmless (model.js `applyRun`).
// `principal`, `run`, `delta` and `whisper` pushes are applied as they come.
//
// The snapshot refreshes Agent conversations and groups with replies held across a reconnect. A chat opened
// outside that snapshot gets its own read, as do individual changes while live.
import { defaultTimers } from "../timers.js";
import { heardSite } from "../shell/webPush.js";
import { buildTooOld, reloadForBuild } from "../staleBuild.js";
import * as routes from "../api/routes.js";
import { openSocket } from "../api/socket.js";
import { createOrder, holdAgent, holdAgentGone, holdAgentList, failedAgentList, holdNames, lookKey, nameKey, everyoneIn } from "./order.js";
import {
  applyCatchup,
  applyConversation,
  applyDelta,
  applyGone,
  applyTakenOut,
  applyGroupRun,
  applyGroupRuns,
  applyMessage,
  applyMessageUpdate,
  applyModels,
  applyPrincipals,
  applyRemark,
  applyRemoved,
  applyRun,
  applyAgentContacts,
  holdsGroupRuns,
  holdsLiveErrandCard,
  applySocial,
  applySync,
  applyWhisper,
  applyMemoryNews, applyWaiting, applyTimers, applyAllTimers,
  awaitsAnswer,
  behindSync,
  clearStreams,
  heldIds,
  markGroupRunsUnknown,
  markRunUnknown,
  openAcks,
  openProposals,
  positionsOf,
  setAvatarVersion,
  setLookRevision,
  setPeerRead,
  setPrincipalHandle,
  setPrincipalName,
  setRead,
  setSiteLimits,
  stayOf,
  unknownMembers,
} from "./model.js";

export const BACKOFF_MIN_MS = 1000;
export const BACKOFF_MAX_MS = 30_000;
/** A connection that stayed up this long resets the backoff. */
export const STABLE_MS = 30_000;
/** At most this many conversation ids per catch-up request (service: CATCHUP_MAX_POSITIONS). */
export const CATCHUP_MAX_POSITIONS = 500;
/** Close code: the session ended. Sign in again; never reconnect. */
export const CLOSE_SESSION_ENDED = 4001;
/** Close code: a newer socket of mine (another tab) took this one's place; at most 5 are allowed. */
export const CLOSE_REPLACED = 4002;
/** After CLOSE_REPLACED wait this long (plus up to REPLACED_JITTER_MS) so tabs do not keep displacing each other. */
export const REPLACED_DELAY_MS = 60_000;
export const REPLACED_JITTER_MS = 30_000;
/** Close code: the service stops, to be started again. The reason is over how many ms the pages are to spread their return. */
export const CLOSE_RESTARTING = 1012;
/** Nobody is back before this: the service has to start again first. */
export const RETURN_MIN_MS = 1000;
/** No goodbye makes a page wait longer than this (plus RETURN_MIN_MS). */
export const RETURN_SPREAD_MAX_MS = 60_000;
/** A page in front takes its turn within this part of the width: somebody may be looking, and on a phone the service takes them for gone meanwhile. */
export const RETURN_IN_FRONT = 1 / 5;
/** At most this many `GET .../run` requests of one connection in flight at once. */
export const RUN_FETCHES = 3;
/** A run that could not be fetched is tried once more after this long. */
export const RUN_RETRY_MS = 3000;

/** conversation id → its lastSeq, for the conversations held. */
function lastSeqsOf(model) {
  return new Map(Object.values(model.conversations).map((c) => [c.id, c.lastSeq]));
}

/** Delay before reconnect attempt `attempt` (0-based): between 1 s and 30 s, doubling, with jitter. */
export function backoffDelay(attempt, random = Math.random) {
  const base = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** (attempt + 1));
  return Math.round(base / 2 + (random() * base) / 2);
}

/** This page's turn after a goodbye: somewhere in the width its `reason` names (in the first part of it: `inFront`); null when it names none. */
export function returnDelay(reason, inFront, random = Math.random) {
  if (!/^\d{1,9}$/.test(reason ?? "")) return null;
  return Math.round(RETURN_MIN_MS + random() * Math.min(Number(reason), RETURN_SPREAD_MAX_MS) * (inFront ? RETURN_IN_FRONT : 1));
}

/** The real transport: the service's routes and a ticketed WebSocket on the page's origin. */
export function httpTransport({ timers, WebSocketImpl } = {}) {
  return {
    connect: ({ onEvent, onClose }) =>
      openSocket({ requestTicket: routes.requestWsTicket, urlFor: routes.socketUrl, WebSocketImpl, timers, onEvent, onClose }),
    getSync: routes.getSync,
    catchUp: routes.catchUp,
    getConversation: routes.getConversation,
    getSocial: routes.getSocial,
    listAgentContacts: routes.listAgentContacts,
    listAgents: routes.listAgents,
    getAgent: routes.getAgent,
    getMessage: routes.getMessage,
    getRuns: routes.getRuns,
    getRun: routes.getRun,
    getGroupRuns: routes.getGroupRuns,
    getModels: routes.getModels,
    getSite: routes.getSite,
  };
}

// ───────── the site's limits (several attachments in one message, design 2026-12-01 §3)
//
// `GET /api/site` says how many files one message may carry (`attachmentsPerMessage`: 10, or 1 where the operator turned albums off). It
// is asked on every connection, the first and each reconnect, beside the connection's own work and never holding it up: turning the
// switch on (or off, or a rollback) restarts the service, which closes every socket, so every tab reads it again. Held in
// `model.site`. It is 1 from the moment a connection STARTS (a 10 of the connection before never outlives it: after a rollback that
// connection's service may say 1, or nothing), and becomes 10 only on THAT connection's answer of exactly 10; any other answer
// (2-9, 0, 11, none, garbage), a failed ask or one still pending leave it 1.

/** The most files one message may carry here now (`model.site`), 1 until the site has said otherwise. */
export const attachmentsPerMessage = (model) => model?.site?.attachmentsPerMessage ?? 1;

/** A failed reply that offers no 重试: its owner has to change something first (its model, its provider), and no push of the run says when they did. */
const stuck = (run) => run?.status === "failed" && !run.retryable;

const isSignedOut = (err) => err?.status === 401 || err?.code === CLOSE_SESSION_ENDED;

function safeClose(socket) {
  try {
    socket?.close();
  } catch {
    /* already closed */
  }
}

/**
 * Starts keeping the model in step with the service. Returns a handle:
 * `stop()` (closes the socket, cancels timers; late answers are ignored), `pause()` / `resume()` (the iOS shell's
 * `haiyo:pause` / `haiyo:resume`: let the socket go quietly, and come back through the ordinary reconnect procedure below;
 * `paused: true` in the options starts without connecting, for a page that loads in the background), `wake()` (the person did something in
 * the page: a wait for its turn is over), `drop()` (the browser says the network is gone) and `request({sync, social,
 * conversation, agents, agent, openRun, run, groupRuns})` (ask for fresh state after an action). `inFront()`: whether the page is on the
 * screen. `order`: the order of answers about records, shared with the actions (data/order.js): the Agents' records it reads, and what anybody
 * is called, are held only when no later answer is, and a push of a look or a name is the latest word.
 *
 * @param transport {connect({onEvent, onClose}) → Promise<{close()}>, getSync(heldIds), catchUp(positions),
 *   getConversation(id), getSocial(), listAgents(), getAgent(id), getMessage(conversationId, seq),
 *   getRuns(), getRun(conversationId), getGroupRuns(conversationId), getModels()}
 */
export function start(
  transport,
  {
    getModel,
    setModel,
    timers = defaultTimers,
    now = () => Date.now(),
    random = Math.random,
    inFront = () => true,
    onSignedOut = () => {},
    onStatus = () => {},
    paused: startPaused = false,
    accountId = null,
    onAccountChanged = () => {},
    order = createOrder(),
    // What each connection's site answer is handed to besides the limits below: the build floor (src/staleBuild.js) — a tab older than
    // the service's `minWebBuild` reloads itself, at load and at every reconnect — and the key this browser's notifications are registered
    // with, for the same reason: a tab stays open for weeks.
    onSite = (res) => {
      if (buildTooOld(res)) reloadForBuild();
      heardSite(res);
    },
  },
) {
  let alive = true;
  /** The page is in the background (the shell's pause): no socket, no attempt planned, until `resume()`. */
  let paused = startPaused;
  /** Incremented per connection; an async step whose connection is no longer current does nothing. */
  let conn = 0;
  let socket = null;
  let retryTimer = null;
  /** The attempt planned is this page's turn (`fail`), not a try after a failure. */
  let returning = false;
  let attempt = 0;
  let liveSince = null;
  let buffering = true;
  let buffer = [];
  /**
   * Each held conversation's lastSeq when buffering began: a buffered push may be older than the snapshot or catch-up
   * applied before it, and a run it names may have its reply in that snapshot already (`applyRun`'s `since`).
   */
  let floors = new Map();
  let working = false;
  let need = freshNeeds();
  let status = null;
  /** The Agent work of the current connection (`freshAgentNeeds`), and its background loaders (`lanes`). */
  let agentNeed = freshAgentNeeds();
  let lanes = null;
  /** The site's models were loaded since start(). */
  let modelsLoaded = false;
  /** Pending retries of a failed run fetch. */
  const runRetries = new Set();

  function freshNeeds() {
    return { catchup: new Set(), sync: false, convs: new Set(), social: false };
  }
  function freshAgentNeeds() {
    return {
      // My Agents: the whole list, single Agents (by id), and the open proposal cards of an Agent (by Agent id). `polls`: the messages of a
      // conversation to read again, its polls and the acknowledgements still open.
      agents: false,
      agentIds: new Set(),
      cards: new Set(),
      polls: new Map(),
      // Until the snapshot arrives, remember which chats opened while waiting. Only those
      // need a single read if they fall outside the service's window.
      batch: new Map(),
      // Agent chats the last snapshot left out (older than its window): each gets its own read the first time it is opened.
      omitted: new Set(),
      cardsAll: false,
      runs: new Set(),
      runTries: new Map(),
      groupRuns: new Set(),
      groupRunsFetching: new Set(),
      groupRunTries: new Map(),
      models: false,
    };
  }
  const hasNeeds = () => need.catchup.size > 0 || need.sync || need.convs.size > 0 || need.social;
  const setStatus = (s) => {
    if (s === status) return;
    status = s;
    onStatus(s);
  };

  /** `back`: a return that is no failed connection and is not shown as one: from the background (the shell's resume), or one that waited its turn (`fail`). */
  async function connect(back = false) {
    retryTimer = null;
    returning = false;
    if (!alive || paused) return;
    const my = ++conn;
    working = false;
    buffering = true;
    buffer = [];
    floors = lastSeqsOf(getModel());
    need = freshNeeds();
    const fresh = !getModel().synced;
    // Sync and social are refetched every time (their pushes are not replayed).
    need.sync = true;
    need.social = true;
    // Nor are `agent` and `run`: once live, the Agents, every run and (on a reconnect) the open cards are fetched again.
    // (Of a reply being written now the service tells all that is written so far; until then what stands there stays.)
    clearRunRetries();
    agentNeed = freshAgentNeeds();
    agentNeed.agents = true;
    agentNeed.cardsAll = !fresh;
    // (Asked before anything is caught up: a later answer of the same Agent's would hide that these were still open.)
    for (const [id, list] of Object.entries(getModel().messages)) {
      const acks = openAcks(list);
      if (acks.length > 0) agentNeed.polls.set(id, new Set(acks));
    }
    agentNeed.models = !modelsLoaded;
    lanes = { conn: my, live: false, agents: false, runs: 0, models: false };
    // (A new connection: how many files a message may carry is 1 until this connection's own answer — "the site's limits" above.)
    setModel(setSiteLimits(clearStreams(getModel())));
    setStatus(fresh || back === true ? "connecting" : "reconnecting");
    let s;
    try {
      s = await transport.connect({
        onEvent: (event) => {
          if (my === conn) onEvent(event);
        },
        onClose: (code, reason) => {
          if (my === conn) onSocketClose(code, reason);
        },
      });
    } catch (err) {
      if (my !== conn || !alive) return;
      if (isSignedOut(err)) signedOut();
      else retry();
      return;
    }
    if (my !== conn || !alive) {
      safeClose(s);
      return;
    }
    socket = s;
    readSite(my);
    await work();
  }

  /** `GET /api/site` for connection `my` (see "the site's limits" above): its answer is held unless a newer connection began meanwhile. */
  async function readSite(my) {
    if (typeof transport.getSite !== "function") return;
    try {
      const res = await transport.getSite();
      if (my !== conn || !alive) return;
      const next = setSiteLimits(getModel(), res);
      if (next !== getModel()) setModel(next);
      onSite(res);
    } catch {
      // (The route needs no session: a failure here is the network's or the service's. It stays 1, as this connection began; the next connection asks.)
    }
  }

  /** Runs the repairs that are needed, then applies the buffered pushes; repeats until nothing is left. */
  async function work() {
    if (working || !alive || !socket) return;
    const my = conn;
    working = true;
    if (!buffering) floors = lastSeqsOf(getModel());
    buffering = true;
    try {
      for (;;) {
        if (my !== conn) return;
        if (need.catchup.size > 0) {
          const ids = [...need.catchup];
          need.catchup.clear();
          await catchUp(my, ids);
        } else if (need.sync) await sync(my);
        else if (need.convs.size > 0) await refreshConversation(my);
        else if (need.social) await social(my);
        else if (buffer.length > 0) flush();
        else break;
      }
      buffering = false;
      if (liveSince === null) liveSince = now();
      setStatus("live");
      if (lanes?.conn === my && !lanes.live) {
        lanes.live = true;
        if (agentNeed.batch.size) refreshBatch(lanes);
      }
      pumpAgents();
    } catch (err) {
      if (my !== conn || !alive) return;
      if (isSignedOut(err)) signedOut();
      else fail();
    } finally {
      if (my === conn) working = false;
    }
  }

  async function catchUp(my, ids) {
    for (let i = 0; i < ids.length; i += CATCHUP_MAX_POSITIONS) {
      let chunk = ids.slice(i, i + CATCHUP_MAX_POSITIONS);
      for (;;) {
        const positions = positionsOf(getModel(), chunk);
        if (Object.keys(positions).length === 0) break;
        const res = await transport.catchUp(positions);
        if (my !== conn) return;
        const before = getModel();
        const after = applyCatchup(before, res).state;
        setModel(after);
        askWhereCleared(before);
        // Catch-up jumped into a later stay while keeping the conversation: ask for a full sync so
        // `applySync` sees the higher `joinedSeq` and clears the earlier stay's drafts and failed sends.
        if (after.stays !== before.stays && Object.keys(positions).some((id) => after.conversations[id] && stayOf(after, id) !== stayOf(before, id))) {
          need.sync = true;
        }
        if (!res.more || !res.messages?.length) break; // `more` always comes with progress; never spin without it
        chunk = chunk.filter((id) => getModel().conversations[id]);
      }
    }
  }

  /** `GET /api/sync`; null when there is nothing to apply: this connection is over, or the answer is another account's. */
  async function snapshot(my) {
    need.sync = false;
    need.convs.clear(); // a full sync refreshes every conversation
    const res = await transport.getSync(heldIds(getModel()));
    if (my !== conn) return null;
    // Another account than this layer runs for (a tab that reconnects after someone else signed in in this browser): nothing of it
    // is applied here. The engine stops, and the sign-in gate gives that account a layer of its own (AuthRoot `confirm`).
    if (accountId !== null && res?.me?.id && res.me.id !== accountId) {
      accountChanged(res.me);
      return null;
    }
    return res;
  }

  async function sync(my) {
    let ticket = order.send();
    let res = await snapshot(my);
    const behind = res ? behindSync(getModel(), res) : [];
    if (behind.length > 0) {
      await catchUp(my, behind);
      if (my !== conn) return;
      // What was caught up is newer than that snapshot: its members, markers and numbers would undo some of it.
      ticket = order.send();
      res = await snapshot(my);
    }
    if (!res) return;
    const before = getModel();
    // (A rename pushed while the snapshot was on its way is newer than it.)
    setModel(holdNames(order, before, applySync(before, res), [res.me, ...res.principals], ticket));
    askWhereCleared(before);
    // Agent conversations: the run of each new one (of every one, the first time on this connection), the Agent of
    // one not known yet (made in another tab), and on a reconnect the cards still open.
    // (Only noted here; they are loaded once the connection is live, see `pumpAgents`.)
    const after = getModel();
    if (after.agentListFailed) agentNeed.agents = true;
    for (const conv of Object.values(after.conversations)) {
      // Poll answers never advance a conversation's sequence. Even a closed
      // card outside the sync window can have changed when a voter left.
      if (agentNeed.cardsAll) {
        const held = [...(after.messages[conv.id] ?? []), ...(after.windows[conv.id]?.messages ?? [])];
        const polls = new Set([...(agentNeed.polls.get(conv.id) ?? []), ...held.filter(m => m.card?.mode).map(m => m.seq)]);
        if (polls.size) agentNeed.polls.set(conv.id, polls);
      }
      if (conv.type !== "agent") continue;
      if (!lanes.live) agentNeed.batch.set(conv.id, false);
      else if (!before.conversations[conv.id]) agentNeed.runs.add(conv.id);
      if (conv.agentId && agentNeed.cardsAll) agentNeed.cards.add(conv.agentId);
      if (conv.agentId && !after.agents[conv.agentId]) agentNeed.agents = true;
    }
    if (!lanes.live) for (const id of Object.keys(after.groupRuns)) agentNeed.batch.set(id, false);
    // A reconnect: what the notes and the timers went through meanwhile was told to nobody here.
    if (agentNeed.cardsAll) setModel(applyAllTimers(applyMemoryNews(getModel())));
    agentNeed.cardsAll = false;
  }

  /**
   * Refetches one held conversation (`GET /api/conversations/:id`: its /api/sync entry). 404: not a member
   * now — drop it (a `gone` follows). Any other error falls back to a full sync, and so does a member
   * nobody has named yet (the full sync lists principals).
   */
  async function refreshConversation(my) {
    const [id] = need.convs;
    need.convs.delete(id);
    if (!getModel().conversations[id]) return; // dropped meanwhile
    let entry;
    try {
      entry = await transport.getConversation(id);
    } catch (err) {
      if (my !== conn) return;
      if (isSignedOut(err)) throw err;
      if (err?.status === 404) setModel(applyGone(getModel(), id));
      else need.sync = true;
      return;
    }
    if (my !== conn) return;
    if (entry?.id !== id) {
      need.sync = true;
      return;
    }
    // A later stay needs its own window, even if the departure and the next invitation both
    // happened while this device was away. Do not display the old messages under the new seat.
    if (entry.joinedSeq > getModel().conversations[id]?.joinedSeq) {
      setModel(applyGone(getModel(), id));
      need.sync = true;
      return;
    }
    const before = getModel();
    setModel(applyConversation(before, entry));
    askWhereCleared(before);
    if (unknownMembers(getModel(), id).length > 0) need.sync = true;
    // Errands (integration part 2, seam 4): a conversation announced changed that holds an errand card still offering something has its
    // cards fetched again (the card itself may not have been pushed: a state change announces the conversation). Nothing for any other.
    const agentId = getModel().conversations[id]?.agentId;
    if (agentId && holdsLiveErrandCard(getModel(), id)) agentNeed.cards.add(agentId);
  }

  async function social(my) {
    need.social = false;
    const ticket = order.send();
    const res = await transport.getSocial();
    if (my !== conn) return;
    setModel(holdNames(order, getModel(), applySocial(getModel(), res), everyoneIn(res), ticket));
    // Agent social: the people I let in or waited on, and the requests waiting on my Agents, change with the same push. Only while the
    // site's switch is on (no route of it is called otherwise); a failure leaves what is held, a 401 ends the session.
    if (getModel().socialOn && typeof transport.listAgentContacts === "function") {
      const asked = order.send();
      try {
        const contacts = await transport.listAgentContacts();
        if (my !== conn) return;
        setModel({ ...holdNames(order, getModel(), applyAgentContacts(getModel(), contacts), everyoneIn(contacts), asked), agentContactsFailed: false });
      } catch (err) {
        if (isSignedOut(err)) throw err;
        // (Said, so that a list waiting on them can stop waiting and offer to read them again: `actions.refreshSocial`.)
        if (my === conn) setModel({ ...getModel(), agentContactsFailed: true });
      }
    }
  }

  // ───────── Agent work, in the background once the connection is live (see the header)

  /**
   * Starts the loaders that have work and are idle: one for my Agents and their cards, up to RUN_FETCHES for runs, one
   * for the site's models. Nothing before the connection first went live.
   */
  function pumpAgents() {
    const lane = lanes;
    if (!alive || !lane || !lane.live || lane.conn !== conn) return;
    const n = agentNeed;
    if (!lane.agents && (n.agents || n.agentIds.size > 0 || n.cards.size > 0 || n.polls.size > 0)) agentLane(lane);
    // (A group already being fetched is not asked again meanwhile: its answer is on its way.)
    for (const id of n.groupRuns) if (n.groupRunsFetching.has(id)) n.groupRuns.delete(id);
    while (lane.runs < RUN_FETCHES && (n.runs.size > 0 || n.groupRuns.size > 0)) runLane(lane);
    if (!lane.models && n.models) modelsLane(lane);
  }

  /** A 401 in a loader ends the session; any other failure stays in that loader. */
  function laneFailed(lane, err) {
    if (lane.conn === conn && alive && isSignedOut(err)) signedOut();
  }

  async function agentLane(lane) {
    lane.agents = true;
    const my = lane.conn;
    try {
      for (;;) {
        if (my !== conn) return;
        if (agentNeed.polls.size > 0) {
          const [[id, seqs]] = agentNeed.polls;
          agentNeed.polls.delete(id);
          await refreshMessages(my, id, seqs, true);
        } else if (agentNeed.agents) await agents(my);
        else if (agentNeed.agentIds.size > 0) await refreshAgent(my);
        else if (agentNeed.cards.size > 0) await refreshCards(my);
        else return;
      }
    } catch (err) {
      // The list could not be loaded: the next connection loads it again (single Agents and cards asked for meanwhile
      // wait for the next push or request that wakes this loader).
      laneFailed(lane, err);
    } finally {
      lane.agents = false;
    }
  }

  function askForChat(id) {
    const type = getModel().conversations[id]?.type;
    if (type === "agent") agentNeed.runs.add(id);
    else if (holdsGroupRuns(type)) agentNeed.groupRuns.add(id);
  }

  /** Where I cleared a chat on another device of mine, as what was just applied to `before` says: which replies there are still to be told of, the service says anew. */
  function askWhereCleared(before) {
    for (const conv of Object.values(getModel().conversations)) {
      const held = before.conversations[conv.id];
      if (held && (held.clearedSeq !== conv.clearedSeq || held.clearedAt !== conv.clearedAt)) askForChat(conv.id);
    }
  }

  // The pushes of a break are not replayed. Retry the whole read together so even a failure
  // cannot turn an open into one request per conversation.
  async function refreshBatch(lane, retry = false) {
    const { batch } = agentNeed;
    let answers;
    try {
      answers = (await transport.getRuns()).conversations;
    } catch (err) {
      if (lane.conn !== conn || !alive) return;
      if (isSignedOut(err)) return laneFailed(lane, err);
      if (!retry) return retryLater(lane.conn, () => refreshBatch(lane, true), RUN_RETRY_MS);
    }
    if (lane.conn !== conn || !alive) return;
    let model = getModel();
    for (const [id, opened] of batch) {
      const answer = answers?.[id];
      if (answer) model = applyRunAnswer(model, id, answer);
      else if (opened && answers) askForChat(id);
      else {
        if (answers && model.conversations[id]?.type === "agent") agentNeed.omitted.add(id);
        if (holdsGroupRuns(model.conversations[id]?.type)) model = markGroupRunsUnknown(model, id, { joinedOnly: true });
        else if (model.runs[id]?.joined) model = markRunUnknown(model, id);
      }
    }
    batch.clear();
    if (model !== getModel()) setModel(model);
    pumpAgents();
  }

  function applyRunAnswer(model, id, answer) {
    if (holdsGroupRuns(model.conversations[id]?.type)) return applyGroupRuns(model, id, answer);
    if (model.conversations[id]?.type !== "agent" || answer?.run === undefined) return model;
    return applyRun(model, id, answer.run, { ordered: false, activity: answer.activity, after: answer.after });
  }

  /** One fetch: an Agent conversation's run first, else a group's Agent replies. */
  async function runLane(lane) {
    const n = agentNeed;
    const group = n.runs.size === 0;
    const [id] = group ? n.groupRuns : n.runs;
    (group ? n.groupRuns : n.runs).delete(id);
    if (group) n.groupRunsFetching.add(id);
    lane.runs += 1;
    try {
      await (group ? refreshGroupRuns(lane.conn, id) : refreshRun(lane.conn, id));
    } catch (err) {
      laneFailed(lane, err);
    } finally {
      if (group) n.groupRunsFetching.delete(id);
      lane.runs -= 1;
      pumpAgents();
    }
  }

  async function modelsLane(lane) {
    lane.models = true;
    agentNeed.models = false;
    try {
      const res = await transport.getModels();
      if (lane.conn !== conn) return;
      setModel(applyModels(getModel(), res));
      modelsLoaded = true;
    } catch (err) {
      // The list stays as it is; the next connection (and Settings, the Agent form) ask again.
      laneFailed(lane, err);
    } finally {
      lane.models = false;
    }
  }

  /** `GET /api/agents`: the whole list. A single Agent asked for while it is on its way is fetched after it. */
  async function agents(my) {
    agentNeed.agents = false;
    agentNeed.agentIds.clear();
    const ticket = order.send();
    try {
      const res = await transport.listAgents();
      if (my === conn) setModel(holdAgentList(order, getModel(), res?.agents, ticket));
    } catch (err) {
      if (my === conn && !isSignedOut(err)) setModel(failedAgentList(order, getModel(), ticket));
      throw err;
    }
  }

  /** One Agent after an `agent` push. 404: not mine any more (dropped); another failure: the whole list instead. */
  async function refreshAgent(my) {
    const [id] = agentNeed.agentIds;
    agentNeed.agentIds.delete(id);
    const ticket = order.send();
    let agent;
    try {
      agent = await transport.getAgent(id);
    } catch (err) {
      if (my !== conn) return;
      if (isSignedOut(err)) throw err;
      if (err?.status === 404) setModel(holdAgentGone(order, getModel(), id, ticket));
      else agentNeed.agents = true;
      return;
    }
    if (my !== conn) return;
    const before = getModel().agents[id];
    const next = holdAgent(order, getModel(), agent, ticket);
    // (A later answer about it is held already: this one says nothing new.)
    if (next === getModel()) return;
    setModel(next);
    // Its model became usable or unusable (a provider edit, say): whether its failed replies can be tried again changed
    // with it, so the runs held for it — its own conversation's and its lines in groups — are asked for again. So is one that
    // offers no 重试, whatever changed: another model, or another interface of the same one, may be what it waited for.
    const turned = Boolean(before) && before.modelUsable !== agent?.modelUsable;
    const model = getModel();
    if (typeof agent?.conversationId === "string" && (turned || stuck(model.runs[agent.conversationId]))) agentNeed.runs.add(agent.conversationId);
    for (const [groupId, slots] of Object.entries(model.groupRuns)) if (slots && id in slots && (turned || stuck(slots[id].run))) agentNeed.groupRuns.add(groupId);
    pumpAgents();
  }

  /**
   * The proposal cards of an Agent that are still open (`GET /api/conversations/:id/messages/:seq` each): one may have
   * been confirmed, discarded, superseded or gone stale. Cards in another state cannot change any more. A card that
   * cannot be fetched now keeps what it shows (confirming or discarding it fetches it again).
   */
  async function refreshCards(my) {
    const [agentId] = agentNeed.cards;
    agentNeed.cards.delete(agentId);
    const { conversationId, seqs } = openProposals(getModel(), agentId);
    await refreshMessages(my, conversationId, seqs);
  }

  /** Whether the service is to be asked how much is unread there (model.js `countUnread`: only once it has my marker); noted among the needs. */
  function needsCount(id) {
    const conv = getModel().conversations[id];
    const asked = conv?.recount === true && conv.readSeq <= conv.serverReadSeq;
    if (asked) need.convs.add(id);
    return asked;
  }

  async function refreshMessages(my, conversationId, seqs, polls = false) {
    for (const seq of seqs) {
      if (!getModel().conversations[conversationId]) return;
      const ticket = order.send();
      let res;
      try {
        res = await transport.getMessage(conversationId, seq);
      } catch (err) {
        if (my !== conn) return;
        if (isSignedOut(err)) throw err;
        // Only this conversation's remaining polls have to wait. Other groups can refresh now.
        if (polls && (!err?.status || err.status === 429 || err.status >= 500)) {
          retryLater(my, () => agentNeed.polls.set(conversationId, seqs), err?.status === 429 ? 60_000 : RUN_RETRY_MS);
          return;
        }
        if (polls) seqs.delete(seq);
        continue;
      }
      if (my !== conn) return;
      if (polls) seqs.delete(seq);
      if (res?.message?.conversationId === conversationId) {
        setModel(holdNames(order, getModel(), applyMessageUpdate(applyPrincipals(getModel(), res.principals), res.message), res.principals, ticket));
      }
      if (needsCount(conversationId)) work();
    }
  }

  /**
   * The latest run of an Agent conversation (`GET /api/conversations/:id/run`), an answer that may be older than the
   * pushes applied meanwhile (`applyRun`, not ordered) — with `activity` image while that reply draws. 404: not a member now (the
   * conversation is checked). Another failure: tried once more after RUN_RETRY_MS; failing again, a run held as queued or running is
   * shown as unknown.
   */
  async function refreshRun(my, id) {
    if (!getModel().conversations[id]) return;
    let res;
    try {
      res = await transport.getRun(id);
    } catch (err) {
      if (my !== conn) return;
      if (isSignedOut(err)) throw err;
      if (err?.status === 404) {
        need.convs.add(id);
        work();
        return;
      }
      const tries = (agentNeed.runTries.get(id) ?? 0) + 1;
      agentNeed.runTries.set(id, tries);
      if (tries < 2) retryRunLater(my, id);
      else setModel(markRunUnknown(getModel(), id));
      return;
    }
    if (my !== conn) return;
    agentNeed.runTries.delete(id);
    setModel(applyRunAnswer(getModel(), id, res));
  }

  function retryRunLater(my, id, group = false) {
    retryLater(my, () => (group ? agentNeed.groupRuns : agentNeed.runs).add(id), RUN_RETRY_MS);
  }

  function retryLater(my, enqueue, delay) {
    const timer = timers.setTimeout(() => {
      runRetries.delete(timer);
      if (my !== conn || !alive) return;
      enqueue();
      pumpAgents();
    }, delay);
    runRetries.add(timer);
  }

  /**
   * A group's Agent replies (`GET /api/conversations/:id/runs`), an answer applied by the rules that make a late one
   * harmless (`applyGroupRuns`). 404: not a member now (the conversation is checked). Another failure: tried once more
   * after RUN_RETRY_MS; failing again, its replies held as being written are shown as unknown.
   */
  async function refreshGroupRuns(my, id) {
    if (!holdsGroupRuns(getModel().conversations[id]?.type)) return;
    let res;
    try {
      res = await transport.getGroupRuns(id);
    } catch (err) {
      if (my !== conn) return;
      if (isSignedOut(err)) throw err;
      if (err?.status === 404) {
        need.convs.add(id);
        work();
        return;
      }
      const tries = (agentNeed.groupRunTries.get(id) ?? 0) + 1;
      agentNeed.groupRunTries.set(id, tries);
      if (tries < 2) retryRunLater(my, id, true);
      else setModel(markGroupRunsUnknown(getModel(), id));
      return;
    }
    if (my !== conn) return;
    agentNeed.groupRunTries.delete(id);
    setModel(applyRunAnswer(getModel(), id, res));
  }

  function clearRunRetries() {
    for (const timer of runRetries) timers.clearTimeout(timer);
    runRetries.clear();
  }

  function flush() {
    const events = buffer;
    buffer = [];
    for (const event of events) handle(event, floors);
  }

  function onEvent(event) {
    if (buffering) {
      buffer.push(event);
      return;
    }
    handle(event);
    if (hasNeeds()) work();
    pumpAgents();
  }

  /** Applies one push; `buffered`: the floors of the buffering it waited through (see `floors`), else null. */
  function handle(event, buffered = null) {
    // A review wrote, or one of its changes was undone or decided: an open memory page reads its room again.
    if (event.type === "message" && event.message?.system?.event === "memory_changed") setModel(applyMemoryNews(getModel()));
    const model = getModel();
    switch (event.type) {
      case "message": {
        const message = event.message;
        if (!message || typeof message.conversationId !== "string" || !Number.isSafeInteger(message.seq)) return;
        // A card can change while a later reply is streaming. Only replace copies already held.
        if (event.cardUpdate) {
          const next = applyMessageUpdate(model, message);
          if (next !== model) setModel(next);
          return;
        }
        const r = applyMessage(model, message);
        if (r.state !== model) setModel(r.state);
        needsCount(message.conversationId);
        if (r.unknown) need.sync = true; // I was just added
        else if (r.gap) need.catchup.add(r.gap.conversationId);
        else if (message.senderId && !(message.senderId in r.state.principals)) need.convs.add(message.conversationId);
        // A question's opening came before S's word on its errand (an errand to a person): S is fetched now, the card waits for it.
        else if (r.state.questions?.[message.conversationId]?.awaiting && r.state.questions[message.conversationId] !== model.questions?.[message.conversationId]) need.convs.add(message.conversationId);
        return;
      }
      case "conversation":
        if (model.conversations[event.id]) {
          need.convs.add(event.id);
          // (Its members changed: an Agent taken out ends its timers there at that moment — the lines read them again.)
          setModel(applyTimers(model, event.id));
        } else need.sync = true; // added (again)
        return;
      case "gone":
        setModel(applyTakenOut(applyGone(model, event.id), event.id, event.takenOut));
        need.catchup.delete(event.id);
        need.convs.delete(event.id);
        agentNeed.batch.delete(event.id);
        agentNeed.runs.delete(event.id);
        agentNeed.groupRuns.delete(event.id);
        return;
      case "social":
        need.social = true;
        return;
      case "read": {
        if (!Number.isSafeInteger(event.seq)) return;
        const mine = event.principalId === model.me?.id;
        const next = mine ? setRead(model, event.conversationId, event.seq) : setPeerRead(model, event.conversationId, event.seq);
        if (next !== model) setModel(next);
        needsCount(event.conversationId);
        return;
      }
      case "agent":
        // One of my Agents changed, or one of its proposals was made, confirmed or discarded.
        if (typeof event.id !== "string") return;
        agentNeed.agentIds.add(event.id);
        agentNeed.cards.add(event.id);
        return;
      case "principal": {
        // Its avatar, its name or its handle changed (an owner's new handle also changes their Agents' full ones), or an Agent's look (形象): the
        // revision this reader may see now, 0 for none (an open viewer of it closes).
        if (typeof event.id === "string") order.word(lookKey(event.id));
        if (typeof event.id === "string" && typeof event.displayName === "string") order.word(nameKey(event.id));
        const called = setPrincipalName(setPrincipalHandle(model, event.id, event.handle), event.id, event.displayName);
        setModel(setLookRevision(setAvatarVersion(called, event.id, event.avatarVersion), event.id, event.lookRevision));
        return;
      }
      case "removed":
        setModel(applyRemoved(model, event.conversationId, event.seq, event.recalled === true, Array.isArray(event.files) ? event.files : null));
        if (!event.files) needsCount(event.conversationId);
        return;
      case "remark":
        // My own 备注名 for someone, changed on another device of mine (or this one): as it is now, wherever they are held. Only my own
        // sockets are ever told one (the service's `pushRemark`).
        if (typeof event.id === "string") order.word(nameKey(event.id));
        setModel(applyRemark(model, event.id, event.remark));
        return;
      case "run": {
        if (typeof event.conversationId !== "string") return;
        // A conversation not held when buffering began has no floor: anything of the Agent held counts (no bubble).
        // (A reply being written in an Agent's own conversation says itself which seq it comes after.)
        const since = Number.isSafeInteger(event.after) ? event.after : buffered ? buffered.get(event.conversationId) ?? 0 : undefined;
        // A group's: one Agent's reply, the owner's run or anyone else's state (only that is read of it).
        if (holdsGroupRuns(model.conversations[event.conversationId]?.type)) {
          setModel(applyGroupRun(model, event.conversationId, event.agentId, event, { since }));
          return;
        }
        if (!event.run) return;
        // (`activity`: what its tool is doing now, while it runs tools; only a kind — and, drawing, how far its vendor says it is.)
        setModel(applyRun(model, event.conversationId, event.run, { since, after: event.after, activity: event.activity, progress: event.progress, gistAt: event.gistAt }));
        return;
      }
      case "delta":
        setModel(applyDelta(model, event));
        return;
      case "whisper":
        // A whisper of mine made, answered or expired (one of a conversation not held is left to the sync that brings it).
        setModel(applyWhisper(model, event.whisper));
        return;
      case "timers":
        // The timers of a conversation changed (set, moved on, stopped): read again where they are shown (pages/Timers.jsx).
        setModel(applyTimers(model, event.conversationId));
        return;
      case "memory":
        // Whom I let be told of something, or of which notes, changed: 关于我 is read again where it is open (pages/MemoryRoom.jsx).
        setModel(applyMemoryNews(model));
        return;
      case "waiting":
        // My external Agent's 留言 inbox changed (a 留言 left, expired or handled): counted, its list read again where it is open
        // (Agents.jsx WaitingList). Nothing of a 留言 comes with it.
        setModel(applyWaiting(model, event.agentId));
        return;
      default:
        return;
    }
  }

  function onSocketClose(code, reason) {
    socket = null;
    if (code === CLOSE_SESSION_ENDED) return signedOut();
    if (code === CLOSE_REPLACED) return fail(REPLACED_DELAY_MS + Math.round(random() * REPLACED_JITTER_MS), true);
    // (A page that has nothing to show yet, or where somebody waits for an answer, does not wait for its turn.)
    const waits = code === CLOSE_RESTARTING && getModel().synced && !awaitsAnswer(getModel());
    const turn = waits ? returnDelay(reason, inFront(), random) : null;
    fail(turn, turn !== null);
  }

  /**
   * Gives up this connection and schedules the next one (after `delay` ms, else the backoff). `turn`: the service said to come back then
   * (its goodbye), or another page of mine took this one's place: no failed connection, and not shown as one, the wait and the attempt
   * after it included.
   */
  function fail(delay = null, turn = false) {
    conn += 1;
    safeClose(socket);
    socket = null;
    retry(delay, turn);
  }

  function retry(delay = null, turn = false) {
    if (!alive || paused) return;
    if (liveSince !== null && now() - liveSince >= STABLE_MS) attempt = 0;
    liveSince = null;
    setStatus(turn ? "connecting" : "reconnecting");
    returning = turn;
    let wait = delay;
    if (wait === null) {
      wait = backoffDelay(attempt, random);
      attempt += 1;
    }
    retryTimer = timers.setTimeout(() => connect(turn), wait);
  }

  function clearConnection() {
    conn += 1;
    if (retryTimer !== null) timers.clearTimeout(retryTimer);
    retryTimer = null;
    returning = false;
    safeClose(socket);
    socket = null;
    buffer = [];
    need = freshNeeds();
    agentNeed = freshAgentNeeds();
    lanes = null;
    clearRunRetries();
    working = false;
  }

  function halt() {
    alive = false;
    clearConnection();
  }

  /** Lets the socket go and plans nothing: the same as `halt` except that `resume()` can start again. */
  function pause() {
    if (!alive || paused) return;
    paused = true;
    clearConnection();
    liveSince = null;
    setStatus("idle");
  }

  /** The ordinary reconnect (`connect`): sync, with what it does not reach caught up, then social. The back-off starts over. */
  function resume() {
    if (!alive || !paused) return;
    paused = false;
    attempt = 0;
    connect(true);
  }

  function signedOut() {
    if (!alive) return;
    halt();
    setStatus("signedOut");
    onSignedOut();
  }

  function accountChanged(me) {
    if (!alive) return;
    halt();
    onAccountChanged(me);
  }

  connect();

  /** The person did something in the page: a turn waited for is now. Nothing at any other time. */
  function wake() {
    if (!returning) return;
    timers.clearTimeout(retryTimer);
    connect(true);
  }

  return {
    pause,
    resume,
    wake,
    /** The browser says the network is gone: the socket is given up now, as if it had closed. */
    drop() {
      if (alive && !paused && socket !== null) fail();
    },
    stop() {
      if (!alive) return;
      halt();
      setStatus("idle");
    },
    /**
     * Asks for fresh state after an action; done right away when live, else on the next connection. `agents`: my
     * Agents again; `agent`: one Agent and its open proposal cards (as an `agent` push does); `run`: a conversation's
     * run and `groupRuns` a group's Agent replies. An `openRun` can use the connection's pending snapshot.
     */
    request({ sync = false, social = false, conversation = null, agents = false, agent = null, openRun = null, run = null, groupRuns = null, retryNow = false } = {}) {
      if (!alive) return;
      // 立即重试: the wait before the next attempt is over now (there is no socket and an attempt is only waiting for its back-off).
      if (retryNow && socket === null && retryTimer !== null) {
        timers.clearTimeout(retryTimer);
        retryTimer = null;
        connect(returning);
      }
      if (sync) need.sync = true;
      if (social) need.social = true;
      if (conversation) {
        if (getModel().conversations[conversation]) need.convs.add(conversation);
        else need.sync = true;
      }
      if (agents) agentNeed.agents = true;
      if (agent) {
        agentNeed.agentIds.add(agent);
        agentNeed.cards.add(agent);
      }
      if (openRun) {
        // A chat the snapshot answered is current by pushes: only one it left out, or a group (as before), is read on opening —
        // and one whose failure offers no 重试: its owner may be back from repairing the model, which no push of the run says.
        const held = getModel();
        if (agentNeed.batch.has(openRun)) agentNeed.batch.set(openRun, true);
        else if (held.conversations[openRun]?.type !== "agent" || agentNeed.omitted.delete(openRun) || stuck(held.runs[openRun])) askForChat(openRun);
      }
      if (run) agentNeed.runs.add(run);
      if (groupRuns) agentNeed.groupRuns.add(groupRuns);
      if (!buffering) work();
      pumpAgents();
    },
    /** Called when a request of the data layer got a 401. */
    signedOut,
  };
}
