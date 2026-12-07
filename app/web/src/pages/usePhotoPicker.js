import { useEffect, useRef, useState } from "react";
import { useStore } from "../data/store.jsx";
import { pickProblem } from "../ui/avatarCrop.js";
import { PICK_MAX_PIXEL, pickPhoto, shellOffers } from "../shell/bridge.js";
import { lost, shown } from "../ui/focusRules.js";

/** What the line under the buttons says when the shell's picker failed: its answer came too late to open the file input, the next press does. */
export const PICK_AGAIN = "没能打开相册，再点一次";
/**
 * How long after asking the shell for a photo a press does nothing (ms): the system's picker covers the page within a second, so a press on the
 * page after this means it never appeared — that press opens the file input, and the shell's answer, should it still come, is dropped.
 */
export const PICK_GRACE_MS = 3_000;

/**
 * Choosing one picture, as the avatar editor and the look's field (形象) both do: the file input, or — inside our iOS shell that offers it —
 * the system's photo picker (`photo.pick`, scaled to `maxPixel` on its long side). A file that cannot be started from (`pickProblem`: not a
 * picture, over 20 MB) is refused with its sentence, shown twice: in the line under the buttons (`error`), which stays, and as a notice — on
 * a phone the line is small and, coming back from the photo picker, easy to take for "nothing happened". A file that may be tried goes to
 * `onFile(file)`.
 *
 * Returns `{inputRef, browseRef, choose, browse, error, setError, unreadable}`: the hidden file input's ref and its `onChange` (`choose`),
 * the button that opens the picker (`browseRef`, `browse`), the line's sentence and its setter, and `unreadable()` — the photo the shell
 * gave could not be decoded after all (it passed the bridge's checks, not the decoder): the next press opens the file input.
 */
export function usePhotoPicker({ maxPixel = PICK_MAX_PIXEL, onFile }) {
  const { dispatch } = useStore();
  const [error, setError] = useState("");
  const inputRef = useRef(null);
  const browseRef = useRef(null);
  const picking = useRef(null); // {since, before}: the shell's picker was asked for at `since`, the focus on `before` then
  const inputNext = useRef(false); // the shell's picker failed: the next press opens the file input
  const fromShell = useRef(false); // the file given on came from the shell's picker
  const alive = useRef(true);
  const take = useRef(onFile);
  take.current = onFile;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  /** A picked file (from the file input or, `shell`, the shell's picker): refused with a reason, or given on. */
  const consider = (file, shell) => {
    const problem = pickProblem(file);
    setError(problem);
    // Read out once: by the notice (the line is no alert of its own), every time, also for the same file picked again.
    if (problem) dispatch({ type: "toast", text: problem });
    else {
      fromShell.current = shell;
      take.current(file);
    }
  };

  const choose = (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) consider(file, false);
  };

  const unreadable = () => {
    if (fromShell.current) inputNext.current = true;
  };

  // Inside our iOS shell that offers it, the shell shows the system's photo picker (one tap to choose; WebKit's own panel asks to confirm a
  // single photo again on iOS 27). Its answer comes after the press's user activation has ended, so a failure cannot open the file input then:
  // the line under the buttons says to press again, and that press opens the file input. Everywhere else: the file input, as always.
  const browse = () => {
    const pending = picking.current;
    if (pending) {
      // A second press while the picker is up does nothing; one after PICK_GRACE_MS means the picker never appeared: the file input,
      // and the shell's answer is no longer awaited.
      if (Date.now() - pending.since < PICK_GRACE_MS) return;
      picking.current = null;
    } else if (!inputNext.current && shellOffers("photo.pick")) {
      pickFromShell();
      return;
    }
    inputNext.current = false;
    setError((e) => (e === PICK_AGAIN ? "" : e));
    inputRef.current?.click();
  };

  const pickFromShell = async () => {
    const pending = { since: Date.now(), before: document.activeElement };
    picking.current = pending;
    let result;
    try {
      result = await pickPhoto({ maxPixel });
    } catch {
      result = { fallback: true };
    }
    // Gone, or a later press took the file input instead: the answer is stale.
    if (!alive.current || picking.current !== pending) return;
    picking.current = null;
    const opener = browseRef.current;
    // The layout no longer draws the button (the page beside the list, gone in one column): nothing of the answer is applied — a dialog
    // would open over another page.
    if (!shown(opener)) return;
    if (result.file) {
      consider(result.file, true);
      return;
    }
    if (!result.cancelled) {
      inputNext.current = true;
      setError(PICK_AGAIN);
      dispatch({ type: "toast", text: PICK_AGAIN }); // read out (the line is no alert of its own), as a refused file is
    }
    // Back to the button only when the focus is where it was, or lost: not taken from a field the person went on to meanwhile.
    if (document.activeElement === pending.before || lost()) opener.focus();
  };

  return { inputRef, browseRef, choose, browse, error, setError, unreadable };
}
