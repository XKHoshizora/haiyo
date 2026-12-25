// The chat composer and the on-screen keyboard (design 3: .superpowers/sdd/2026-11-22-polish/fix-kbd3-design.md; fix round 1: fix-kbd3-review-codex.md).
//
// Rule: the keyboard never scrolls the document. While the composer has the focus the shell (`.app`) keeps `top: 0` and only its HEIGHT follows
// `visualViewport.height`; `offsetTop` positions nothing on this path. WebKit scrolls the page to reveal a focused field only when it lies where the keyboard
// will be, so at the instant of the opening tap's focus the ONE real textarea is painted where the keyboard will not reach:
//  1. lift — at the `touchend` of a confirmed short tap (one finger, within TAP_SLOP_PX, shorter than TAP_MAX_MS) on the unfocused textarea of an un-zoomed
//     page, unless the keyboard is already up with the editor visible, or the last keyboard cycle showed a layout viewport that resizes itself: the textarea
//     is translated into the visible part's upper part (`data-lifted`, a transform: its layout box, the composer's footprint, does not move) and made
//     transparent. A long press, a drag, a cancelled touch, a second finger anywhere: nothing (the platform's own selection and focus). A second contact
//     while lifted puts the field back at once;
//  2. native focus — in that same `touchend`, synchronously, `focus({ preventScroll: true })`, the caret at the end of its text, the composer told
//     (`onOpen`: it settles the caret and opens the @ list for a draft ending in `@…`). Every later tap while focused is fully native;
//  3. size — while the composer's area has the focus, every visual-viewport `resize` (and the frame after the focus) writes the shell's frame
//     (`composerFrameFor`); the lift goes once its tap has focused the field, the visible part has contracted since the lift (or the keyboard was up already)
//     and the un-lifted box is inside it; or at a key typed with the box visible; or LIFT_DEADLINE_MS after the focus (abort);
//  4. safety net — a document scroll or a panned visual viewport while the focus is in the composer's area is scrolled back once per occurrence and counted
//     (`data-reveal-resets` on the shell; no text), after the frame for that reading is written; a reading that sees zero, or a new visible height (a
//     taller or shorter keyboard), re-arms it. A resize's frame is written in the resize's own task. Not the mechanism;
//  5. closing — the focus leaving the composer's area (its own buttons, the emoji and @ lists are inside it) gives the shell its full height and the padding
//     back at once; later `resize` events apply again. A press that starts inside the area is followed to its click or cancellation first (Safari blurs the
//     field, relatedTarget null, before a button's click: the control must not move under the finger); a focus anywhere else ends the session even when no
//     `focusout` came (a focused control removed).
// Focus by Tab, VoiceOver, Switch Control or code is never intercepted: no touch, no lift; steps 3–5 still apply. Every other field keeps the shell on the
// visible part as before (ui/visualViewport.js `screenFrameFor`).
import { useEffect, useRef } from "react";
import { KEYBOARD_MIN_PX, composerFrameFor, keyboardCycleOf, liftOffset, nextClosedLayout, screenFrameFor, writeFrame } from "./visualViewport.js";

/** A touch that moves farther than this (px) from where it started is a scroll or a drag, not a tap: nothing is lifted or focused. */
export const TAP_SLOP_PX = 10;
/** A touch held longer than this (ms) is a long press (the platform's selection and loupe, iOS's at ~500ms), not the opening tap: left to the platform. */
export const TAP_MAX_MS = 350;
/** The latest the lift stays after the opening tap's focus (ms): iOS's keyboard animation is ~250ms and its resize comes at its start; this is an abort, never what decides. */
export const LIFT_DEADLINE_MS = 600;
/** How long a press inside the footer, released, waits for its click before the focus is reconciled anyway (ms; WebKit's click follows the touchend at once). */
export const PRESS_CLICK_MS = 500;
/**
 * The fallback (the dark re-land, 2026-12-05: on the owner's iPhone no viewport shrank, the lift had stopped WebKit's reveal, the composer stayed under the
 * keys): this long (ms) after the focus, with the field lifted or a reveal undone in this session, neither viewport has shrunk at all and no key was typed —
 * the lift goes, the safety net is off for this session, and the reveal is handed back to WebKit (`handBack`).
 */
export const LIFT_FALLBACK_MS = 1200;

/** The composer's keyboard cycle while its area has the focus (one at a time): the field, its area, what the viewports did since the focus, a press. */
let session = null;
/** What the last classified cycle showed (`keyboardCycleOf`): "layout", "visual", or null (none yet: unknown counts as "lift"). */
let lastCycle = null;
/** How often the safety net scrolled a reveal back (this page's life). */
let resets = 0;
/** The lifted field: {field, offset, timer, focused, visualAtLift, keyboardWasUp, maxVisual}. */
let lifted = null;
/** The layout viewport's keyboard-closed height per window width (`nextClosedLayout`). */
const closedLayouts = new Map();
/** The fallback's blur–focus is under way: its own focusout / focusin are not a session's end or start. */
let refocusing = false;
/** The shell's hook, told when a session starts or ends. */
const shells = new Set();
const tell = (what) => shells.forEach((fn) => fn(what));

const zoomed = (vv) => Boolean(vv) && Math.abs(vv.scale - 1) >= 0.01;
/** Whether a press on a control beside `field` leaves the focus in it: it has it, and the control is not meant to take it (`data-takes-focus`: 表情, the two pickers). */
export const keepsFocus = (e, field) => e.target !== field && document.activeElement === field && !(e.target instanceof Element && e.target.closest("[data-takes-focus]"));
export const editable = (el) => el instanceof HTMLElement && (el.matches("input, textarea, select") || el.isContentEditable);
const widthKey = () => Math.round(window.innerWidth);
/** Inside the iOS app's own shell (shell/bridge.js `startShell` marks <html data-shell>), which may size its web view to the keyboard. */
const inNativeShell = () => document.documentElement.hasAttribute("data-shell");
/**
 * The layout viewport's height, as the padding rule and the cycles read it. In a browser `innerHeight`, as ever. In the native shell the root's own height
 * (`clientHeight`): when the shell sizes its web view to the keyboard, the root relayouts ~375ms after the tap while `innerHeight` and
 * `env(safe-area-inset-bottom)` follow ~580ms later (iOS 27.2 simulator, the Mac's recordings, 2026-12-04) — read from innerHeight, the home indicator's
 * 34pt stayed under the composer for that gap and then dropped.
 */
const layoutHeight = () => (inNativeShell() && document.documentElement.clientHeight > 0 ? document.documentElement.clientHeight : window.innerHeight);

/** For tests and the readout (ui/kbdDebug.js): whether a session is on, the last cycle's kind, the safety net's count, the lift, this session's fallback. */
export function composerKeyboardState() {
  return { session: Boolean(session), lastCycle, resets, lifted: Boolean(lifted), fallback: Boolean(session?.fallback) };
}
/** Tests only: forget every cycle. */
export function resetComposerKeyboard() {
  if (lifted) lower();
  if (session) clearTimeout(session.fallbackTimer);
  session = null;
  refocusing = false;
  lastCycle = null;
  resets = 0;
  closedLayouts.clear();
}

/** The layout viewport's height with no keyboard at this width, as last read with no text field focused (null: none read at this width yet). */
function closedLayout() {
  return closedLayouts.get(widthKey()) ?? null;
}
function noteClosedLayout() {
  if (editable(document.activeElement)) return;
  const key = widthKey();
  closedLayouts.set(key, nextClosedLayout(closedLayouts.get(key), layoutHeight()));
}

function raise(field, offset, at) {
  if (lifted) lower();
  field.style.setProperty("--composer-lift", `${-offset}px`);
  field.setAttribute("data-lifted", "");
  lifted = { field, offset, timer: 0, focused: false, ...at, maxVisual: at.visualAtLift };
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
  const visual = vv?.height ?? window.innerHeight;
  const s = {
    field,
    area,
    layoutAtFocus: layoutHeight(),
    widthAtFocus: window.innerWidth,
    visualAtFocus: visual,
    minLayout: layoutHeight(),
    minVisual: visual,
    zoomed: zoomed(vv),
    // A page zoomed at the focus is WebKit's for the whole session: never lifted, never framed, no net, no fallback.
    zoomedAtStart: zoomed(vv),
    rotated: false,
    // The safety net's occurrence under way: {height} the visible height at its put-back, or null (`undoReveal`).
    correcting: null,
    // The shell follows a pan the browser kept restoring (`settlePan`), until the pan is gone or the visible height changes.
    follow: false,
    press: false,
    // The fallback's evidence and state: the field was lifted / a reveal was undone in this session; a key or an input came; the fallback is on.
    hadLift: false,
    netActed: false,
    typed: false,
    fallback: false,
    fallbackTimer: 0,
  };
  session = s;
  s.fallbackTimer = setTimeout(() => considerFallback(s), LIFT_FALLBACK_MS);
  tell("start");
}
function endSession() {
  const s = session;
  if (!s) return;
  session = null;
  clearTimeout(s.fallbackTimer);
  const kind = keyboardCycleOf(s);
  if (kind) lastCycle = kind;
  if (lifted?.field === s.field) lower();
  tell("end");
}
/** The focus is no longer in the session's area and no press there is under way (it left without a `focusout`: a focused control removed). */
const stale = (s) => !s.press && !s.area.contains(document.activeElement);

/** What the viewports did since the focus (for `keyboardCycleOf`). */
function sample(s, vv) {
  if (zoomed(vv)) s.zoomed = true;
  if (Math.abs(window.innerWidth - s.widthAtFocus) >= 1) s.rotated = true;
  s.minLayout = Math.min(s.minLayout, layoutHeight());
  s.minVisual = Math.min(s.minVisual, vv.height);
}

const panned = (vv) => Math.abs(window.scrollY) >= 0.5 || Math.abs(vv.offsetTop) >= 0.5;

/**
 * The safety net: a scrolled document or a panned visual viewport is scrolled back, once per occurrence, and counted — only while the focus is in the footer.
 * A pinch zoom's pan is the person's own. An occurrence ends at a reading that sees no pan, or when the visible height has changed since its put-back (a
 * keyboard grown or shrunk — the emoji keyboard, a candidate bar — is a new geometry, and WebKit's reveal for it a new occurrence: Safari, 2026-12-05, a
 * keyboard 60pt taller left the page scrolled by 27 until the keyboard closed). Called after the frame for this reading is written (`apply`). True when the
 * shell must be framed again (it now follows the pan).
 */
function undoReveal(s, vv, shell) {
  if (s.zoomedAtStart || s.fallback || zoomed(vv) || !s.area.contains(document.activeElement)) return false;
  if (!panned(vv)) {
    s.correcting = null;
    s.follow = false;
    return false;
  }
  if (s.correcting && Math.abs(s.correcting.height - vv.height) < 1) return false;
  // Every put-back at one visible height is counted, also across occurrences that reached zero in between: past PUT_BACKS_MAX the browser means to
  // keep its pan, and the shell follows it instead of fighting on.
  const n = s.tried && Math.abs(s.tried.height - vv.height) < 1 ? s.tried.n : 0;
  s.correcting = { height: vv.height, tries: 1 };
  if (n >= PUT_BACKS_MAX) {
    s.follow = true;
    return true;
  }
  s.tried = { height: vv.height, n: n + 1 };
  s.follow = false;
  putBack(s, shell);
  return false;
}

/** One put-back of the safety net, counted. */
function putBack(s, shell) {
  s.netActed = true;
  resets += 1;
  shell.setAttribute("data-reveal-resets", String(resets));
  window.scrollTo(0, 0);
}

/** How long the shell's frame may keep following the visible part after the composer's session, waiting for the keyboard to be gone (ms). */
export const CLOSING_MAX_MS = 1000;
/** How long a pan must stand still after a put-back before the net looks at it again (ms; Safari's animated reveal took ~180ms, 2026-12-05). */
export const PAN_SETTLE_MS = 220;
/** How many put-backs one visible height gets before the shell follows the pan instead (no fight: Safari re-reveals a caret it means to show). */
export const PUT_BACKS_PER_HEIGHT = 2;
/** How many put-backs one visible height gets in all, occurrences that reached zero in between included, before the shell follows the pan. */
export const PUT_BACKS_MAX = 6;

/**
 * A pan that came back and stood still at the height already put back once (Safari, a keyboard 60pt taller: one put-back, then an animated reveal of 27 that
 * stayed until the keyboard closed, the header cut): put back once more; if it stands again, the shell FOLLOWS it (`follow`: its top is the visual
 * viewport's offset, the header whole) until the pan is gone or the height changes. Whether the shell's frame must be written again.
 */
function settlePan(s, vv, shell) {
  if (s.zoomedAtStart || s.fallback || zoomed(vv) || !s.area.contains(document.activeElement)) return false;
  if (!panned(vv) || !s.correcting || Math.abs(s.correcting.height - vv.height) >= 1 || s.follow) return false;
  if (s.correcting.tries < PUT_BACKS_PER_HEIGHT) {
    s.correcting.tries += 1;
    if (s.tried) s.tried.n += 1;
    putBack(s, shell);
    return false;
  }
  s.follow = true;
  return true;
}

/** Whether either viewport is shorter now, or was at any reading, than at the focus — by any amount. */
function shrunk(s) {
  const vv = window.visualViewport;
  const visual = vv?.height ?? window.innerHeight;
  return Math.min(s.minVisual, visual) < s.visualAtFocus || Math.min(s.minLayout, layoutHeight()) < s.layoutAtFocus;
}

/** LIFT_FALLBACK_MS after the focus (`startSession`): nothing shrank, no key, and this session lifted the field or undid a reveal — the fallback. */
function considerFallback(s) {
  if (session !== s || s.zoomedAtStart || s.typed || !(s.hadLift || s.netActed) || shrunk(s)) return;
  s.fallback = true;
  s.correcting = null;
  if (lifted?.field === s.field) lower();
  handBack(s.field);
  tell("fallback");
}

/**
 * The reveal handed back to WebKit, with no user gesture and the keyboard up: a blur and a focus of the same field in one task (the keyboard has no turn to
 * go down in between; the new focus, the field in its place now, is what makes WebKit reveal a focused element above its keyboard — the lift had made the
 * first focus look visible), its selection kept; then `scrollIntoView({block: "end"})`, which needs no gesture and moves the document and the visual
 * viewport where the engine knows the keyboard's height (it does nothing where it does not, hence the focus first).
 */
function handBack(field) {
  if (document.activeElement === field) {
    const { selectionStart, selectionEnd, selectionDirection } = field;
    refocusing = true;
    try {
      field.blur();
      field.focus();
      field.setSelectionRange(selectionStart, selectionEnd, selectionDirection ?? "none");
    } finally {
      refocusing = false;
    }
  }
  field.scrollIntoView?.({ block: "end", inline: "nearest" });
}

/** The fallback's session is design 3's again once a viewport shrinks after all: the frame follows, the net scrolls the reveal back. */
function resumeAfterFallback(s) {
  if (s.fallback && shrunk(s)) {
    s.fallback = false;
    s.correcting = null;
  }
}

/**
 * The lift goes once its own tap has focused the field and the visible part has contracted by a keyboard since the lift (a growth — a dismissal finishing,
 * a toolbar — never counts), or the keyboard was up already at the lift and still is; and the field's own box is inside the visible part.
 */
function settleLift(vv) {
  if (!lifted) return;
  lifted.maxVisual = Math.max(lifted.maxVisual, vv.height);
  if (!lifted.focused || document.activeElement !== lifted.field) return;
  const contracted = vv.height <= lifted.maxVisual - KEYBOARD_MIN_PX;
  const stillOpen = lifted.keyboardWasUp && vv.height <= lifted.visualAtLift + 1;
  if ((contracted || stillOpen) && unliftedFits(vv)) lower();
}

/**
 * The app's shell (`.app`) on the visible part: while the composer has the focus `composerFrameFor` (top 0, the visible height, the padding rule; the safety
 * net first), else `screenFrameFor` (every other field, as before). Written directly at each visual-viewport `resize` / `scroll` and the window's own, the
 * events of a frame gathered into one write before the next paint; at the composer's focus on the next frame; at its end at once (and the stylesheet's box
 * is kept until the next resize, or another field's focus, says otherwise).
 */
export function useShellFrame(ref, { enabled = true } = {}) {
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv || !enabled) return undefined;
    let written = null;
    let pending = 0;
    let held = false;
    let closing = null;
    let closingEnd = 0;
    let settle = 0;
    const apply = (atFrame = true) => {
      pending = 0;
      const el = ref.current;
      if (!el) return;
      if (session && stale(session)) {
        endSession();
        return;
      }
      // (Read in a frame only: in the instant of a focus transfer nothing is focused, and the layout is still the keyboard's.)
      if (atFrame) noteClosedLayout();
      const s = session;
      if (s) {
        sample(s, vv);
        // A rotation under the lift: its offset was the other orientation's.
        if (s.rotated && lifted?.field === s.field) lower();
        resumeAfterFallback(s);
      }
      // The frame first, then the net: a put-back with the shell still at the old height leaves the composer where the new keyboard covers it, and WebKit
      // reveals it again (Safari, the keyboard 60pt taller: scrolled by 27 for good).
      written = writeFrame(el, frameOf(s, vv), written);
      if (s && undoReveal(s, vv, el)) written = writeFrame(el, frameOf(s, vv), written);
      settleLift(vv);
    };
    /**
     * The shell's style now: with the composer's session design 3's frame at every event (`composerFrameFor`: top 0, the visible height, any size); a session
     * zoomed at its focus none (WebKit's); a session in its fallback the old follow-the-viewport frame (WebKit's reveal is what shows the composer then);
     * no session: `screenFrameFor` for any other field, nothing while held after the composer's.
     */
    const frameOf = (s, vv) => {
      if (!s) {
        // After the composer's session the frame keeps following the visible part until the keyboard is gone (`closing`): the same fixed box growing with
        // each resize, as it shrank at the opening — the list follows it as it did then. (Dropping the frame at the focus's end, the keyboard still up,
        // left Safari's message list where it was, a band above the composer until the next touch: 2026-12-05.) Then the stylesheet's box, held.
        if (closing) {
          const layout = layoutHeight();
          const whole = zoomed(vv) || vv.height >= layout - 1 || Date.now() >= closing.until;
          if (!whole) return composerFrameFor(vv, layout, closedLayout() ?? layout);
          closing = null;
          held = true;
        }
        return held ? null : screenFrameFor(vv, window.innerHeight);
      }
      if (s.zoomedAtStart) return null;
      if (s.fallback) return screenFrameFor(vv, window.innerHeight);
      const layout = layoutHeight();
      return composerFrameFor(vv, layout, closedLayout() ?? layout, s.follow ? vv.offsetTop : 0);
    };
    const schedule = () => {
      if (!pending) pending = requestAnimationFrame(() => apply());
    };
    // While the composer has the focus a resize is applied in its own task — the frame for the new visible height written before WebKit looks for a covered
    // field to reveal — and once more at the next frame (the keyboard-closed height is read in a frame only; an identical frame is not written again).
    // Any other field's frame waits for the frame, the events of a frame gathered into one write.
    const resized = () => {
      held = false;
      if (session || closing) {
        if (pending) cancelAnimationFrame(pending);
        apply(false);
      }
      schedule();
    };
    // A scroll that is back at zero ends the net's occurrence at once: a second pan before the next frame is a new one. A pan that stands still after a
    // put-back is looked at once more (`settlePan`).
    const scrolled = () => {
      if (session && !panned(vv)) session.correcting = null;
      clearTimeout(settle);
      if (session && panned(vv)) {
        settle = setTimeout(() => {
          const el = ref.current;
          if (session && el && settlePan(session, vv, el)) apply(false);
        }, PAN_SETTLE_MS);
      }
      schedule();
    };
    const told = (what) => {
      if (what !== "end") {
        schedule();
        return;
      }
      clearTimeout(settle);
      // The keyboard is on its way down: the frame follows the visible part up (`frameOf`), for CLOSING_MAX_MS at most.
      closing = { until: Date.now() + CLOSING_MAX_MS };
      held = false;
      clearTimeout(closingEnd);
      closingEnd = setTimeout(schedule, CLOSING_MAX_MS + 20);
      if (pending) cancelAnimationFrame(pending);
      apply(false);
    };
    const focusIn = (e) => {
      if (session || !editable(e.target)) return;
      // Another field takes the focus while the composer's frame is still closing: that field's own rule from here.
      if (closing) {
        closing = null;
        held = true;
      }
      if (held) resized();
    };
    shells.add(told);
    apply();
    vv.addEventListener("resize", resized);
    vv.addEventListener("scroll", scrolled);
    // A rotation changes the window itself: its own events recompute too (the visual viewport's may come after, or not at all); its scroll is the safety net's.
    window.addEventListener("resize", resized);
    window.addEventListener("orientationchange", resized);
    window.addEventListener("scroll", scrolled, { passive: true });
    document.addEventListener("focusin", focusIn);
    // In the native shell the root's own box is what shrinks first with the keyboard (`layoutHeight`): its observer runs after that layout and before its
    // paint, so the padding rule is decided in the frame the short layout is first drawn. Ordinary browsers keep their events and frame alone.
    let rootObserver = null;
    if (inNativeShell() && typeof ResizeObserver !== "undefined") {
      rootObserver = new ResizeObserver(() => {
        if (pending) cancelAnimationFrame(pending);
        apply();
      });
      rootObserver.observe(document.documentElement);
    }
    return () => {
      shells.delete(told);
      rootObserver?.disconnect();
      clearTimeout(settle);
      clearTimeout(closingEnd);
      if (pending) cancelAnimationFrame(pending);
      vv.removeEventListener("resize", resized);
      vv.removeEventListener("scroll", scrolled);
      window.removeEventListener("resize", resized);
      window.removeEventListener("orientationchange", resized);
      window.removeEventListener("scroll", scrolled);
      document.removeEventListener("focusin", focusIn);
    };
  }, [ref, enabled]);
}

/**
 * The composer's half (pages/Composer.jsx): `fieldRef` its textarea, `areaRef` its area (the footer: its buttons, the emoji and @ lists). `enabled`: the
 * field is there. `resetKey`: a change (the conversation) drops a gesture and a lift still pending. `onOpen(field)`: the opening tap has focused the field
 * and put the caret at its end (the platform's own click, which would have said so, lands beside the lifted field).
 */
export function useComposerKeyboard(fieldRef, areaRef, { enabled = true, resetKey = null, onOpen = null } = {}) {
  const opened = useRef(onOpen);
  opened.current = onOpen;
  useEffect(() => {
    const field = fieldRef.current;
    const area = areaRef.current;
    if (!enabled || !field || !area) return undefined;
    /** The opening tap under way: its finger, where and when it started. */
    let gesture = null;
    /** Mouse events made before this belong to the tap that opened the field (on the clock of the events' `timeStamp`: a busy page hears them late); 0: none awaited. */
    let ownMouseUntil = 0;
    let pressTimer = 0;
    const own = () => session?.field === field;

    /** The opening tap, confirmed at its `touchend` (`at`, that event's `timeStamp`): lifted and focused here, or left to the platform (its own focus at its click). */
    const open = (at) => {
      const vv = window.visualViewport;
      if (zoomed(vv) || lastCycle === "layout") return;
      const height = vv?.height ?? window.innerHeight;
      const top = vv?.offsetTop ?? 0;
      const r = field.getBoundingClientRect();
      const closed = closedLayout();
      const layout = layoutHeight();
      const keyboardUp = height < layout - KEYBOARD_MIN_PX || (closed !== null && layout < closed - KEYBOARD_MIN_PX);
      if (keyboardUp && r.top >= top - 0.5 && r.bottom <= top + height + 0.5) return;
      const offset = liftOffset({ top: r.top, height: r.height }, height, top);
      if (offset <= 0) return;
      raise(field, offset, { visualAtLift: height, keyboardWasUp: keyboardUp });
      // The same gesture, user activation present: the keyboard, dictation, the paste menu and VoiceOver all see this one labelled field.
      field.focus({ preventScroll: true });
      if (document.activeElement !== field) {
        lower();
        return;
      }
      if (own()) session.hadLift = true;
      ownMouseUntil = at + PRESS_CLICK_MS;
      const end = field.value.length;
      field.setSelectionRange(end, end);
      opened.current?.(field);
      if (lifted?.field === field) {
        lifted.focused = true;
        lifted.timer = setTimeout(() => {
          if (lifted?.field === field) lower();
        }, LIFT_DEADLINE_MS);
      }
    };

    const fingerOf = (list, id) => [...(list ?? [])].find((t) => t.identifier === id) ?? null;
    // Any contact anywhere (capture, before the field's own): the lifted field goes back where it is (the next tap must land on it); a second finger
    // during the opening tap cancels it.
    const docTouchStart = (e) => {
      ownMouseUntil = 0;
      if (lifted?.field === field) lower();
      if (gesture && [...(e.touches ?? [])].some((t) => t.identifier !== gesture.id)) gesture = null;
    };
    const touchStart = (e) => {
      gesture = null;
      if (e.touches.length !== 1 || document.activeElement === field || field.disabled) return;
      const t = e.changedTouches?.[0] ?? e.touches[0];
      gesture = { id: t.identifier, x: t.clientX, y: t.clientY, at: Date.now() };
    };
    const docTouchMove = (e) => {
      if (!gesture) return;
      const t = fingerOf(e.touches, gesture.id);
      if (!t || Math.hypot(t.clientX - gesture.x, t.clientY - gesture.y) > TAP_SLOP_PX) gesture = null;
    };
    const docTouchEnd = (e) => {
      if (!gesture) return;
      const t = fingerOf(e.changedTouches, gesture.id);
      // Another finger lifted first: the opening is off (a second contact cancelled it already; this covers one that began before ours).
      if (!t) {
        gesture = null;
        return;
      }
      const g = gesture;
      gesture = null;
      if ((e.touches?.length ?? 0) > 0) return;
      if (Date.now() - g.at > TAP_MAX_MS) return;
      if (Math.hypot(t.clientX - g.x, t.clientY - g.y) > TAP_SLOP_PX) return;
      if (t.target !== undefined && t.target !== field) return;
      open(e.timeStamp);
    };
    const touchCancel = () => {
      gesture = null;
    };

    // A press inside the footer, followed to its click or cancellation (`release`).
    const release = () => {
      clearTimeout(pressTimer);
      pressTimer = 0;
      if (!own() || !session.press) return;
      session.press = false;
      if (!area.contains(document.activeElement)) endSession();
    };
    const pressStart = (e) => {
      if (!own() || e.target === field) return;
      clearTimeout(pressTimer);
      session.press = true;
    };
    const pressUp = () => {
      if (!own() || !session.press) return;
      clearTimeout(pressTimer);
      pressTimer = setTimeout(release, PRESS_CLICK_MS);
    };
    const clicked = () => {
      ownMouseUntil = 0;
      if (!own() || !session.press) return;
      clearTimeout(pressTimer);
      // After the click's own handlers (React's run at the root, after this one): what they did with the focus decides.
      pressTimer = setTimeout(release, 0);
    };

    // The opening tap's own mouse events land on what lies under the finger by then, and must not take the focus back: on the field's frame while the field
    // is lifted, or, when the keyboard's resize came before them (a slow page, just opened), below the shell, which is shorter already.
    const ownMouseDown = (e) => {
      if (e.timeStamp < ownMouseUntil && e.target !== field) e.preventDefault();
    };
    // A press on any control of the footer while the field has the focus keeps it there (Safari blurs the field, closing the keyboard, at a
    // button's mousedown) — unless the control is meant to take it (`keepsFocus`). An unavailable control is
    // `aria-disabled`, not `disabled`, so that its press reaches this guard too (a `disabled` button gets no mousedown to hold).
    const mouseDown = (e) => {
      if (keepsFocus(e, field)) e.preventDefault();
    };
    // A key typed (a hardware keyboard: no resize comes) with the field's box already inside the visible part: the lift goes at once.
    // (A key or an input — a third-party or IME keyboard may send no keydown — also says the keyboard is there: no fallback for this session.)
    const keyDown = () => {
      if (own()) session.typed = true;
      if (lifted?.field === field && lifted.focused && unliftedFits(window.visualViewport)) lower();
    };
    const typed = () => {
      if (own()) session.typed = true;
    };
    const focusIn = (e) => {
      if (refocusing || e.target !== field || own()) return;
      if (session) endSession();
      startSession(field, area);
    };
    const focusOut = (e) => {
      if (refocusing || !own()) return;
      const to = e.relatedTarget;
      if (to instanceof Node && area.contains(to)) return;
      // Safari's button press: the field is blurred (to nothing) before the click; the press decides when it is released.
      if (session.press && !(to instanceof Node)) return;
      endSession();
    };
    // A focus anywhere outside the area ends the session even if no focusout came from it (a focused control removed with its row).
    const docFocusIn = (e) => {
      if (!refocusing && own() && !area.contains(e.target)) endSession();
    };

    field.addEventListener("touchstart", touchStart, { passive: true });
    field.addEventListener("touchcancel", touchCancel);
    field.addEventListener("keydown", keyDown);
    field.addEventListener("input", typed);
    area.addEventListener("touchstart", pressStart, { passive: true });
    area.addEventListener("mousedown", pressStart);
    area.addEventListener("mousedown", mouseDown);
    area.addEventListener("focusin", focusIn);
    area.addEventListener("focusout", focusOut);
    document.addEventListener("touchstart", docTouchStart, { capture: true, passive: true });
    document.addEventListener("touchmove", docTouchMove, { capture: true, passive: true });
    document.addEventListener("touchend", docTouchEnd, { capture: true });
    document.addEventListener("touchend", pressUp, { capture: true });
    document.addEventListener("mousedown", ownMouseDown, { capture: true });
    document.addEventListener("mouseup", pressUp, { capture: true });
    document.addEventListener("touchcancel", release, { capture: true });
    document.addEventListener("click", clicked, { capture: true });
    document.addEventListener("focusin", docFocusIn, { capture: true });
    // Focused before this ran (an autofocus, a remount with the focus kept): the session starts now.
    if (document.activeElement === field && !own()) startSession(field, area);
    return () => {
      field.removeEventListener("touchstart", touchStart);
      field.removeEventListener("touchcancel", touchCancel);
      field.removeEventListener("keydown", keyDown);
      field.removeEventListener("input", typed);
      area.removeEventListener("touchstart", pressStart);
      area.removeEventListener("mousedown", pressStart);
      area.removeEventListener("mousedown", mouseDown);
      area.removeEventListener("focusin", focusIn);
      area.removeEventListener("focusout", focusOut);
      document.removeEventListener("touchstart", docTouchStart, { capture: true });
      document.removeEventListener("touchmove", docTouchMove, { capture: true });
      document.removeEventListener("touchend", docTouchEnd, { capture: true });
      document.removeEventListener("touchend", pressUp, { capture: true });
      document.removeEventListener("mousedown", ownMouseDown, { capture: true });
      document.removeEventListener("mouseup", pressUp, { capture: true });
      document.removeEventListener("touchcancel", release, { capture: true });
      document.removeEventListener("click", clicked, { capture: true });
      document.removeEventListener("focusin", docFocusIn, { capture: true });
      clearTimeout(pressTimer);
      gesture = null;
      if (lifted?.field === field) lower();
      // (Another conversation keeps the same field and its focus: the session goes on; an unmount ends it.)
      if (own() && !field.isConnected) endSession();
      else if (own()) session.press = false;
    };
  }, [fieldRef, areaRef, enabled, resetKey]);
}
