// THE ORDER OF ANSWERS about a record (the extagents finishing review W12fin A and its last line; LOOK-8). The service's records of my
// Agents carry no version, so the page orders what it asks: every request about a record takes a ticket when it is sent, and a push is a
// ticket taken when it comes (the latest word then). An answer is held only if nothing about that record of a later ticket is held
// already — so an answer that took long never replaces a newer one (a list read sent before 断开 that answers after it; the 形象 upload's
// answer after the record read for its finished description; a search's answer after a look's withdrawal), and the first of two reads is
// still held when the second fails. One order per data layer (store.jsx), shared by the sync engine and the actions.
//
// (What the order cannot tell: a read sent while a write is on its way may be served before or after the write is done. Its answer is
// held if it is the later one sent; a write's own push brings the record again at once.)
import { agentOfRow, applyAgent, applyAgentLook, applyAgents, applyLooks, applyRemark, dropAgent, heldEntryOf, setPrincipalHandle, setPrincipalName } from "./model.js";
import { remarkOf } from "./remarks.js";

/** The key of my Agent's record. */
export const agentKey = (id) => `agent:${id}`;
/** The key of an Agent's look revision (anyone's Agent). */
export const lookKey = (id) => `look:${id}`;
/** The key of what somebody is called (anyone, any Agent): their name, their account name, my 备注名 for them. */
export const nameKey = (id) => `name:${id}`;

export function createOrder() {
  let last = 0;
  /** key → the ticket of what is held of it. */
  const held = new Map();
  return {
    /** A request about a record is sent now: its ticket. */
    send: () => ++last,
    /** Whether something of a later ticket than `ticket` is held of `key` (an answer of `ticket` is then too old to hold). */
    newer: (key, ticket) => (held.get(key) ?? 0) > ticket,
    /** What is held of `key` is now the answer of `ticket` (unless something newer is). */
    hold(key, ticket) {
      if ((held.get(key) ?? 0) < ticket) held.set(key, ticket);
    },
    /** A push about `key`, or a change confirmed now: the latest word. */
    word: (key) => {
      held.set(key, ++last);
    },
  };
}

/**
 * The list of my Agents answered for `ticket` (`GET /api/agents`): every Agent nothing newer is held of takes the answer (present, or
 * gone); one a later answer brought stays as it is held (model.js `applyAgents`). Each now held as of `ticket`.
 */
export function holdAgentList(order, state, list, ticket) {
  const newer = (id) => order.newer(agentKey(id), ticket);
  const next = applyAgents(state, list, newer);
  for (const id of new Set([...Object.keys(state.agents), ...Object.keys(next.agents)])) if (!newer(id)) order.hold(agentKey(id), ticket);
  order.hold("agentList", ticket);
  return { ...next, agentListFailed: false };
}

/** A late failure must not cover a more recent list. */
export function failedAgentList(order, state, ticket) {
  return order.newer("agentList", ticket) ? state : { ...state, agentListFailed: true };
}

/** One Agent's record as an answer of `ticket` gave it (a read, or a write's answer): held unless a later answer is. */
export function holdAgent(order, state, agent, ticket) {
  if (!agent || typeof agent.id !== "string" || order.newer(agentKey(agent.id), ticket)) return state;
  order.hold(agentKey(agent.id), ticket);
  return applyAgent(state, agent);
}

/** My Agent not to be found (a read of `ticket` answered 404): dropped unless a later answer brought it. */
export function holdAgentGone(order, state, agentId, ticket) {
  if (order.newer(agentKey(agentId), ticket)) return state;
  order.hold(agentKey(agentId), ticket);
  return dropAgent(state, agentId);
}

/** My Agent's look as its own route's answer of `ticket` gave it (`PUT`/`DELETE …/look`): held unless a later answer about the Agent is. */
export function holdAgentLook(order, state, agentId, look, ticket) {
  if (order.newer(agentKey(agentId), ticket)) return state;
  order.hold(agentKey(agentId), ticket);
  return applyAgentLook(state, agentId, look);
}

/**
 * What the people and Agents an answer of `ticket` names are called: the newest word on each, wherever this page holds them. `next` is
 * `state` with the rest of the answer applied. The answer's word (`people`: a list, or a map by id) counts, unless a later one is held — a
 * push of a rename since the request was sent, a later answer —: then theirs stays as `state` has it. (My own Agents are called as their
 * records say, which have an order of their own: `holdAgent`.) My 备注名 for them is set by an answer that says one; one that says none takes
 * none away: several leave them out (a friend of my Agent, who used it). It goes by my own change, or by the push of one.
 */
export function holdNames(order, state, next, people, ticket) {
  for (const p of Object.values(people ?? {})) {
    if (typeof p?.id !== "string" || state.agents[p.id]) continue;
    const later = order.newer(nameKey(p.id), ticket);
    if (!later) order.hold(nameKey(p.id), ticket);
    const word = later ? heldEntryOf(state, p.id) : p;
    if (!word) continue;
    next = setPrincipalName(setPrincipalHandle(next, p.id, word.handle), p.id, word.displayName);
    const remark = remarkOf(word);
    if (later || remark !== null) next = applyRemark(next, p.id, remark);
  }
  return next;
}

/** Everyone an answer names, wherever in it: each `{id, displayName}`, the Agent of a row that says its id beside it (model.js `agentOfRow`), and an Agent's owner (`ownerId`, `ownerName`). */
export function everyoneIn(answer) {
  if (!answer || typeof answer !== "object") return [];
  const own = [answer, agentOfRow(answer)].filter((p) => typeof p?.id === "string" && typeof p.displayName === "string");
  const owner = typeof answer.ownerId === "string" && typeof answer.ownerName === "string" ? [{ id: answer.ownerId, displayName: answer.ownerName }] : [];
  return [...own, ...owner, ...Object.values(answer).flatMap(everyoneIn)];
}

/** The looks an answer of `ticket` names (a search, a card): each held unless a later word on it is (a push: a look withdrawn). */
export function holdLooks(order, state, entries, ticket) {
  const newer = (id) => order.newer(lookKey(id), ticket);
  for (const p of entries ?? []) if (p && typeof p.id === "string" && !newer(p.id)) order.hold(lookKey(p.id), ticket);
  return applyLooks(state, entries, newer);
}
