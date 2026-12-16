import { useCallback, useEffect, useState } from "react";
import { useStore } from "../data/store.jsx";
import { socialOn } from "../state/social.js";

/**
 * What the service holds of my Agents' friendships (`GET /api/agent-friends`, or one Agent's): null until it answered, or when it cannot.
 * The third value says whether there is nothing more to wait for: off, or the first read has answered or failed.
 */
export function useFriends(agentId = null, enabled = true) {
  const { state, actions } = useStore();
  const on = enabled && socialOn(state);
  const [held, setHeld] = useState(null);
  const [tried, setTried] = useState(false);
  // (Asked again whenever the `social` fetch brought something new: a request came, a friendship began or ended.)
  const stamp = state.agentContacts;
  const load = useCallback(async () => {
    try {
      const res = agentId ? await actions.getAgentFriends(agentId) : await actions.listAgentFriends();
      setHeld(res && Array.isArray(res.friends) && Array.isArray(res.sent) && Array.isArray(res.received) ? res : null);
    } catch {
      // (Nothing is drawn of what could not be read; the next `social` push asks again.)
    } finally {
      setTried(true);
    }
  }, [actions, agentId]);
  useEffect(() => {
    if (on) load();
  }, [on, load, stamp]);
  return [on ? held : null, load, !on || tried];
}
