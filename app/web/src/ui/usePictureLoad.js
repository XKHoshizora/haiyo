// A picture of the chat that did not load (a phone in a lift, a passing failure of the site) is not a file that is gone: it can be asked for
// again, and is asked for again by itself when the connection is back. Only the service's own word makes it unavailable.
import { useEffect, useRef, useState } from "react";
import { useStore } from "../data/store.jsx";
import { headExists } from "../api/http.js";

/** Calls `again` whenever the connection is back: what did not come while it was gone is asked for by itself. (Outside the app there is none.) */
export function useBackAgain(again) {
  const live = useStore()?.state.connection === "live";
  useEffect(() => {
    if (live) again();
  }, [live]);
}

/**
 * For the `<img>` of `url`: `fault` — null while it loads or shows, `failed` (it can be asked for `again`), `gone` (the service says so);
 * `onError` for the image. While there is a fault the image is not drawn: drawn anew, the browser asks for it anew.
 */
export function usePictureLoad(url) {
  const [fault, setFault] = useState(null);
  /** The try on now: an answer about an earlier one says nothing of it. */
  const attempt = useRef(0);
  const again = () => {
    attempt.current += 1;
    setFault((was) => (was === "failed" ? null : was));
  };
  useBackAgain(again);
  const onError = () => {
    setFault("failed");
    const mine = attempt.current;
    // (An image tells nobody why it did not load. Asked for again meanwhile, it says so itself if it fails once more.)
    headExists(url).then((there) => {
      if (there === false && mine === attempt.current) setFault("gone");
    });
  };
  return { fault, onError, again };
}
