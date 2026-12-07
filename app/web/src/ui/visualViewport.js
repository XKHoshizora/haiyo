// A layer that must cover what the person sees (the image viewer) is `position: fixed` against the LAYOUT viewport; when the
// page is pinch-zoomed (or Safari's toolbar or the keyboard moves the visible part) that is not the part on screen, and the
// layer's bar ends up outside it. `boxFor` gives the style that puts the layer on the visible part at its normal size.
import { useEffect, useState } from "react";

/**
 * The style of a fixed layer so that it covers exactly the visual viewport `vv` ({scale, offsetLeft, offsetTop, width, height},
 * as `window.visualViewport` has them): placed at the visible part's corner, as large as the layout viewport, then shrunk by the
 * zoom so that on screen it is as large as the visible part. `null` when the page is not zoomed and not moved: `inset: 0` is right.
 */
export function boxFor(vv) {
  if (!vv) return null;
  const { scale, offsetLeft, offsetTop, width, height } = vv;
  if (Math.abs(scale - 1) < 0.01 && Math.abs(offsetLeft) < 0.5 && Math.abs(offsetTop) < 0.5) return null;
  const round = (n) => Math.round(n * 100) / 100;
  const k = Math.abs(scale - 1) < 0.01 ? 1 : scale;
  return {
    position: "fixed",
    inset: "auto",
    left: round(offsetLeft),
    top: round(offsetTop),
    width: round(width * k),
    height: round(height * k),
    transform: `scale(${round(1 / k)})`,
    transformOrigin: "0 0",
  };
}

/**
 * The style of a fixed layer that is exactly the visible part's size and place when the visible part is smaller than the window — the keyboard is
 * up (the layout viewport keeps its height, the visual one shrinks) or the browser panned it. `null` while it is the whole window. Not for a zoomed page.
 */
export function frameFor(vv, windowHeight) {
  if (!vv) return null;
  const { offsetLeft, offsetTop, width, height } = vv;
  if (Math.abs(height - windowHeight) < 1 && Math.abs(offsetLeft) < 0.5 && Math.abs(offsetTop) < 0.5) return null;
  const round = (n) => Math.round(n * 100) / 100;
  return { position: "fixed", inset: "auto", left: round(offsetLeft), top: round(offsetTop), width: round(width), height: round(height) };
}

/** The style of a layer that covers the visible part: the zoom-aware box when the page is pinch-zoomed, else the keyboard's frame; null when it is the whole window. */
export function layerStyleFor(vv, windowHeight) {
  if (!vv) return null;
  return Math.abs(vv.scale - 1) >= 0.01 ? boxFor(vv) : frameFor(vv, windowHeight);
}

/**
 * A bottom sheet's height and place for the visible part `vv`: what its content needs (`natural`) up to 85% of what is visible, else 72% (at most 560px); at least 200px or all there is. It stands on
 * the visible part's bottom edge — with the keyboard up that is the keyboard's top edge, so no row of the sheet is under it. `keyboard`: the
 * visible part is smaller than the window (the sheet then needs no room for the home indicator). `null` without a visual viewport or when the page is
 * zoomed (the stylesheet's own size then).
 */
export function sheetFrameFor(vv, windowHeight, natural = null) {
  if (!vv || Math.abs(vv.scale - 1) >= 0.01) return null;
  const floor = Math.min(vv.height, 200);
  // Given what the content needs, as tall as that (so every row is shown) up to 85% of the visible part; else 72%, at most 560px.
  const height = natural > 0 ? Math.max(floor, Math.min(Math.round(vv.height * 0.85), Math.round(natural))) : Math.max(floor, Math.min(560, Math.round(vv.height * 0.72)));
  const bottom = Math.max(0, Math.round(windowHeight - (vv.offsetTop + vv.height)));
  return { height, bottom, keyboard: bottom > 0 || vv.height < windowHeight - 1 };
}

/**
 * The app's own frame (the shell, `.app`) for the visible part `vv`: for every field in the "old" keyboard mode (ui/kbdFlags.js), and in "design3" while a field
 * OTHER than the chat's composer has the focus (the composer's is then `composerFrameFor`, ui/composerKeyboard.js): the keyboard's frame (`frameFor`) when the page is not zoomed, `null` otherwise. On iOS the keyboard shrinks
 * the visual viewport and not the layout one, and Safari pans the visible part down to the focused field; fixed to the visible part (its top at `offsetTop`,
 * its height the visible height) the shell's first row stays on screen. `keyboard`: the visible part is shorter than the window (no home indicator stands on
 * the keyboard's top edge). Where the layout viewport itself shrinks and on a desktop the visible part is the whole window: `null`, the stylesheet's size.
 * A pinch zoom is the person's own: never undone by a counter-scale of the whole app (`null` too).
 */
export function screenFrameFor(vv, windowHeight) {
  if (!vv || Math.abs(vv.scale - 1) >= 0.01) return null;
  const frame = frameFor(vv, windowHeight);
  if (!frame) return null;
  return { ...frame, keyboard: vv.height < windowHeight - 1 };
}

// ───────── the chat composer and the on-screen keyboard (design 3, fix-kbd3-design.md; the controller is ui/composerKeyboard.js)
// The keyboard never scrolls the document: the shell keeps `top: 0` and only its HEIGHT follows the visual viewport's; `offsetTop` positions nothing.

/** Where the lifted composer's top goes: this fraction of the visible height down (the design's "~1/3"). */
export const LIFT_TOP = 1 / 3;
/**
 * …and its bottom no lower than this fraction (a box drawn tall, up to 360px, is lifted further): WebKit reveals the caret, which is at the box's end on the
 * opening tap, and the keyboard (336pt of an 874pt iPhone, more with the candidate bar) never reaches the visible part's upper half.
 */
export const LIFT_BOTTOM = 1 / 2;
/**
 * A change of a viewport's height smaller than this is not a keyboard (Safari's toolbar collapsing is ~50–80px; the smallest on-screen keyboard, a
 * hardware keyboard's shortcut bar aside, is well over 200px): a cycle that changed less is left unclassified.
 */
export const KEYBOARD_MIN_PX = 120;

/**
 * How far up (px, ≥ 0) the composer's box `{top, height}` (layout coordinates) is translated for the opening tap so that it lies in the part the keyboard
 * will not cover — the visible part now, `visualHeight` high from `visualTop` (0 unless the page is panned; a keyboard already up for another field): its top
 * at LIFT_TOP of it, its bottom no lower than LIFT_BOTTOM, never above its top. 0: it is there already (no lift).
 */
export function liftOffset(box, visualHeight, visualTop = 0) {
  const target = visualTop + Math.max(0, Math.min(visualHeight * LIFT_TOP, visualHeight * LIFT_BOTTOM - box.height));
  return Math.max(0, Math.round(box.top - target));
}

/**
 * The layout viewport's height with no keyboard, for one window width (an orientation), after a new reading `height` taken while no text field has the focus
 * (`was`: the one kept, or undefined): a larger or slightly smaller one replaces it (a toolbar), one smaller by a keyboard or more does not (a web view still
 * short in the moment after a dismissal).
 */
export function nextClosedLayout(was, height) {
  return was === undefined || height >= was || was - height < KEYBOARD_MIN_PX ? height : was;
}

/**
 * Whether the chat drops its bottom safe-area padding (the home indicator's 34pt): the visible part is shorter than the layout viewport (the keyboard's top edge
 * is the shell's bottom), or the layout viewport is shorter than its keyboard-closed height at this width (`layoutClosed`: a web view or a browser sized to
 * the keyboard; kept across focus transfers, and per orientation, so a rotation never compares with the other one).
 */
export function paddingDropped(visualHeight, layoutHeight, layoutClosed) {
  return visualHeight < layoutHeight - 1 || (layoutClosed > 0 && layoutHeight < layoutClosed - 1);
}

/**
 * The shell's frame while the chat's composer has the focus: `top: 0` always, its height the visible height — at every reading, by any amount, never
 * compared with a threshold (the dark re-land: a shrink the frame ignores is a composer under the keys). Never taller than the layout height
 * (`layoutHeight`: a web view sized to the keyboard is shorter before its visual viewport says so). `null` without a visual viewport or on a pinch-zoomed
 * page. `layoutClosed`: `paddingDropped`'s. `top`: 0, but for a pan the browser keeps restoring (composerKeyboard.js `settlePan`: the shell then follows it).
 */
export function composerFrameFor(vv, layoutHeight, layoutClosed, top = 0) {
  if (!vv || Math.abs(vv.scale - 1) >= 0.01) return null;
  const keyboard = paddingDropped(vv.height, layoutHeight, layoutClosed);
  const round = (n) => Math.round(n * 100) / 100;
  return { position: "fixed", inset: "auto", left: 0, top: round(top), width: round(vv.width), height: round(Math.min(vv.height, layoutHeight)), keyboard };
}

/**
 * What one keyboard cycle of the composer (focus to focus gone) showed: `"layout"` the layout viewport shrank by a keyboard (a web view sized to it, Android's
 * `resizes-content`), `"visual"` only the visual one did (iOS, Android's default `resizes-visual`), `null` nothing a keyboard does (a hardware or floating
 * keyboard, a desktop) or nothing comparable (the page was zoomed, or rotated: the window's width changed). `cycle`: `{layoutAtFocus, minLayout,
 * visualAtFocus, minVisual, zoomed, rotated}`.
 */
export function keyboardCycleOf(cycle) {
  if (!cycle || cycle.zoomed || cycle.rotated) return null;
  if (cycle.layoutAtFocus - cycle.minLayout >= KEYBOARD_MIN_PX) return "layout";
  if (cycle.visualAtFocus - cycle.minVisual >= KEYBOARD_MIN_PX) return "visual";
  return null;
}

const LAYER_PROPERTIES = ["position", "inset", "left", "top", "width", "height", "transform", "transformOrigin"];

/**
 * Writes `style` (a frame of the functions above, or `null`) on `el` unless it is `written` (the key returned by the last write): the properties it has, the
 * others cleared; `data-frame` while it places the element, `data-keyboard` while it says `keyboard`. Returns the key written.
 */
export function writeFrame(el, style, written = null) {
  const key = style ? JSON.stringify(style) : "";
  if (key === written) return written;
  for (const prop of LAYER_PROPERTIES) el.style[prop] = style && prop in style ? (typeof style[prop] === "number" ? `${style[prop]}px` : style[prop]) : "";
  if (style?.position) el.setAttribute("data-frame", "");
  else el.removeAttribute("data-frame");
  if (style?.keyboard) el.setAttribute("data-keyboard", "");
  else el.removeAttribute("data-keyboard");
  return key;
}

/**
 * Keeps the element `ref` points at on the visible part: its style is written directly at each visual-viewport `resize` and `scroll` (not through
 * React state: a state update per scroll event renders a frame late on iOS, where the viewport moves while the person drags), `data-frame` marks it
 * while it differs from the window (`data-keyboard` too while the style says `keyboard`), and the properties go again when the visible part is the
 * whole window. `styleFor(vv, windowHeight)`: the style — `layerStyleFor` for a layer, `screenFrameFor` for the app's shell (the "old" keyboard mode; in
 * "design3" the shell has its own hook, ui/composerKeyboard.js `useShellFrame`, in "plain" ui/plainShell.js). The events of a frame (the visual viewport's resize and scroll come in pairs, the window's own too) are gathered into one write just
 * before the next paint, and a frame equal to the one written is not written again (`writeFrame`). `enabled` false: nothing (the shell in another mode).
 */
export function useVisibleLayer(ref, styleFor = layerStyleFor, enabled = true) {
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv || !enabled) return undefined;
    let written = null;
    let pending = 0;
    const apply = () => {
      pending = 0;
      const el = ref.current;
      if (!el) return;
      written = writeFrame(el, styleFor(vv, window.innerHeight), written);
    };
    const schedule = () => {
      if (!pending) pending = requestAnimationFrame(apply);
    };
    apply();
    vv.addEventListener("resize", schedule);
    vv.addEventListener("scroll", schedule);
    // A rotation changes the window itself: its own events recompute too (the visual viewport's may come after, or not at all).
    window.addEventListener("resize", schedule);
    window.addEventListener("orientationchange", schedule);
    return () => {
      if (pending) cancelAnimationFrame(pending);
      vv.removeEventListener("resize", schedule);
      vv.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("orientationchange", schedule);
    };
  }, [ref, styleFor, enabled]);
}

/** `boxFor` of the window's visual viewport, kept current while the person pinches or scrolls it. */
export function useVisualViewportBox() {
  const [box, setBox] = useState(() => boxFor(typeof window === "undefined" ? null : window.visualViewport));
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return undefined;
    const update = () => setBox(boxFor(vv));
    update();
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    return () => {
      vv.removeEventListener("resize", update);
      vv.removeEventListener("scroll", update);
    };
  }, []);
  return box;
}
