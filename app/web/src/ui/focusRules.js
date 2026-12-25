// Where the focus may go, and the one fallback chain used whenever what had it went away (a dialog that closed, a row that was
// removed, a page that changed): ui/layers.js, ui/routeFocus.js. The focus is never left on <body>.

/**
 * On screen and reachable: connected, drawn (not under `display: none`), not inside an inert part of the page, nor inside one kept from
 * screen readers (the empty line at a chat's foot took the focus, and its outline, when a field above it went away).
 */
export const shown = (el) => el instanceof HTMLElement && el.isConnected && el.getClientRects().length > 0 && !el.closest('[inert], [aria-hidden="true"]');
/** The focus is nowhere a person can see: on <body>, or on something hidden, removed or made inert. */
export const lost = () => document.activeElement === document.body || !shown(document.activeElement);

/** Focuses `el` if it is shown (a heading, an item or a box takes it with tabindex="-1"); whether it now has the focus. */
export function focusOn(el) {
  if (!shown(el)) return false;
  if (!el.matches("a[href], button, input, select, textarea, [tabindex]")) el.setAttribute("tabindex", "-1");
  el.focus({ preventScroll: true });
  return document.activeElement === el;
}

/** A view's heading, else its first control, else the view itself. */
export function focusView(view) {
  if (!shown(view)) return false;
  return focusOn(view.querySelector("h1, h2")) || focusOn(view.querySelector("button:not([disabled]), a[href], input:not([disabled]), textarea:not([disabled]), select:not([disabled])")) || focusOn(view);
}

/** What a person writes in. */
export const FIELDS = 'textarea, input:not([type="checkbox"]):not([type="radio"]):not([type="range"])';

/**
 * The box of the chat `view`, the cursor after what is written in it already; whether it has the focus now. Not while the person is writing
 * elsewhere, nor where another field of the chat holds words (a search in it, a form not sent yet): those are what they are at. Where there is
 * no box, or a closed one, or a dialog lies over it, nothing takes the focus.
 */
export function focusBox(view) {
  const box = view?.querySelector(".composer textarea:not([readonly])");
  if (!shown(box)) return false;
  const elsewhere = (el) => el !== box && el.matches(FIELDS) && shown(el);
  if (elsewhere(document.activeElement) || [...view.querySelectorAll(FIELDS)].some((el) => el.value !== "" && elsewhere(el))) return false;
  if (!focusOn(box)) return false;
  box.setSelectionRange(box.value.length, box.value.length);
  return true;
}

/** A container that names itself: its heading, else the container when it has a name of its own (a labelled list or region). */
function focusNamed(box) {
  if (!shown(box)) return false;
  if (focusOn(box.querySelector("h1, h2, h3"))) return true;
  const named = box.hasAttribute("aria-label") || box.hasAttribute("aria-labelledby");
  return named && focusOn(box);
}

/** The containers of `el`, nearest first (where the focus goes when `el` itself is gone): its list, its section, its column… */
export function anchorsOf(el) {
  const out = [];
  for (let node = el?.parentElement; node && node !== document.body; node = node.parentElement) out.push(node);
  return out;
}

/** The items beside the one `el` sits in (the next first): where the focus goes when that item itself is removed. */
export function neighboursOf(el) {
  const item = el?.closest?.("li");
  return item ? [item.nextElementSibling, item.previousElementSibling].filter(Boolean) : [];
}

/** The page's own heading: the page shown beside or instead of the list, else the list. */
const pageViews = () => [document.querySelector(".main-col"), document.querySelector(".list-col"), document.querySelector("main")];

/**
 * The one chain: the first of `candidates` that is shown and outside `away` (a layer that is closing); else the item beside the one
 * that went (`neighbours`); else the nearest of `anchors` that is still there and names itself (its heading, or a labelled list or
 * region); else the page's heading. Never a control picked only for being first. Returns whether something took the focus.
 */
export function restoreFocus({ candidates = [], neighbours = [], anchors = [], away = null }) {
  for (const el of candidates) if (el instanceof HTMLElement && !away?.contains(el) && focusOn(el)) return true;
  for (const item of neighbours) if (!away?.contains(item) && focusOn(item)) return true;
  for (const box of anchors) if (!away?.contains(box) && focusNamed(box)) return true;
  for (const view of pageViews()) if (focusView(view)) return true;
  return false;
}
