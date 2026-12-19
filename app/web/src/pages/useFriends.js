import { useCallback, useEffect, useRef, useState } from "react";
import { useStore } from "../data/store.jsx";
import { socialOn } from "../state/social.js";

/**
 * What the service holds of my Agents' friendships (`GET /api/agent-friends`, or one Agent's): null until it answered, or when it cannot.
 * The third value says whether the first read finished. A missing route is a disabled feature, not an empty list.
 */
export function useFriends(agentId = null, enabled = true) {
  const { state, actions } = useStore();
  const on = enabled && socialOn(state);
  const [held, setHeld] = useState(null);
  const [tried, setTried] = useState(false);
  const [failed, setFailed] = useState(false);
  const latest = useRef(0);
  // (Asked again whenever the `social` fetch brought something new: a request came, a friendship began or ended.)
  const stamp = state.agentContacts;
  const load = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const res = agentId ? await actions.getAgentFriends(agentId) : await actions.listAgentFriends();
      if (mine !== latest.current) return;
      const valid = res && Array.isArray(res.friends) && Array.isArray(res.sent) && Array.isArray(res.received);
      setHeld(valid ? res : null);
      setFailed(!valid);
    } catch (error) {
      if (mine !== latest.current) return;
      setFailed(error?.status !== 404);
      if (error?.status === 404) setHeld(null);
    } finally {
      if (mine === latest.current) setTried(true);
    }
  }, [actions, agentId]);
  useEffect(() => {
    if (on) load();
    return () => { latest.current++; };
  }, [on, load, stamp]);
  return [on ? held : null, load, !on || tried, on && failed];
}
