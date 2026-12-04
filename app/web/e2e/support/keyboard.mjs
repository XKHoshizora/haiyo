// An on-screen keyboard as iOS has it, for Chromium: the window (the layout viewport) keeps its height, the visual viewport shrinks by the keyboard and
// may be panned down (`offsetTop`) to the focused field. The page's own `window.visualViewport` is kept (the app subscribed to it at mount): its
// `height` and `offsetTop` are given on the instance and its `resize` and `scroll` events fired. Chromium still paints the whole window — this guards
// the layout arithmetic (where the app puts its boxes for a given visual viewport), not what iOS paints or how Safari pans.
import { expect } from "@playwright/test";

/** The keyboard `keyboard` px high (0: closed) with the visible part panned `pan` px down; then two frames for the layout. */
export async function iosKeyboard(page, { keyboard = 0, pan = 0 } = {}) {
  await page.evaluate(
    async ({ keyboard, pan }) => {
      const vv = window.visualViewport;
      const height = window.innerHeight - keyboard;
      Object.defineProperty(vv, "height", { configurable: true, get: () => height });
      Object.defineProperty(vv, "offsetTop", { configurable: true, get: () => pan });
      vv.dispatchEvent(new Event("resize"));
      vv.dispatchEvent(new Event("scroll"));
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    },
    { keyboard, pan },
  );
}

/** An iPhone's safe-area insets (the notch's 47px on top, the home indicator's 34px below): `env(safe-area-inset-*)` reads them (Chromium's emulation). */
export async function safeAreaInsets(page, { top = 47, bottom = 34 } = {}) {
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
