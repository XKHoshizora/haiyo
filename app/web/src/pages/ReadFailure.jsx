import React, { useState } from "react";
import { Btn, Notice } from "../ui/primitives.jsx";

/** Keep the recovery action beside the missing content, with one read at a time. */
export function ReadFailure({ retry, children = "暂时读不到这些内容。" }) {
  const [busy, setBusy] = useState(false);
  const again = async () => {
    setBusy(true);
    try {
      await retry();
    } finally {
      setBusy(false);
    }
  };
  return (
    <Notice tone="warn" action={<Btn small disabled={busy} onClick={again}>{busy ? "正在读取…" : "重试"}</Btn>}>
      {children}
    </Notice>
  );
}
