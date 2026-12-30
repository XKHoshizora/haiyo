// What the signed-in page does with the iOS shell (bridge.js is the only code that talks to it): push, the socket's pause and resume, a
// tapped notification. In an ordinary browser only the last does anything: a click on a browser's notification (webPush.js) comes the same way.
import { useEffect, useState } from "react";
import { useStore } from "../data/store.jsx";
import { closeViewerEntry } from "../state/appHistory.js";
import { hereNow, navOfAddress, sameAddress } from "../state/location.js";
import { closeLayers } from "../ui/layers.js";
import { hello, inShell, on, takeOpen, watchHello, watchOpen } from "./bridge.js";
import { pushOnResume, registerPush } from "./push.js";

/** A page that loads in the background of the shell opens no socket (README, "Bridge"): it connects on `resume` or when it is shown. */
export const startsInBackground = () => inShell() && document.visibilityState === "hidden";

/**
 * AuthRoot, while the person is signed in and the app runs on `layer` (`api`: api/routes.js).
 * - `haiyo:pause` / `haiyo:resume` (and the page's own visibility, since events are hints): the socket is let go and comes back through the
 *   data layer's ordinary reconnect (data/sync.js `pause` / `resume`), which also catches up what was missed.
 * - Push: once the app is on screen — never on the sign-in page, never while the app is in the background (the system's question must not
 *   appear where nobody sees it) — the phone is registered (shell/push.js).
 */
export function useShellSession({ running, layer, api }) {
  useEffect(() => {
    if (!running || !inShell()) return undefined;
    // "In the background" means paused by the shell, not what `visibilityState` says: measured in the shell, `haiyo:pause` comes first, while the
    // page still says "visible" (`visibilitychange` to hidden follows ~0.8 s later), and `haiyo:resume` comes first on the way back, while it
    // still says "hidden" (`visible` follows ~0.15 s later). So a signal does not act: it says whether the page is paused (the last one wins), and
    // one step, `reconcile`, makes the socket match, after every signal and as often as needed (the data layer's `pause` / `resume` do nothing
    // when already paused / running). A quick bounce, a burst, or a late signal can therefore only end where the last one says.
    let paused = startsInBackground();
    let registered = false;
    const reconcile = () => (paused ? layer.pause?.() : layer.resume?.());
    const register = () => {
      if (registered || paused) return;
      registered = true;
      registerPush(api);
    };
    // `resumed`: the shell's own word that the app is back (the permission is asked again: a change made in the system's Settings is learned
    // here, and a registration that failed is tried once more).
    const say = (nowPaused, resumed = false) => {
      const was = paused;
      paused = nowPaused;
      reconcile();
      if (paused) return;
      if (resumed || was) pushOnResume(api);
      register();
    };
    const offs = [on("pause", () => say(true)), on("resume", () => say(false, true))];
    const shown = () => say(document.visibilityState !== "visible");
    document.addEventListener("visibilitychange", shown);
    register();
    return () => {
      for (const off of offs) off();
      document.removeEventListener("visibilitychange", shown);
    };
  }, [running, layer, api]);
}

/**
 * AuthRoot, while signed out: a tapped notification's path is kept for after the sign-in (`remember(path)`), the same as for a page of the app
 * opened signed out.
 */
export function useOpenWhileSignedOut(signedOut, remember) {
  useEffect(() => {
    if (!signedOut) return undefined;
    const take = () => {
      const path = takeOpen();
      if (path) remember(path);
    };
    take();
    return watchOpen(take);
  }, [signedOut, remember]);
}

/**
 * The signed-in app: a tapped notification or link (bridge.js `openPath`, already checked to be a page of the app) opens that address through
 * the app's own navigation, as a new entry, and what lay open over the page (a file, a dialog, a picture) closes: it would hide the very
 * message the person tapped. One that came before the app was ready (a cold start) was kept, and is opened as soon as this runs.
 */
export function useShellOpen() {
  const { dispatch } = useStore();
  useEffect(() => {
    const open = () => {
      const path = takeOpen();
      if (!path) return;
      closeLayers();
      // (A picture closes with its conversation; only the same one has to be told.)
      if (sameAddress(hereNow(), { path, overlay: null })) closeViewerEntry();
      const patch = navOfAddress({ path });
      // (Nor may that chat's own search go on: its results lie over its messages.)
      dispatch({ type: "nav", patch: patch.convId ? { ...patch, find: { convId: patch.convId, q: "" } } : patch });
    };
    open();
    return watchOpen(open);
  }, [dispatch]);
}

/** How the system's permission for notifications stands in the shell (`granted`, `denied`, `notDetermined`), or null: not in a shell, or not known yet. */
export function usePushPermission() {
  const [permission, setPermission] = useState(null);
  useEffect(() => {
    let alive = true;
    hello().then((info) => alive && setPermission(info?.push ?? null));
    const off = watchHello((info) => setPermission(info?.push ?? null));
    return () => {
      alive = false;
      off();
    };
  }, []);
  return permission;
}
