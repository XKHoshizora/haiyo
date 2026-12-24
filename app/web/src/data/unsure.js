// The lines of this tab nobody knows the fate of — a send whose answer never came, and whose lookup (design 2026-12-01 §4.3) did not say
// either — and those that wait for the network to go out (design 2026-12-24 C). They have one owner, this. It takes them one at a time, and
// again and again by itself for as long as there is one: a short outage, a busy minute of the service or a request that hung while a phone
// changed networks pass without the socket ever closing, so waiting for the socket to come back would wait for ever. Which lines those are,
// and what is done about one, is data/actions.js's.

/** Not known: asked again this long after, then after twice as long each time, up to the longest. */
export const ASK_AGAIN_MS = 5_000;
export const ASK_AGAIN_MAX_MS = 60_000;

/**
 * @param {object} deps
 * @param {() => {clientTxn: string, status: string}[]} deps.lines the lines to settle now; one that is `checking` waits for its answer to be shown at all
 * @param {(line: object) => Promise<boolean>} deps.ask asks about one, or sends it, and puts what is learnt into the model → whether there was an answer
 * @param {object} deps.timers
 */
export function createUnsure({ lines, ask, timers }) {
  let wait = ASK_AGAIN_MS;
  let timer = null;
  /** Refused for asking too fast: its wait is kept whatever happens meanwhile (the service counts by the minute). */
  let refused = false;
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
      refused = false;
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
    if (asking) return;
    if (timer !== null) timers.clearTimeout(timer);
    timer = null;
    const mine = run;
    asking = true;
    for (let line = next(); line !== null; line = next()) {
      const answered = await ask(line);
      if (mine !== run) return;
      if (answered) wait = ASK_AGAIN_MS;
      else behind.add(line.clientTxn);
      if (refused) break; // (`tooFast` has set its wait)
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
    /** The unsent messages changed: a line not shown yet is asked about now, one that has just become unsure after the short wait. */
    changed() {
      if (asking || refused) return;
      const all = lines();
      const fresh = all.some((p) => !known.has(p.clientTxn));
      known = new Set(all.map((p) => p.clientTxn));
      if (all.some((p) => p.status === "checking")) void round();
      else if (all.length > 0 && (fresh || timer === null)) {
        rest(ASK_AGAIN_MS);
        wait = ASK_AGAIN_MS * 2;
      }
    },
    /** The way to the service is there again (the socket is live, the browser says it is online): asked at once, the waits short again. */
    wake() {
      wait = ASK_AGAIN_MS;
      if (asking) woken = true;
      else if (!refused) void round();
    },
    /** The service refused a lookup for asking too fast: nobody is asked for a minute. */
    tooFast() {
      refused = true;
      rest(ASK_AGAIN_MAX_MS);
    },
    isRefused: () => refused,
    stop() {
      run += 1;
      if (timer !== null) timers.clearTimeout(timer);
      timer = null;
      refused = asking = woken = false;
      wait = ASK_AGAIN_MS;
      behind.clear();
      known = new Set();
    },
  };
}
