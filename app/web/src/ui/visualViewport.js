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
 * The app's own frame (the shell, `.app`) for the visible part `vv`: the keyboard's frame (`frameFor`) when the page is not zoomed, `null` otherwise. On iOS the
 * keyboard shrinks the visual viewport and not the layout one, so a shell `100dvh` high runs on under the keyboard, and Safari pans the visible part down to the
 * focused field — the shell's first row, the chat's header, leaves the screen. Fixed to the visible part instead (its top at `offsetTop`, its height the
 * visible height), the header stays its first row and the message list, the one scroller between header and composer, is what gets shorter. `keyboard`:
 * the visible part ends above the window's bottom (the keyboard stands there, so the bottom needs no home-indicator room). Where the layout viewport
 * itself shrinks (Android Chrome resizing for the keyboard) and on a desktop the visible part is the whole window: `null`, the stylesheet's size. A pinch
 * zoom is the person's own: never undone by a counter-scale of the whole app (`null` too).
 */
export function screenFrameFor(vv, windowHeight) {
  if (!vv || Math.abs(vv.scale - 1) >= 0.01) return null;
  const frame = frameFor(vv, windowHeight);
  if (!frame) return null;
  return { ...frame, keyboard: vv.offsetTop + vv.height < windowHeight - 1 };
}

const LAYER_PROPERTIES = ["position", "inset", "left", "top", "width", "height", "transform", "transformOrigin"];

/**
 * Keeps the element `ref` points at on the visible part: its style is written directly at each visual-viewport `resize` and `scroll` (not through
 * React state: a state update per scroll event renders a frame late on iOS, where the viewport moves while the person drags), `data-frame` marks it
 * while it differs from the window (`data-keyboard` too while the style says `keyboard`), and the properties go again when the visible part is the
 * whole window. `styleFor(vv, windowHeight)`: the style — `layerStyleFor` for a layer, `screenFrameFor` for the app's shell.
 */
export function useVisibleLayer(ref, styleFor = layerStyleFor) {
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return undefined;
    const apply = () => {
      const el = ref.current;
      if (!el) return;
      const style = styleFor(vv, window.innerHeight);
      for (const key of LAYER_PROPERTIES) el.style[key] = style && key in style ? (typeof style[key] === "number" ? `${style[key]}px` : style[key]) : "";
      if (style) el.setAttribute("data-frame", "");
      else el.removeAttribute("data-frame");
      if (style?.keyboard) el.setAttribute("data-keyboard", "");
      else el.removeAttribute("data-keyboard");
    };
    apply();
    vv.addEventListener("resize", apply);
    vv.addEventListener("scroll", apply);
    // A rotation changes the window itself: its own events recompute too (the visual viewport's may come after, or not at all).
    window.addEventListener("resize", apply);
    window.addEventListener("orientationchange", apply);
    return () => {
      vv.removeEventListener("resize", apply);
      vv.removeEventListener("scroll", apply);
      window.removeEventListener("resize", apply);
      window.removeEventListener("orientationchange", apply);
    };
  }, [ref, styleFor]);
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
