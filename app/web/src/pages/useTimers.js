// The lists of timers this app holds: a conversation's (the lines under its answers, pages/Timers.jsx), all of my Agents' (the page
// 「定时任务」 and its row) and one Agent's (its tab; pages/TimersPage.jsx). Each is read once for everything that shows it, and again when
// the `timers` push says something changed, or after a reconnect (`state.timersNews`); what a person does with a timer shows in every list
// that has it at once.
import { useCallback, useEffect, useState } from "react";
import { createOrder } from "../data/order.js";
import { useStore } from "../data/store.jsx";

/** The list of every timer of all my Agents, and one Agent's: beside those kept under a conversation's id. */
const MINE = "*";
const ofAgent = (agentId) => `agent:${agentId}`;

/**
 * The lists as last read — `{news, timers, pending, failed, listeners}` — per data layer (its `actions`: a new account is a new layer, so
 * nothing read for one person is shown to another), and the order of what is known of each timer in them (data/order.js, by its id).
 */
const layers = new WeakMap();
function layerOf(actions) {
  if (!layers.has(actions)) layers.set(actions, { lists: new Map(), order: createOrder() });
  return layers.get(actions);
}
function listOf(actions, key) {
  const { lists } = layerOf(actions);
  if (!lists.has(key)) lists.set(key, { news: null, timers: null, pending: null, failed: false, listeners: new Set() });
  return lists.get(key);
}
/** Everything that shows the list draws again. */
const tell = (list) => {
  for (const fn of list.listeners) fn();
};

/**
 * What the list is by an answer to a read sent as `ticket`: the answer — but a timer something was done with here since that read was sent
 * stays as it is held, also one the answer does not have yet.
 */
function holdTimers(order, held, answer, ticket) {
  const later = (held ?? []).filter((t) => order.newer(t.id, ticket));
  return [...later.filter((t) => !answer.some((a) => a.id === t.id)), ...answer.map((a) => later.find((t) => t.id === a.id) ?? a)];
}

/**
 * The list under `key`, read by `load` when its push count `news` moves: `{timers, failed, read}`, `timers` null until the first answer.
 * `anew`: read again whenever it comes on screen, too (a page a person opens to see how things are).
 */
function useHeld(key, news, load, anew) {
  const { actions } = useStore();
  const list = listOf(actions, key);
  const [, redraw] = useState(0);
  useEffect(() => {
    const fn = () => redraw((n) => n + 1);
    if (anew && list.listeners.size === 0) list.news = null;
    list.listeners.add(fn);
    return () => list.listeners.delete(fn);
  }, [list, anew]);
  const read = useCallback(() => {
    if (list.news === news && list.pending) return list.pending;
    list.news = news;
    const { order } = layerOf(actions);
    const ticket = order.send();
    const pending = load();
    list.pending = pending;
    return pending.then((r) => {
      if (list.pending !== pending) return;
      list.pending = null;
      list.failed = !r.ok;
      if (r.ok) list.timers = holdTimers(order, list.timers, r.value, ticket);
      else list.news = null;
      tell(list);
    });
  }, [actions, list, news, load]);
  useEffect(() => {
    if (list.news !== news) read();
  }, [read, list, news]);
  return { timers: list.timers, failed: list.failed, read };
}

/** How often the timers under `key` (a conversation's id; `*`, all of mine) may have changed: by a push, or while this app was not connected. */
const newsOf = ({ timersNews }, key) => (timersNews?.[key] ?? 0) + (timersNews?.all ?? 0);

/** The timers of conversation `conversationId`. */
export function useRoomTimers(conversationId) {
  const { state, actions } = useStore();
  return useHeld(conversationId, newsOf(state, conversationId), useCallback(() => actions.loadRoomTimers(conversationId), [actions, conversationId]), false);
}
/** Every timer of all my Agents. */
export function useMyTimers() {
  const { state, actions } = useStore();
  return useHeld(MINE, newsOf(state, MINE), actions.loadTimers, true);
}
/** The timers of my Agent `agentId`. */
export function useAgentTimers(agentId) {
  const { state, actions } = useStore();
  return useHeld(ofAgent(agentId), newsOf(state, MINE), useCallback(() => actions.loadAgentTimers(agentId), [actions, agentId]), true);
}

/** Whether timer `id` is in a list held here: it is there already. */
export const isHeld = (actions, id) => [...layerOf(actions).lists.values()].some((list) => list.timers?.some((t) => t.id === id));

/** A timer as it is now (after the person's own 新建, 改, 停掉 or 继续) in every held list it belongs to: all of them show it at once. */
export function keepTimer(actions, timer) {
  layerOf(actions).order.word(timer.id);
  for (const key of [timer.conversationId, MINE, ofAgent(timer.agentId)]) {
    const list = listOf(actions, key);
    if (list.timers === null) continue;
    list.timers = list.timers.some((t) => t.id === timer.id) ? list.timers.map((t) => (t.id === timer.id ? timer : t)) : [timer, ...list.timers];
    tell(list);
  }
}

/**
 * What a person does with `timer` where it stands: 停掉, at once and with 撤销 on the toast, and 继续. `said`: why the last of it was not
 * done, to be shown with the timer; `busy` while one is on its way.
 */
export function useTimerActs(timer) {
  const { actions, dispatch } = useStore();
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState(null);
  const act = async (send) => {
    setBusy(true);
    setSaid(null);
    const r = await send();
    setBusy(false);
    if (r.ok) keepTimer(actions, r.value);
    else setSaid(r.text);
    return r.ok;
  };
  const resume = () => act(() => actions.resumeTimer(timer.id));
  // (撤销 is pressed on the toast: by then what showed the timer may be gone, so what goes wrong is said there too.)
  const takeBack = async () => {
    const r = await actions.resumeTimer(timer.id);
    if (r.ok) keepTimer(actions, r.value);
    else dispatch({ type: "toast", text: r.text });
  };
  // (Taken back it runs. One that had paused did not: nothing to take back there.)
  const stop = async () => {
    if (await act(() => actions.stopTimer(timer.id))) dispatch({ type: "toast", text: "已停掉", ...(timer.state === "on" ? { undo: takeBack } : {}) });
  };
  return { busy, said, setSaid, stop, resume };
}