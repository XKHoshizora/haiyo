import { useState } from "react";
import { myOwnAgentRows } from "../state/social.js";

/** Keep an immediate acknowledgement until the service has a newer row, even when reapplying after a refusal. */
export function useVisitRequest(state, id, requested = false) {
  const row = myOwnAgentRows(state).find((r) => r.agentId === id);
  const [sent, setSent] = useState(() => requested && !row ? {} : null);
  const waiting = sent && (!row || (row.state === "ended" && row.since === sent.since));
  return { row, pending: waiting ? sent : null, acknowledge: (details) => setSent({ ...details, since: row?.since }) };
}
