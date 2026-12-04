// The keyboard readout (`?kbdebug=1`, ui/kbdFlags.js): a small box at the top-left of what is on screen, under the status bar, above everything, that
// says in numbers what the viewports and the composer's controller report — so that a screenshot from a real phone shows what WebKit said. It works in
// both modes (`kbd 0` as before design 3, `kbd 3`). It never takes a pointer or the focus, is drawn outside the app (a fixed box at the end of the
// body, moved by a transform), and reads the page only: no text of the page, numbers and our own labels. Updated at every visual-viewport resize and
// scroll, window resize and scroll, focusin / focusout, touchstart / touchend, and once per animation frame while a text field has the focus.
//
// Lines (the legend in the report, fix-kbd3-report.md "Dark re-land"):
//   kbd M            M: the mode, 0 (as before design 3) or 3 (design 3)
//   vv H T S         visualViewport height, offsetTop, scale
//   ih I ch C sy Y   window.innerHeight, documentElement.clientHeight, window.scrollY
//   ta T B           the composer textarea's rect top and bottom (- : none on screen)
//   lift L cyc K fb F  the lift on (1) / off (0); the last keyboard cycle's class (- / visual / layout); this session's fallback (1) or not (0)
//   frm W H kb D     the shell's inline frame written (1) or not (0), its height (-: none); data-keyboard on the shell (1/0)
//   net N            the safety net's reveal resets (this page's life)
//   t MS rz R        ms since the last focusin (-: none yet); visualViewport resize events since that focusin
import { composerKeyboardState } from "./composerKeyboard.js";

const editable = (el) => el instanceof HTMLElement && (el.matches("input, textarea, select") || el.isContentEditable);
const n = (v, digits = 0) => (typeof v === "number" && Number.isFinite(v) ? v.toFixed(digits) : "-");

/** The readout's lines now. `since`: {focusAt, resizes}; `mode` 0 or 3. */
export function readout(mode, since) {
  const vv = window.visualViewport;
  const shell = document.querySelector(".app");
  const ta = document.querySelector(".composer textarea");
  const r = ta && ta.getClientRects().length > 0 ? ta.getBoundingClientRect() : null;
  const k = composerKeyboardState();
  const framed = Boolean(shell?.hasAttribute("data-frame"));
  const height = shell?.style.height ? parseFloat(shell.style.height) : null;
  return [
    `kbd ${mode}`,
    `vv ${n(vv?.height, 1)} ${n(vv?.offsetTop, 1)} ${n(vv?.scale, 2)}`,
    `ih ${n(window.innerHeight)} ch ${n(document.documentElement.clientHeight)} sy ${n(window.scrollY, 1)}`,
    `ta ${r ? n(r.top, 1) : "-"} ${r ? n(r.bottom, 1) : "-"}`,
    `lift ${k.lifted ? 1 : 0} cyc ${k.lastCycle ?? "-"} fb ${k.fallback ? 1 : 0}`,
    `frm ${framed ? 1 : 0} ${height !== null ? n(height, 1) : "-"} kb ${shell?.hasAttribute("data-keyboard") ? 1 : 0}`,
    `net ${n(Number(shell?.getAttribute("data-reveal-resets") ?? k.resets))}`,
    `t ${since.focusAt === null ? "-" : n(performance.now() - since.focusAt)} rz ${since.resizes}`,
  ];
}

/** Draws the readout (once per page; `mode` the keyboard mode). Returns its stop (tests). */
export function startKbdDebug(mode) {
  if (typeof document === "undefined" || document.querySelector("[data-kbd-debug]")) return () => {};
  const box = document.createElement("div");
  box.setAttribute("data-kbd-debug", "");
  box.setAttribute("aria-hidden", "true");
  Object.assign(box.style, {
    position: "fixed",
    top: "calc(env(safe-area-inset-top) + 4px)",
    left: "4px",
    zIndex: "2147483647",
    pointerEvents: "none",
    userSelect: "none",
    font: "10px/1.3 ui-monospace, Menlo, monospace",
    whiteSpace: "pre",
    color: "#fff",
    background: "rgba(0, 0, 0, 0.72)",
    padding: "3px 5px",
    borderRadius: "4px",
    transformOrigin: "0 0",
  });
  document.body.appendChild(box);
  const since = { focusAt: null, resizes: 0 };
  let frame = 0;
  const draw = () => {
    const vv = window.visualViewport;
    // On what is on screen: the visible part's corner (a panned page would carry a box fixed to the layout viewport off the top).
    box.style.transform = vv ? `translate(${vv.offsetLeft}px, ${vv.offsetTop}px)` : "";
    box.textContent = readout(mode, since).join("\n");
  };
  const tick = () => {
    frame = 0;
    draw();
    if (editable(document.activeElement)) frame = requestAnimationFrame(tick);
  };
  const loop = () => {
    if (!frame) frame = requestAnimationFrame(tick);
  };
  const focusIn = (e) => {
    since.focusAt = performance.now();
    since.resizes = 0;
    draw();
    if (editable(e.target)) loop();
  };
  const resized = () => {
    since.resizes += 1;
    draw();
  };
  const vv = window.visualViewport;
  vv?.addEventListener("resize", resized);
  vv?.addEventListener("scroll", draw);
  window.addEventListener("resize", draw);
  window.addEventListener("scroll", draw, { passive: true });
  document.addEventListener("focusin", focusIn, true);
  document.addEventListener("focusout", draw, true);
  document.addEventListener("touchstart", draw, { capture: true, passive: true });
  document.addEventListener("touchend", draw, { capture: true, passive: true });
  draw();
  if (editable(document.activeElement)) loop();
  return () => {
    if (frame) cancelAnimationFrame(frame);
    vv?.removeEventListener("resize", resized);
    vv?.removeEventListener("scroll", draw);
    window.removeEventListener("resize", draw);
    window.removeEventListener("scroll", draw);
    document.removeEventListener("focusin", focusIn, true);
    document.removeEventListener("focusout", draw, true);
    document.removeEventListener("touchstart", draw, { capture: true });
    document.removeEventListener("touchend", draw, { capture: true });
    box.remove();
  };
}
