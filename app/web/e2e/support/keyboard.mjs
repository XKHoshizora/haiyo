// An on-screen keyboard as iOS has it, for the suite's browsers: the window (the layout viewport) keeps its height, the visual viewport shrinks by the keyboard and
// may be panned down (`offsetTop`) to the focused field. The page's own `window.visualViewport` is kept (the app subscribed to it at mount): its `height`
// and `offsetTop` read an emulated state (`window.__kbd`) and its `resize` and `scroll` events are fired. The browser still paints the whole window — this
// guards the layout arithmetic (where the app puts its boxes for a given visual viewport), not what iOS paints or how Safari pans.
//
// Two ways to drive it:
// - `iosKeyboard(page, {keyboard, pan})` sets the keyboard's height and the pan by hand (any field);
// - `focusKeyboard(page, {keyboard, reveal})` makes it follow the focus as iOS does: a text field taking the focus opens the keyboard just after the focus
//   (its resize comes after the focus events), and with `reveal` the page is panned by the keyboard's height when the focused field lies where the keyboard
//   will be (WebKit's reveal rule, as measured in the simulator); the focus leaving every text field closes it. `window.scrollTo(0, 0)` pans the visible
//   part back (what the platform does with a document scroll), so the app's safety net can be seen working.
import { expect } from "@playwright/test";
import { engineOf, finger } from "./touch.mjs";

/** Installs the emulated visual viewport once per page (its state: `window.__kbd`). */
function install(page) {
  return page.evaluate(() => {
    if (window.__kbd) return;
    const vv = window.visualViewport;
    // `docScroll`: the pan is also the document's scroll (`scrollY`), and `innerDrop` px come off `innerHeight` (Safari's taller keyboard, 2026-12-05);
    // `rereveal`: WebKit's rule as a model — a put-back that leaves the focused field where the keyboard covers it does not take (revealed again at once).
    const kbd = { keyboard: 0, pan: 0, follow: null, reveals: 0, docScroll: false, innerDrop: 0, rereveal: false };
    window.__kbd = kbd;
    const nativeScrollY = Object.getOwnPropertyDescriptor(window, "scrollY") ?? Object.getOwnPropertyDescriptor(Window.prototype, "scrollY");
    const nativeInner = Object.getOwnPropertyDescriptor(window, "innerHeight") ?? Object.getOwnPropertyDescriptor(Window.prototype, "innerHeight");
    const layoutHeight = () => nativeInner.get.call(window);
    Object.defineProperty(vv, "height", { configurable: true, get: () => layoutHeight() - kbd.keyboard });
    Object.defineProperty(vv, "offsetTop", { configurable: true, get: () => kbd.pan });
    Object.defineProperty(window, "scrollY", { configurable: true, get: () => (kbd.docScroll ? kbd.pan : nativeScrollY.get.call(window)) });
    Object.defineProperty(window, "innerHeight", { configurable: true, get: () => nativeInner.get.call(window) - kbd.innerDrop });
    kbd.fire = () => {
      vv.dispatchEvent(new Event("resize"));
      vv.dispatchEvent(new Event("scroll"));
    };
    const editable = (el) => el instanceof HTMLElement && (el.matches("textarea, input:not([type=button]):not([type=checkbox]):not([type=radio]):not([type=file])") || el.isContentEditable);
    const scrollTo = window.scrollTo.bind(window);
    kbd.putBacks = [];
    window.scrollTo = (...args) => {
      scrollTo(...args);
      const y = typeof args[0] === "object" ? args[0]?.top : args[1];
      if (y !== 0 || kbd.pan === 0) return;
      const field = editable(document.activeElement) ? document.activeElement : null;
      const covered = Boolean(field) && field.getBoundingClientRect().bottom > layoutHeight() - kbd.keyboard + 0.5;
      kbd.putBacks.push({ covered });
      // (WebKit's reveal wins: the page never reads the zero — its next scroll event already says the pan.)
      if (kbd.rereveal && covered) kbd.reveals += 1;
      else kbd.pan = 0;
      vv.dispatchEvent(new Event("scroll"));
      if (kbd.docScroll) window.dispatchEvent(new Event("scroll"));
    };
    document.addEventListener("focusin", (e) => {
      if (!kbd.follow || !editable(e.target)) return;
      const field = e.target;
      const open = () => {
        if (document.activeElement !== field || kbd.keyboard > 0) return;
        const r = field.getBoundingClientRect();
        kbd.keyboard = kbd.follow.keyboard;
        // WebKit reveals the field only when it lies where the keyboard will be.
        if (kbd.follow.reveal && r.bottom > window.innerHeight - kbd.keyboard) {
          kbd.pan = kbd.keyboard;
          kbd.reveals += 1;
        }
        kbd.fire();
      };
      if (kbd.follow.atOnce) queueMicrotask(open);
      else setTimeout(open, 0);
    });
    document.addEventListener("focusout", () => {
      if (!kbd.follow) return;
      setTimeout(() => {
        if (editable(document.activeElement) || kbd.keyboard === 0) return;
        kbd.keyboard = 0;
        kbd.pan = 0;
        kbd.fire();
      }, 0);
    });
  });
}

/** Two frames for the layout. */
export const frames = (page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

/**
 * The keyboard `keyboard` px high (0: closed) with the visible part panned `pan` px down; then two frames for the layout. Safari's taller keyboard
 * (2026-12-05): `docScroll` the pan is the document's scroll too, `innerDrop` px off `innerHeight` (a window `resize` with it), `rereveal` WebKit re-reveals a
 * field a put-back leaves covered. Returns the shell's inline height as it was right after the events, in their own task.
 */
export async function iosKeyboard(page, { keyboard = 0, pan = 0, docScroll = false, innerDrop = 0, rereveal = false } = {}) {
  await install(page);
  const inTask = await page.evaluate(
    ({ keyboard, pan, docScroll, innerDrop, rereveal }) => {
      const kbd = window.__kbd;
      const innerChanged = innerDrop !== kbd.innerDrop;
      Object.assign(kbd, { keyboard, pan, docScroll, innerDrop, rereveal });
      kbd.fire();
      if (docScroll && pan) window.dispatchEvent(new Event("scroll"));
      if (innerChanged) window.dispatchEvent(new Event("resize"));
      return document.querySelector(".app")?.style.height ?? null;
    },
    { keyboard, pan, docScroll, innerDrop, rereveal },
  );
  await frames(page);
  return inTask;
}

/** The emulation's record of the put-backs (`window.scrollTo(0, 0)` while panned): whether each left the focused field covered by the keyboard. */
export const putBacks = (page) => page.evaluate(() => window.__kbd?.putBacks ?? []);

/**
 * The keyboard follows the focus (see above): `keyboard` its height, `reveal` whether the page is panned to a field it would cover; `atOnce`: its resize
 * comes before the mouse events of the tap that focused the field (a page too busy to get them in time).
 */
export async function focusKeyboard(page, { keyboard, reveal = true, atOnce = false }) {
  await install(page);
  await page.evaluate((follow) => {
    window.__kbd.follow = follow;
  }, { keyboard, reveal, atOnce });
}

/** The emulation's own record: the keyboard, the pan, how often it panned to reveal a field. */
export const keyboardState = (page) => page.evaluate(() => ({ keyboard: window.__kbd?.keyboard ?? 0, pan: window.__kbd?.pan ?? 0, reveals: window.__kbd?.reveals ?? 0 }));

/**
 * Records, at every frame until `stop()`, where the person SEES the chat's header (its top minus the visible part's pan), the composer's bottom against
 * the visible part's bottom, and the document's scroll; and how often the composer's textarea was lifted (`data-lifted` set). `stop()` returns them.
 */
export async function recordFrames(page) {
  await page.evaluate(() => {
    const rec = { frames: [], lifts: 0, on: true };
    window.__frames = rec;
    const field = document.querySelector(".composer textarea");
    // (A record whose old value is null is the attribute being set: counted even when it is gone again by the time the observer runs.)
    rec.watch = new MutationObserver((records) => {
      for (const r of records) if (r.oldValue === null) rec.lifts += 1;
    });
    if (field) rec.watch.observe(field, { attributes: true, attributeFilter: ["data-lifted"], attributeOldValue: true });
    const tick = () => {
      if (!rec.on) return;
      const vv = window.visualViewport;
      const head = document.querySelector("section.chat .chat-head")?.getBoundingClientRect();
      const foot = document.querySelector("section.chat .composer")?.getBoundingClientRect();
      rec.frames.push({ head: head ? head.top - vv.offsetTop : null, gap: foot ? vv.offsetTop + vv.height - foot.bottom : null, scrollY: window.scrollY, pan: vv.offsetTop });
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  return {
    stop: () =>
      page.evaluate(() => {
        const rec = window.__frames;
        rec.on = false;
        rec.watch.disconnect();
        return { frames: rec.frames, lifts: rec.lifts };
      }),
  };
}

/** The shell's safety-net count (ui/composerKeyboard.js: a reveal scrolled back). */
export const revealResets = (page) => page.evaluate(() => Number(document.querySelector(".app").getAttribute("data-reveal-resets") ?? 0));

/** A touch that starts on `locator`'s centre and moves `dy` px up (a scroll or a drag, not a tap). */
export async function dragOn(page, locator, dy = 40) {
  const box = await locator.boundingBox();
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await finger(page, { x, y }, { path: [1, 2, 3, 4].map((i) => ({ x, y: y - (dy * i) / 4 })) });
}

/**
 * An iPhone's safe-area insets (the notch's 47px on top, the home indicator's 34px below), as `env(safe-area-inset-*)` reads them: Chromium's emulation. WebKit
 * has none off a phone: there every rule of the page that asks for an inset is put anew with its number in it.
 */
export async function safeAreaInsets(page, { top = 47, bottom = 34 } = {}) {
  if (engineOf(page) === "webkit") {
    await page.evaluate((insets) => {
      const asked = /env\(\s*safe-area-inset-(top|right|bottom|left)\s*\)/g;
      for (const sheet of document.styleSheets) {
        [...sheet.cssRules].forEach((rule, i) => {
          const css = rule.cssText.replace(asked, (_, side) => `${insets[side]}px`);
          if (css === rule.cssText) return;
          sheet.deleteRule(i);
          sheet.insertRule(css, i);
        });
      }
    }, { top, right: 0, bottom, left: 0 });
    return null;
  }
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top, topMax: top, left: 0, leftMax: 0, bottom, bottomMax: bottom, right: 0, rightMax: 0 } });
  return cdp;
}

/** Where the open chat's header, its message list and its composer are, against the (faked) visual viewport; the document's own scroll. */
export function chatFrame(page) {
  return page.evaluate(() => {
    const vv = window.visualViewport;
    const box = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, height: r.height };
    };
    const chat = document.querySelector("section.chat");
    return {
      vv: { top: vv.offsetTop, bottom: vv.offsetTop + vv.height, height: vv.height },
      head: box(chat?.querySelector(".chat-head")),
      list: box(chat?.querySelector("ol.messages")),
      composer: box(chat?.querySelector(".composer")),
      listClient: chat?.querySelector("ol.messages")?.clientHeight ?? null,
      listAtNewest: (() => {
        const list = chat?.querySelector("ol.messages");
        return list ? list.scrollHeight - list.scrollTop - list.clientHeight < 2 : null;
      })(),
      docScroll: document.scrollingElement.scrollTop,
    };
  });
}

/**
 * The open chat sits in the visible part: its whole header inside it (from its top), the composer standing on its bottom edge (the keyboard's top),
 * the list between them, and the document itself not scrolled. Returns the frame read.
 */
export async function expectChatInVisiblePart(page, what) {
  const f = await chatFrame(page);
  expect(f.head, `${what}: a header`).not.toBeNull();
  expect(f.head.top, `${what}: the header's top is inside the visible part`).toBeGreaterThanOrEqual(f.vv.top - 0.5);
  expect(f.head.bottom, `${what}: the header's bottom is inside the visible part`).toBeLessThanOrEqual(f.vv.bottom + 0.5);
  // (The header is the shell's first row: at most the notch's room above it.)
  expect(f.head.top - f.vv.top, `${what}: the header is at the visible part's top`).toBeLessThanOrEqual(60);
  expect(Math.abs(f.composer.bottom - f.vv.bottom), `${what}: the composer stands on the visible part's bottom edge`).toBeLessThanOrEqual(1);
  expect(f.list.top, `${what}: the list starts below the header`).toBeGreaterThanOrEqual(f.head.bottom - 0.5);
  expect(f.list.bottom, `${what}: the list ends above the composer`).toBeLessThanOrEqual(f.composer.top + 0.5);
  expect(f.docScroll, `${what}: the document itself is not scrolled`).toBe(0);
  return f;
}
