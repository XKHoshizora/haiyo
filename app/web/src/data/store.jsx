import { defaultTimers } from "../timers.js";
import React, { createContext, useContext, useEffect, useMemo, useReducer, useState, useSyncExternalStore } from "react";
import * as routes from "../api/routes.js";
import { navAtStart } from "../state/location.js";
import { reducer } from "../state/reducer.js";
import { hasUnsentFiles } from "../state/selectors.js";
import { reloadWaitsFor } from "../reloadGuard.js";
import { createActions } from "./actions.js";
import { createOrder } from "./order.js";
import { forgetOthersUse } from "./othersUseCache.js";
import { initial, resetKeepingDrafts, restoreUnsent } from "./model.js";
import { createUnsentStore, defaultStorage } from "./unsent.js";
import { httpTransport, start as startSync } from "./sync.js";
import { deadlinesOf, toView } from "./viewmodel.js";

const Ctx = createContext(null);

// UI state (navigation, toast) kept by the reducer. The data layer's view model is merged over it.
export function emptyState(me = null) {
  return {
    nav: {
      section: "chat",
      convId: null,
      view: "chat",
      detailsOpen: false,
      contactId: null,
      addFriend: false,
      opening: null,
      /** A message to scroll to and highlight once it is shown: {convId, seq, n}. */
      focus: null,
      /** Words to look for in a chat that is being opened: {convId, q}. */
      find: null,
      /** How many chats were opened to be written in, not only read (state/reducer.js): each puts the cursor in the chat's box (ui/routeFocus.js). */
      toWrite: 0,
      /** The active page from SETTINGS_PAGES. */
      settingsPage: "profile",
      /** The provider form shown on the providers page: "new", a provider id, or null (the list). */
      providerId: null,
      providerCreated: false,
      /** How the last move of the navigation enters the history: "push" or "replace" (state/reducer.js). */
      navIntent: "push",
      agentId: null,
      agentView: "detail",
      agentTab: "profile",
      /** Which of my contacts 通讯录 shows (state/social.js CONTACT_KINDS): Back from an Agent's chat comes to the same ones. */
      contactsKind: "all",
      pane: "list",
      /** The Agent whose card a share link asked for (`/a/<id>`: state/location.js `navAtStart`), or null. */
      agentCard: null,
      /** The person whose profile a link asked for (`/u/<id>`, as in their QR code), or null. */
      personCard: null,
    },
    /** Conversations I left on purpose (this session): no notice when a Back arrives at their entry. */
    left: [],
    people: me ? { me } : {},
    agents: {},
    convs: {},
    order: [],
    drafts: {},
    relations: {},
    blocks: [],
    seq: 0,
    toast: null,
    /** The report dialog open now (pages/ReportModal.jsx `ReportHost`): its target, or null. */
    reportTarget: null,
    /** The message whose words are open to select from (pages/PickWords.jsx `PickWordsHost`): `{conversationId, seq, copied, drawn, above, below}`, or null. */
    pickedWords: null,
    forwarding: null,
    /** The chat in which 开始新话题 asks now (pages/AgentChatBits.jsx `NewTopicHost`), or null. */
    topicAsked: null,
  };
}

/** The state a signed-in shell starts from: the empty one, its navigation already where the address is (state/location.js `navAtStart`). */
function startingState() {
  const empty = emptyState();
  return { ...empty, nav: { ...empty.nav, ...navAtStart() } };
}

/** This long without a connection, and the page says so (ui/NetLine.jsx). */
const LOST_SAID_AFTER_MS = 3_000;

/**
 * The model, the sync engine and the actions behind the store. Nothing talks to the service until
 * `start()`; `stop()` closes the socket and cancels every timer, forgets what the service said and keeps
 * this account's drafts and unsent messages. Every dependency can be replaced (tests use fakes).
 */
export function createDataLayer({
  transport,
  api = routes,
  timers = defaultTimers,
  now = () => Date.now(),
  random = Math.random,
  uuid = () => globalThis.crypto.randomUUID(),
  storage = defaultStorage(),
  /** The page: it says when the browser is online again (none outside a browser). */
  page = globalThis.window,
} = {}) {
  const tx = transport ?? httpTransport({ timers });
  let model = initial();
  /** What I had not sent when the page was loaded again (data/unsent.js) is held again at the first sync, once in this layer's life. */
  const unsent = createUnsentStore(storage);
  let restored = false;
  /** Kept for a reload from start() until the session ends (`forgetUnsent`). */
  let keeping = false;
  let connection = "idle";
  /** The connection failed and has not been live since: shown as one failure line until it is, whichever attempt it is at (it flickers between connecting and reconnecting). */
  let failed = false;
  /** …and for LOST_SAID_AFTER_MS: from then until it is live again the page says that the network is gone. A blink of the line is nobody's business. */
  let lost = false;
  let lostTimer = null;
  let snapshot = { model, connection, failed, lost };
  let engine = null;
  let epoch = 0;
  let notified = false;
  /** Retired (`retire`): the account changed under it. Nothing more is applied to it, and it tells nobody anything any more. */
  let dead = false;
  const listeners = new Set();
  const signedOutListeners = new Set();
  /** Told the account a sync showed when it is not the one this layer runs for (`start({ accountId })`). */
  const accountListeners = new Set();

  const emit = () => {
    snapshot = { model, connection, failed, lost };
    for (const fn of [...listeners]) fn();
  };
  const getModel = () => model;
  const setModel = (next) => {
    if (dead || next === model) return;
    const before = model;
    model = next;
    if (!restored && model.synced) {
      restored = true;
      model = restoreUnsent(model, unsent.load(model.owner));
    }
    // (A send nobody knows the fate of is asked about whichever page is open; a staged file the network kept back goes up again.)
    if (engine && (model.pending !== before.pending || model.staged !== before.staged)) unsure.changed();
    // (Written for a reload whenever any of it changes: words and ids only.)
    if (keeping && model.synced && ["owner", "pending", "drafts", "refills", "staged", "replyTo"].some((k) => model[k] !== before[k])) unsent.save(model);
    emit();
  };
  const hidden = () => page?.document?.visibilityState === "hidden";
  const forgetLost = () => {
    if (lostTimer !== null) timers.clearTimeout(lostTimer);
    lostTimer = null;
    lost = false;
  };
  const countLost = () => {
    lostTimer = timers.setTimeout(() => {
      lostTimer = null;
      // (Nobody is looking — or a phone has just let go of the page it froze, and this timer is long over: `seenAgain` counts anew.)
      if (hidden()) return;
      lost = true;
      emit();
    }, LOST_SAID_AFTER_MS);
  };
  const setConnection = (next) => {
    if (next === connection) return;
    connection = next;
    if (next === "reconnecting") failed = true;
    else if (next === "live" || next === "idle") failed = false;
    if (!failed || next === "signedOut") forgetLost();
    else if (!lost && lostTimer === null) countLost();
    emit();
    // The service answers again: what became of the sends whose answers were lost is asked now (design 2026-12-01 §4.3).
    if (next === "live") backAgain();
  };
  /** The way to the service is there again: the socket is live, or the browser says it is online (the socket may never have closed). */
  const backAgain = () => {
    if (engine && !dead) sendWaiting();
  };
  /** The browser says the network is back: the next attempt does not wait for its back-off. */
  const online = () => {
    if (engine && !dead) engine.request({ retryNow: true });
    backAgain();
  };
  /** The person is at this page: a return that was to wait its turn (sync.js `wake`) does not wait any longer. */
  const here = () => engine?.wake();
  /**
   * The page is looked at again: what was true while it was away is not what it opens with, so the wait before the network is said to be
   * gone starts over. (Coming to the front does not always bring a `focus` with it.)
   */
  const seenAgain = () => {
    if (hidden()) return;
    here();
    if (!failed || connection === "signedOut") return;
    forgetLost();
    countLost();
    emit();
  };
  /** The browser says the network is gone: a socket notices only after a whole ping interval (api/socket.js), so it is given up now. */
  const offline = () => engine?.drop();
  /** What a person does in a page: heard on its way down, so that nothing in the page that stops it hides it, and never holding it up. */
  const HERE = ["pointerdown", "keydown", "wheel", "focus"];
  const HEARD = { capture: true, passive: true };
  /** Starts or stops hearing the page. */
  const watchPage = (on) => {
    const set = on ? "addEventListener" : "removeEventListener";
    page?.[set]?.("online", online);
    page?.[set]?.("offline", offline);
    page?.document?.[set]?.("visibilitychange", seenAgain);
    for (const event of HERE) page?.[set]?.(event, here, HEARD);
  };

  function notifySignedOut() {
    engine = null;
    unsure.stop();
    if (notified || dead) return;
    notified = true;
    setConnection("signedOut");
    for (const fn of [...signedOutListeners]) {
      try {
        fn();
      } catch {
        /* a listener must not stop the others */
      }
    }
  }

  /**
   * The account changed under this layer (a sync answered for another, or the service refused a request for this one: AuthRoot):
   * synchronously, before anyone is told, its requests' epoch moves on and the engine stops, so an answer of the old account that lands
   * later — a 401 included — is applied nowhere and signs nobody out (T2 fix 3, S1). Its listeners are not called again.
   */
  function retire() {
    if (dead) return;
    dead = true;
    epoch += 1;
    forgetRequests();
    forgetOthersUse(actions);
    const running = engine;
    engine = null;
    running?.stop();
    watchPage(false);
  }

  /** The order of answers about records (data/order.js): one for this layer, the actions' and every sync engine's alike. */
  const order = createOrder();
  const { actions, unsure, backAgain: sendWaiting, reset: forgetRequests } = createActions({
    order,
    timers,
    getModel,
    setModel,
    api,
    uuid,
    now,
    epoch: () => epoch,
    request: (needs) => engine?.request(needs),
    signedOut: () => (engine ? engine.signedOut() : notifySignedOut()),
    offline: () => page?.navigator?.onLine === false,
  });

  return {
    actions,
    now,
    getSnapshot: () => snapshot,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    /** Called once when the session ended (socket close 4001, or a 401 answer). Returns an unsubscribe. */
    onSignedOut(fn) {
      signedOutListeners.add(fn);
      return () => signedOutListeners.delete(fn);
    },
    /**
     * `fn(me)` when a sync answers for another account than `start({ accountId })` named: nothing of it is applied and this layer
     * stops talking to the service; the sign-in gate replaces it (AuthRoot `confirm`: a layer of that account's own, a new session epoch).
     */
    onAccountChanged(fn) {
      accountListeners.add(fn);
      return () => accountListeners.delete(fn);
    },
    /**
     * `paused`: the page loads in the background of the iOS shell, so no socket is opened until `resume()`. `accountId`: the account
     * this layer runs for (the sign-in gate's); a sync for any other is never applied here (`onAccountChanged`).
     */
    start({ paused = false, accountId = null } = {}) {
      if (engine || dead) return;
      notified = false;
      keeping = true;
      if (model.synced) model = resetKeepingDrafts(model); // signed out without stop(): start from a first load
      const onAccountChanged = (me) => {
        if (dead) return;
        retire();
        for (const fn of [...accountListeners]) {
          try {
            fn(me);
          } catch {
            /* a listener must not stop the others */
          }
        }
      };
      engine = startSync(tx, { getModel, setModel, timers, now, random, inFront: () => !hidden(), onSignedOut: notifySignedOut, onStatus: setConnection, paused, accountId, onAccountChanged, order });
      watchPage(true);
    },
    retire,
    /**
     * The session ended (AuthRoot: a sign-out, an expiry, another account): what is unsent stays in this layer for the same person signing
     * in again, but nothing of it stays in the browser's storage, nor is written there until start() — the composer still saves as it closes.
     */
    forgetUnsent() {
      keeping = false;
      unsent.forget();
    },
    /**
     * Whether something `owner` wrote and did not send is held for a page that has not had its first sync yet (after a reload, and while the
     * terms are asked): a sign-out loses it too. From that sync on it is in the view (selectors.js `hasUnsent`).
     */
    unsentKept: (owner) => !model.synced && unsent.holds(owner),
    /** Whether it was retired: such a layer is never started again (the sign-in gate makes a fresh one: T2 fix 4, U1). */
    isRetired: () => dead,
    /** The iOS shell's `haiyo:pause` / `haiyo:resume` (shell/useShell.js): the socket is let go, and comes back by the ordinary reconnect. */
    pause: () => engine?.pause(),
    resume: () => engine?.resume(),
    stop() {
      epoch += 1;
      forgetRequests();
      forgetOthersUse(actions);
      const running = engine;
      engine = null;
      running?.stop();
      watchPage(false);
      model = resetKeepingDrafts(model);
      connection = "idle";
      emit();
    },
  };
}

/** A local calendar day of `ms`, as a key: what the view's 今天 and 昨天 change with. */
const localDay = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
};

/**
 * `useStore()` → `{state, dispatch, actions, start, stop, onSignedOut}`. `state` is the view model merged
 * with the UI state; `dispatch` takes the UI actions (nav, toast). With `initialState` the store shows that
 * fixed state instead of the view model (render tests).
 */
export function StoreProvider({ children, initialState, dataLayer }) {
  const [layer] = useState(() => dataLayer ?? createDataLayer());
  const snapshot = useSyncExternalStore(layer.subscribe, layer.getSnapshot, layer.getSnapshot);
  const [ui, dispatch] = useReducer(reducer, initialState, (s) => s || startingState());
  // Moments the service sent at which an offer ends on screen (viewmodel.js `deadlinesOf`), on the wall clock (as the
  // service's are; `layer.now` is the clock the view's times are written with): the view is read again when one has
  // come — checked at every render (a tab woken from sleep is right at once), at the nearest one ahead (one
  // timer, cleared when it changes or on unmount, armed again after each wake: a timer that ran early, or one held to the
  // longest a timer waits, is set again), and when the tab is shown again.
  const [woken, wake] = useReducer((n) => n + 1, 0);
  const deadlines = useMemo(() => (initialState ? [] : deadlinesOf(snapshot.model)), [initialState, snapshot.model]);
  const at = Date.now();
  const come = deadlines.filter((ms) => ms <= at).length;
  const next = deadlines.reduce((soonest, ms) => (ms > at && ms < soonest ? ms : soonest), Infinity);
  useEffect(() => {
    if (!Number.isFinite(next)) return undefined;
    const handle = window.setTimeout(wake, Math.min(Math.max(0, next - Date.now()) + 1, 2_147_483_647));
    return () => window.clearTimeout(handle);
  }, [next, woken]);
  // The day the view's times are said in (今天 HH:MM, 昨天, a weekday: viewmodel.js `formatTimeLine`, `formatMessageAt`): read again at
  // every render — a tab shown or focused again renders (`wake`), so it is right at once — and at the next midnight (one timer, armed
  // again for each new day). A page left open overnight never says yesterday's times as today's.
  const day = localDay(layer.now());
  useEffect(() => {
    if (initialState) return undefined;
    const now = layer.now();
    const d = new Date(now);
    const midnight = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
    const handle = window.setTimeout(wake, Math.min(Math.max(0, midnight - now) + 1, 2_147_483_647));
    return () => window.clearTimeout(handle);
  }, [day, layer, initialState]);
  useEffect(() => {
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    return () => {
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("focus", wake);
    };
  }, []);
  const view = useMemo(
    () => (initialState ? null : toView(snapshot.model, { now: layer.now(), offersAt: Date.now() })),
    [initialState, snapshot.model, layer, come, day],
  );
  const state = useMemo(
    () =>
      view
        ? { ...ui, ...view, agentContacts: snapshot.model.agentContacts ?? null, agentContactsFailed: snapshot.model.agentContactsFailed === true, connection: snapshot.connection, connectionFailed: snapshot.failed, connectionLost: snapshot.lost }
        : ui,
    [ui, view, snapshot.model.agentContacts, snapshot.model.agentContactsFailed, snapshot.connection, snapshot.failed, snapshot.lost],
  );

  useEffect(() => {
    if (!state.toast) return undefined;
    const id = state.toast.id;
    // (One that can be taken back stays long enough to be read and pressed.)
    const handle = window.setTimeout(() => dispatch({ type: "toast/clear", id }), state.toast.undo ? 8000 : 4200);
    return () => window.clearTimeout(handle);
  }, [state.toast]);

  // (The files not sent, of the chats that are not open too: a page that would reload itself waits for them.)
  useEffect(() => reloadWaitsFor(() => hasUnsentFiles(state)), [state]);

  const value = useMemo(
    () => ({ state, dispatch, actions: layer.actions, start: layer.start, stop: layer.stop, onSignedOut: layer.onSignedOut }),
    [state, layer],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useStore() {
  return useContext(Ctx);
}
