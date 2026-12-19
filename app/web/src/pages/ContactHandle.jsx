import React from "react";

/** Keep the full account name beside both the request and the access it would give. */
export function ContactHandle({ subject }) {
  return (
    <span className="muted contact-handle">
      @{subject.handle}
      {subject.kind === "agent" && (subject.ownerName ? ` · ${subject.ownerName}的 Agent` : " · Agent")}
    </span>
  );
}
