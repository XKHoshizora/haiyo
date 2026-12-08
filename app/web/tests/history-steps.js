// A step of jsdom's history is not one task but a chain of them (History.back → SessionHistory: two queued tasks, then the popstate),
// and the app's history may take steps of its own after it (each another popstate). A fixed wait after a step is outrun by that chain
// whenever a busy machine holds the event loop past it — a whole web run's load flake (tests/layers.test.jsx, tests/app-history.test.jsx).
// These wait for the popstates themselves.
import { act, waitFor } from "@testing-library/react";

/**
 * Runs `move` (a step of the history: `history.back()`, a click that closes a dialog, …) and resolves once `pops` popstates have come
 * since — the browser's own step and each step the app's history then takes itself; `pops` may be a function, asked right after `move`
 * (whether it stepped at all). (5 s: a bound, not a wait — it ends at the popstate; the files' other waits allow as much.)
 */
export async function historySteps(move, pops = 1) {
  let heard = 0;
  const hear = () => {
    heard += 1;
  };
  window.addEventListener("popstate", hear);
  try {
    act(move);
    const want = typeof pops === "function" ? pops() : pops;
    await waitFor(
      () => {
        if (heard < want) throw new Error(`${want} popstate(s) awaited, ${heard} heard`);
      },
      { timeout: 5_000 },
    );
  } finally {
    window.removeEventListener("popstate", hear);
  }
}
