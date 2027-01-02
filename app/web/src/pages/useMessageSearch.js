import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { SEARCH_PAGE } from "../data/actions.js";

/** A search starts this long after the last keystroke. */
export const SEARCH_DEBOUNCE_MS = 300;

/** The service accepts 1-100 characters. */
const MAX_QUERY = 100;

/**
 * `key`: the words and the filter together. `asking`: the next request — of the query's beginning, or from `nextBefore` on — is wanted, and is
 * under way while the search is shown. `enough(hits)`: whether it waits for the person with these.
 */
const IDLE = { status: "idle", key: "", q: "", hits: [], links: {}, nextBefore: null, lookedTo: null, enough: (hits) => hits.length >= SEARCH_PAGE, asking: false, error: null };

const keyOf = (m) => `${m.conversationId}:${m.seq}`;

/** The state after an answer: what it found after what there was, and whether it goes on by itself. */
function answered(c, res) {
  if (!res.ok) return { ...c, status: c.status === "loading" ? "error" : c.status, asking: false, error: res.error };
  const seen = new Set(c.hits.map(keyOf));
  const hits = [...c.hits, ...res.hits.filter((m) => !seen.has(keyOf(m)))];
  const nextBefore = res.nextBefore ?? null;
  return { ...c, status: "ready", hits, links: { ...c.links, ...res.links }, nextBefore, lookedTo: res.lookedTo ?? null, asking: nextBefore !== null && !c.enough(hits), error: null };
}

const onVisibility = (changed) => {
  document.addEventListener("visibilitychange", changed);
  return () => document.removeEventListener("visibilitychange", changed);
};
const pageHidden = () => document.visibilityState === "hidden";

/**
 * The state of one message search box, kept apart from the conversations (hits may lie far from what is loaded).
 * `search(q, before, signal)` resolves `{ok, hits, nextBefore, lookedTo}` or `{ok: false, error}` (`actions.searchConversation` / `searchAll`).
 * A query is trimmed; an empty one is idle. A new query waits SEARCH_DEBOUNCE_MS and ends whatever an older one still has in flight.
 * `scope` names what is searched: a change starts over. `rowOf`: the row of the list a hit stands in, where several share one. `gone(hit)`: whether
 * one found before is out of my sight by now; it is not among the `hits`.
 * `filter`: what else narrows it, as a string ("": nothing); with one, no words are needed. `search` knows it itself. A change of it is one press,
 * not typing: it is asked at once, with the words as they stand.
 *
 * The service looks for a moment and says how far back it has come; the search goes on from there by itself until it has found
 * SEARCH_PAGE more — asked to go on, also a row that was not there: a press that changes nothing on the screen would be none — or has come
 * to the beginning. Only while the person is there: not while `shown` is false (another page covers it on a
 * phone, or a hit of it was opened) or the tab is hidden, nor once it is closed — the request under way is ended. Back again, it goes on from where it was.
 * @returns {{status: "idle"|"loading"|"ready"|"error", q: string, hits: object[], links: object, more: boolean, looking: boolean, waits: boolean,
 *   lookedTo: string|null, error: object|null, goOn: () => void}} `looking`: it goes on by itself; `waits`: there is more, and what comes near its
 *   end may ask for it (not after an error, which only a press follows); `lookedTo`: how far back it has looked, when it has not come to
 *   the beginning; `goOn`: the next ones, or the request that failed once more
 */
export function useMessageSearch(query, search, { scope = "", rowOf = keyOf, gone = null, shown = true, filter = "" } = {}) {
  const q = query.trim();
  const key = q || filter ? `${filter}\n${q}` : "";
  const typed = useRef("");
  const [state, setState] = useState(IDLE);
  const hidden = useSyncExternalStore(onVisibility, pageHidden);
  const running = state.asking && shown && !hidden;

  useEffect(() => {
    const typing = typed.current !== q;
    typed.current = q;
    // (Nothing to ask, or more than the service accepts: it would refuse with 400.)
    if (!key || [...q].length > MAX_QUERY) {
      setState(IDLE);
      return undefined;
    }
    setState({ ...IDLE, status: "loading", key, q, asking: !typing });
    if (!typing) return undefined;
    const timer = window.setTimeout(() => setState((c) => ({ ...c, asking: true })), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [key, scope]);

  useEffect(() => {
    if (!running) return undefined;
    const stop = new AbortController();
    search(state.q, state.nextBefore, stop.signal).then((res) => {
      // (By the query it was asked for: the next one may stand in the box before this request has been ended.)
      if (!stop.signal.aborted) setState((c) => (c.key === state.key && c.asking ? answered(c, res) : c));
    });
    return () => stop.abort();
    // (`search` is made anew by every render and is the same question: only the query and the place make a request.)
  }, [running, state.key, state.nextBefore]);

  const goOn = useCallback(() => {
    const rows = (hits) => new Set(hits.map(rowOf)).size;
    setState((c) =>
      c.status === "error"
        ? { ...IDLE, status: "loading", key: c.key, q: c.q, asking: true }
        : c.status === "ready" && c.nextBefore !== null && !c.asking
          ? { ...c, enough: (hits) => hits.length >= c.hits.length + SEARCH_PAGE && rows(hits) > rows(c.hits), asking: true, error: null }
          : c,
    );
  }, [rowOf]);

  const more = state.nextBefore !== null;
  return {
    status: state.status,
    q: state.q,
    hits: gone ? state.hits.filter((m) => !gone(m)) : state.hits,
    links: state.links,
    more,
    looking: state.status === "ready" && state.asking,
    waits: state.status === "ready" && more && !state.asking && !state.error,
    lookedTo: state.lookedTo,
    error: state.error,
    goOn,
  };
}
