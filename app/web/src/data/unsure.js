// The lines of this tab nobody knows the fate of — a send whose answer never came, and whose lookup (design 2026-12-01 §4.3) did not say
// either — and those that wait for the network to go out (design 2026-12-24 C). They have one owner, this. It takes them one at a time in
// each chat (what is slow in one, an album of ten photos, holds up nothing in another), and again and again by itself for as long as there
// is one: a short outage, a busy minute of the service or a request that hung while a phone changed networks pass without the socket ever
// closing, so waiting for the socket to come back would wait for ever. Which lines those are, and what is done about one, is
// data/actions.js's.

/** Not known: asked again this long after, then after twice as long each time, up to the longest. */
export const ASK_AGAIN_MS = 5_000;
export const ASK_AGAIN_MAX_MS = 60_000;

/**
 * @param {object} deps
 * @param {() => {clientTxn: string, conversationId: string, status: string}[]} deps.lines the lines to settle now; one that is `checking` waits for its answer to be shown at all
 * @param {(line: object) => Promise<boolean>} deps.ask asks about one, or sends it, and puts what is learnt into the model → whether there was an answer
 * @param {object} deps.timers
 */
export function createUnsure({ lines, ask, timers }) {
  /** conversation id → the owner of its lines (`createChat`). */
  const chats = new Map();
  /** Refused for asking too fast: the wait after that, for every chat, kept whatever happens meanwhile (the service counts by the minute). */
  let refused = null;
  const each = (what) => {
    for (const { conversationId: id } of lines())
      if (!chats.has(id)) chats.set(id, createChat({ lines: () => lines().filter((p) => p.conversationId === id), ask, timers, isRefused: () => refused !== null }));
    for (const chat of chats.values()) chat[what]();
  };
  const endRefusal = () => {
    if (refused !== null) timers.clearTimeout(refused);
    refused = null;
  };
  return {
    /** The unsent messages changed: a line not shown yet is asked about now, one that has just become unsure after the short wait. */
    changed: () => each("changed"),
    /** The way to the service is there again (the socket is live, the browser says it is online): asked at once, the waits short again. */
    wake: () => each("wake"),
    /** The service refused a lookup for asking too fast: nobody is asked for a minute. */
    tooFast() {
      endRefusal();
      refused = timers.setTimeout(() => {
        refused = null;
        each("round");
      }, ASK_AGAIN_MAX_MS);
    },
    isRefused: () => refused !== null,
    stop() {
      for (const chat of chats.values()) chat.stop();
      chats.clear();
      endRefusal();
    },
  };
}

/** One chat's lines. While asking is refused (`isRefused`) it does nothing: `round` is called once that is over. */
function createChat({ lines, ask, timers, isRefused }) {
  let wait = ASK_AGAIN_MS;
  let timer = null;
  let asking = false;
  /** `wake` came while one was being asked. */
  let woken = false;
  /** Moves on with every stop(): what an older round still hears is nobody's. */
  let run = 0;
  /** Those that got no answer: the others are asked before them, so one that never gets any holds up nobody. */
  const behind = new Set();
  /** Those there were at the last `changed()`. */
  let known = new Set();

  function rest(ms) {
    if (timer !== null) timers.clearTimeout(timer);
    timer = timers.setTimeout(() => {
      timer = null;
      void round();
    }, ms);
  }

  function next() {
    const all = lines();
    if (all.length > 0 && all.every((p) => behind.has(p.clientTxn))) behind.clear();
    return all.find((p) => !behind.has(p.clientTxn)) ?? null;
  }

  /** One after the other, until all have their answer or one gets none: what kept it from that one keeps it from the rest. */
  async function round() {
    if (asking || isRefused()) return;
    if (timer !== null) timers.clearTimeout(timer);
    timer = null;
    const mine = run;
    asking = true;
    for (let line = next(); line !== null; line = next()) {
      const answered = await ask(line);
      if (mine !== run) return;
      if (answered) wait = ASK_AGAIN_MS;
      else behind.add(line.clientTxn);
      if (isRefused()) break;
      if (answered) continue;
      if (!woken) {
        rest(wait);
        wait = Math.min(wait * 2, ASK_AGAIN_MAX_MS);
        break;
      }
      woken = false;
      wait = ASK_AGAIN_MS;
    }
    asking = false;
    woken = false;
  }

  return {
    round,
    changed() {
      if (asking || isRefused()) return;
      const all = lines();
      const fresh = all.some((p) => !known.has(p.clientTxn));
      known = new Set(all.map((p) => p.clientTxn));
      if (all.some((p) => p.status === "checking")) void round();
      else if (all.length > 0 && (fresh || timer === null)) {
        rest(ASK_AGAIN_MS);
        wait = ASK_AGAIN_MS * 2;
      }
    },
    wake() {
      wait = ASK_AGAIN_MS;
      if (asking) woken = true;
      else void round();
    },
    /** For good. */
    stop() {
      run += 1;
      if (timer !== null) timers.clearTimeout(timer);
      timer = null;
    },
  };
}
