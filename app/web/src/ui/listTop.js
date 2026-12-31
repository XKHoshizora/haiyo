import { useLayoutEffect, useRef } from "react";

/**
 * The ref of a list that shows from its top once `by` — what its rows are chosen by: the kind pressed, the words searched — is another.
 * (Scrolled far down, the shorter list was otherwise met at its end, or somewhere in its middle.) A list drawn anew keeps the place it is given.
 */
export function useTopWhenChosen(by) {
  const list = useRef(null);
  const was = useRef(by);
  useLayoutEffect(() => {
    if (was.current === by) return;
    was.current = by;
    if (list.current) list.current.scrollTop = 0;
  }, [by]);
  return list;
}
