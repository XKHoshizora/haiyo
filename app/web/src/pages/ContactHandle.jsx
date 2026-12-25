import React from "react";
import { useStore } from "../data/store.jsx";
import { accountOf, ownerNameOf } from "../state/selectors.js";

/** Keep the full account name beside both the request and the access it would give. */
export function ContactHandle({ subject }) {
  const { state } = useStore();
  const owner = subject.kind === "agent" && ownerNameOf(state, subject);
  return (
    <span className="muted contact-handle">
      {accountOf(state, subject)}
      {subject.kind === "agent" && (owner ? ` · ${owner}的 Agent` : " · Agent")}
    </span>
  );
}
