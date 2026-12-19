import { useEffect, useState } from "react";
import { isEscape } from "./keys.js";

/** A second click confirms. Leaving the button, pressing Escape or waiting cancels. */
export function useConfirmClick(onConfirm) {
  const [sure, setSure] = useState(false);
  useEffect(() => {
    if (!sure) return undefined;
    const timer = setTimeout(() => setSure(false), 4000);
    return () => clearTimeout(timer);
  }, [sure]);
  const click = () => {
    if (!sure) return setSure(true);
    setSure(false);
    onConfirm();
  };
  const handlers = {
    onClick: click,
    onBlur: () => setSure(false),
    onKeyDown: (e) => {
      if (!sure || !isEscape(e)) return;
      // (The Esc is spent here: a dialog round the button does not close as well.)
      e.preventDefault();
      setSure(false);
    },
  };
  return { sure, handlers };
}
