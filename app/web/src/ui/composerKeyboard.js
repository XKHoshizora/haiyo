// The chat composer and the on-screen keyboard (design 3: .superpowers/sdd/2026-11-22-polish/fix-kbd3-design.md).
//
// Rule: the keyboard never scrolls the document. While the composer has the focus the shell (`.app`) keeps `top: 0` and only its HEIGHT follows
// `visualViewport.height`; `offsetTop` positions nothing on this path. WebKit scrolls the page to reveal a focused field only when it lies where the keyboard
// will be, so at the instant of the opening tap's focus the ONE real textarea is painted where the keyboard will not reach:
//  1. lift — on the textarea's `touchstart` (one finger, not focused yet, unless the last keyboard cycle showed a layout viewport that resizes itself) it is
//     translated up (`data-lifted`, a transform: its layout box, the composer's footprint, does not move) and made transparent;
//  2. native focus — on that gesture's `touchend` it is focused synchronously (`preventScroll`), the caret at the end of its text; a drag (more than
//     TAP_SLOP_PX) or a cancelled touch drops the lift and does nothing. Every later tap while focused is fully native (step 1 does not run);
//  3. size — while the composer's area has the focus, every visual-viewport `resize` (and the frame after the focus) writes the shell's frame
//     (`composerFrameFor`); the lift goes the first time the un-lifted box would sit inside the visible part after its geometry changed, at a key typed with it
//     inside, or LIFT_DEADLINE_MS after the focus at the latest (abort: whatever WebKit does then is accepted);
//  4. safety net — a document scroll or a panned visual viewport while the composer has the focus is scrolled back once per occurrence and counted
//     (`data-reveal-resets` on the shell; no text). Not the mechanism;
//  5. closing — the focus leaving the composer's area (its own buttons, the emoji and @ lists are inside it) gives the shell its full height and the padding
//     back at once; later `resize` events apply again.
// Focus by Tab, VoiceOver, Switch Control or code is never intercepted: no touch, no lift; steps 3–5 still apply. Every other field keeps the shell on the
// visible part as before (ui/visualViewport.js `screenFrameFor`).
import { useEffect } from "react";
import { composerFrameFor, keyboardCycleOf, liftOffset, screenFrameFor, writeFrame } from "./visualViewport.js";

/** A touch that moves farther than this (px) from where it started is a scroll or a drag, not a tap: the lift goes and nothing is focused. */
export const TAP_SLOP_PX = 10;
/** The latest the lift stays after the opening tap's focus (ms): iOS's keyboard animation is ~250ms and its resize comes at its start; this is an abort, never what decides. */
export const LIFT_DEADLINE_MS = 600;

/** The composer's keyboard cycle while its area has the focus (one at a time): the field, its area and what the viewports did since the focus. */
let session = null;
/** What the last classified cycle showed (`keyboardCycleOf`): "layout", "visual", or null (none yet: unknown counts as "lift"). */
let lastCycle = null;
/** How often the safety net scrolled a reveal back (this page's life). */
let resets = 0;
/** The lifted field: {field, offset, timer}. */
let lifted = null;
/** The shell's hook, told when a session starts or ends. */
const shells = new Set();
const tell = (what) => shells.forEach((fn) => fn(what));

const zoomed = (vv) => Boolean(vv) && Math.abs(vv.scale - 1) >= 0.01;
const visibleHeight = () => window.visualViewport?.height ?? window.innerHeight;

/** For tests and the recordings' readout: whether a session is on, the last cycle's kind, the safety net's count. */
export function composerKeyboardState() {
  return { session: Boolean(session), lastCycle, resets, lifted: Boolean(lifted) };
}
/** Tests only: forget every cycle. */
export function resetComposerKeyboard() {
  if (lifted) lower();
  session = null;
  lastCycle = null;
  resets = 0;
}

function raise(field, offset) {
  if (lifted && lifted.field !== field) lower();
  field.style.setProperty("--composer-lift", `${-offset}px`);
  field.setAttribute("data-lifted", "");
  lifted = { field, offset, timer: lifted?.field === field ? lifted.timer : 0 };
}
function lower() {
  if (!lifted) return;
  clearTimeout(lifted.timer);
  lifted.field.removeAttribute("data-lifted");
  lifted.field.style.removeProperty("--composer-lift");
  lifted = null;
}
/** Whether the lifted field's own (un-lifted) box sits inside the visible part, the shell being `top: 0` and the visible height high. */
function unliftedFits(vv) {
  const r = lifted.field.getBoundingClientRect();
  return r.top + lifted.offset >= -0.5 && r.bottom + lifted.offset <= (vv?.height ?? window.innerHeight) + 0.5;
}

function startSession(field, area) {
  const vv = window.visualViewport;
  const visual = visibleHeight();
  session = {
    field,
    area,
    layoutAtFocus: window.innerHeight,
    widthAtFocus: window.innerWidth,
    visualAtFocus: visual,
    minLayout: window.innerHeight,
    minVisual: visual,
    zoomed: zoomed(vv),
    rotated: false,
    resized: false,
    correcting: false,
  };
  tell("start");
}
function endSession() {
  const s = session;
  if (!s) return;
  session = null;
  const kind = keyboardCycleOf(s);
  if (kind) lastCycle = kind;
  if (lifted?.field === s.field) lower();
  tell("end");
}

/** What the viewports did since the focus (for the lift and for `keyboardCycleOf`). */
function sample(s, vv) {
  if (zoomed(vv)) s.zoomed = true;
  if (Math.abs(window.innerWidth - s.widthAtFocus) >= 1) s.rotated = true;
  s.minLayout = Math.min(s.minLayout, window.innerHeight);
  s.minVisual = Math.min(s.minVisual, vv.height);
  if (Math.abs(vv.height - s.visualAtFocus) >= 1 || Math.abs(window.innerHeight - s.layoutAtFocus) >= 1) s.resized = true;
}

/** The safety net: a scrolled document or a panned visual viewport is scrolled back, once per occurrence, and counted. A pinch zoom's pan is the person's own. */
function undoReveal(s, vv, shell) {
  const off = !zoomed(vv) && (Math.abs(window.scrollY) >= 0.5 || Math.abs(vv.offsetTop) >= 0.5);
  if (!off) {
    s.correcting = false;
    return;
  }
  if (s.correcting) return;
  s.correcting = true;
  resets += 1;
  shell.setAttribute("data-reveal-resets", String(resets));
  window.scrollTo(0, 0);
}

/** The lift goes once the field's own box is inside the visible part and the geometry has changed since the focus (or the keyboard was up already). */
function settleLift(s, vv) {
  if (!lifted || lifted.field !== s.field) return;
  if ((s.resized || vv.height < window.innerHeight - 1) && unliftedFits(vv)) lower();
}

/**
 * The app's shell (`.app`) on the visible part: while the composer has the focus `composerFrameFor` (top 0, the visible height, the padding rule; the safety
 * net first), else `screenFrameFor` (every other field, as before). Written directly at each visual-viewport `resize` / `scroll` and the window's own, the
 * events of a frame gathered into one write before the next paint; at the composer's focus on the next frame; at its end at once (and the stylesheet's box
 * is kept until the next resize, or another field's focus, says otherwise).
 */
export function useShellFrame(ref) {
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return undefined;
    let written = null;
    let pending = 0;
    let held = false;
    const apply = () => {
      pending = 0;
      const el = ref.current;
      if (!el) return;
      const s = session;
      if (s) {
        sample(s, vv);
        undoReveal(s, vv, el);
      }
      const style = s ? composerFrameFor(vv, window.innerHeight, s.layoutAtFocus) : held ? null : screenFrameFor(vv, window.innerHeight);
      written = writeFrame(el, style, written);
      if (s) settleLift(s, vv);
    };
    const schedule = () => {
      if (!pending) pending = requestAnimationFrame(apply);
    };
    const resized = () => {
      held = false;
      schedule();
    };
    const told = (what) => {
      if (what !== "end") {
        schedule();
        return;
      }
      held = true;
      if (pending) cancelAnimationFrame(pending);
      apply();
    };
    const focusIn = (e) => {
      if (!held || session) return;
      const t = e.target;
      if (t instanceof HTMLElement && (t.matches("input, textarea, select") || t.isContentEditable)) resized();
    };
    shells.add(told);
    apply();
    vv.addEventListener("resize", resized);
    vv.addEventListener("scroll", schedule);
    // A rotation changes the window itself: its own events recompute too (the visual viewport's may come after, or not at all); its scroll is the safety net's.
    window.addEventListener("resize", resized);
    window.addEventListener("orientationchange", resized);
    window.addEventListener("scroll", schedule, { passive: true });
    document.addEventListener("focusin", focusIn);
    return () => {
      shells.delete(told);
      if (pending) cancelAnimationFrame(pending);
      vv.removeEventListener("resize", resized);
      vv.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", resized);
      window.removeEventListener("orientationchange", resized);
      window.removeEventListener("scroll", schedule);
      document.removeEventListener("focusin", focusIn);
    };
  }, [ref]);
}

/**
 * The composer's half (pages/Composer.jsx): `fieldRef` its textarea, `areaRef` its area (the footer: its buttons, the emoji and @ lists). `enabled`: the
 * field is there. `resetKey`: a change (the conversation) drops a lift still pending.
 */
export function useComposerKeyboard(fieldRef, areaRef, { enabled = true, resetKey = null } = {}) {
  useEffect(() => {
    const field = fieldRef.current;
    const area = areaRef.current;
    if (!enabled || !field || !area) return undefined;
    /** The opening tap under way: where it started. */
    let gesture = null;
    const drop = () => {
      gesture = null;
      if (lifted?.field === field) lower();
    };
    const touchStart = (e) => {
      if (e.touches.length !== 1) {
        if (gesture) drop();
        return;
      }
      if (document.activeElement === field || field.disabled || lastCycle === "layout") return;
      const r = field.getBoundingClientRect();
      const offset = liftOffset({ top: r.top, height: r.height }, visibleHeight());
      if (offset <= 0) return;
      const t = e.touches[0];
      gesture = { x: t.clientX, y: t.clientY };
      raise(field, offset);
    };
    const touchMove = (e) => {
      if (!gesture) return;
      const t = e.touches[0];
      if (!t || Math.hypot(t.clientX - gesture.x, t.clientY - gesture.y) > TAP_SLOP_PX) drop();
    };
    const touchEnd = (e) => {
      if (!gesture) return;
      gesture = null;
      if (e.touches.length > 0) {
        drop();
        return;
      }
      // The same gesture, user activation present: the keyboard, dictation, the paste menu and VoiceOver all see this one labelled field.
      field.focus({ preventScroll: true });
      if (document.activeElement !== field) {
        drop();
        return;
      }
      const end = field.value.length;
      field.setSelectionRange(end, end);
      if (lifted?.field === field) {
        clearTimeout(lifted.timer);
        lifted.timer = setTimeout(() => {
          if (lifted?.field === field) lower();
        }, LIFT_DEADLINE_MS);
      }
    };
    // The tap's own mouse events land on what lies under the finger while the field is lifted (the field's frame): they must not take the focus back.
    const mouseDown = (e) => {
      if (lifted?.field === field && e.target !== field) e.preventDefault();
    };
    // A key typed (a hardware keyboard: no resize comes) with the field's box already inside the visible part: the lift goes at once.
    const keyDown = () => {
      if (lifted?.field === field && unliftedFits(window.visualViewport)) lower();
    };
    const focusIn = (e) => {
      if (e.target !== field || session?.field === field) return;
      if (session) endSession();
      startSession(field, area);
    };
    const focusOut = (e) => {
      if (session?.field !== field) return;
      const to = e.relatedTarget;
      if (to instanceof Node && area.contains(to)) return;
      endSession();
    };
    field.addEventListener("touchstart", touchStart, { passive: true });
    field.addEventListener("touchmove", touchMove, { passive: true });
    field.addEventListener("touchend", touchEnd);
    field.addEventListener("touchcancel", drop);
    field.addEventListener("keydown", keyDown);
    area.addEventListener("mousedown", mouseDown);
    area.addEventListener("focusin", focusIn);
    area.addEventListener("focusout", focusOut);
    // Focused before this ran (an autofocus, a remount with the focus kept): the session starts now.
    if (document.activeElement === field && session?.field !== field) startSession(field, area);
    return () => {
      field.removeEventListener("touchstart", touchStart);
      field.removeEventListener("touchmove", touchMove);
      field.removeEventListener("touchend", touchEnd);
      field.removeEventListener("touchcancel", drop);
      field.removeEventListener("keydown", keyDown);
      area.removeEventListener("mousedown", mouseDown);
      area.removeEventListener("focusin", focusIn);
      area.removeEventListener("focusout", focusOut);
      drop();
      if (session?.field === field) endSession();
    };
  }, [fieldRef, areaRef, enabled]);
  // Another conversation: a lift still pending goes (the field stays the same element).
  useEffect(
    () => () => {
      if (lifted && lifted.field === fieldRef.current) lower();
    },
    [fieldRef, resetKey],
  );
}
