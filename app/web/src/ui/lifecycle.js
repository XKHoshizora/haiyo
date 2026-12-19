import { useEffect, useRef } from "react";

/** Keeps answers that arrive after the component has gone (its run moved on) from being applied. */
export function useMounted() {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
}

/** Keep the latest callback without closing again when its identity changes. */
export function useCloseWhenDisabled(enabled, onClose) {
  const closeNow = useRef(onClose);
  closeNow.current = onClose;
  useEffect(() => {
    if (!enabled) closeNow.current();
  }, [enabled]);
}
