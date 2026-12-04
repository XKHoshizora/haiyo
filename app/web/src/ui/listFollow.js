// A message list whose own box changed size (the keyboard shortening or giving back the chat's height, the header growing a line, the search bar): where its
// scroll position goes. Pure; pages/ChatView.jsx reads the geometry in its ResizeObserver and writes what this says.
//
// Safari, iOS 27.2 (2026-12-05, design 3): the shell given its full height back at the keyboard's close, the list grew by ~260pt and its messages did not
// move — the last one stayed where it was with the keyboard up, the room under it empty, for good. The engine had already brought `scrollTop` within the
// taller box (a read of it, and so a write of the same end, is the end already), but the platform's scroller was never told: writing the end again changed
// nothing. A list at its end that grew is therefore put one pixel short of its end and then at it, in the same task (never painted between): a real change
// of position that the scroller is sent.

/** The geometry read: `top` scrollTop, `height` scrollHeight, `client` clientHeight. A hidden list (client 0) is no reading. */
export const listGeometry = (list) => ({ top: list.scrollTop, height: list.scrollHeight, client: list.clientHeight });

/**
 * Where the list goes after its box changed from `was` (the last reading, or null) to `now`; `following` it follows the newest messages. A list that was
 * at its end (following, or within 1px of its end at the last reading) goes to its end: `{top, end: true, nudge}`, `nudge` when its box grew (write
 * `top - 1` first). A list scrolled up keeps its first rows where they were: null when nothing needs writing, else (the taller box cannot hold its old
 * position) the end, nudged too.
 */
export function afterListResize(was, now, following) {
  const end = Math.max(0, now.height - now.client);
  const known = Boolean(was) && was.client > 0;
  const grew = known && now.client > was.client + 0.5;
  const atEnd = following || (known && was.height - was.top - was.client <= 1);
  if (atEnd) return { top: end, end: true, nudge: grew && end >= 1 };
  if (known && grew && was.top > end + 0.5) return { top: end, end: true, nudge: end >= 1 };
  return null;
}
