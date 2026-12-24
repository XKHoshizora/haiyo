import { afterEach, vi } from "vitest";

// The owner's model selector (src/vendor/hoshizora-design/ai-model-selector.mjs) runs for real in every test. Of what jsdom lacks it needs
// matchMedia (asked when a menu closes: under reduced motion it is taken away at once, else after a short fade; and whether the window is
// at most 600 px wide, where its menus are sheets), a popover and a modal dialog (below).
// Where a test has given no matchMedia, a window that matches no media query — what the app took a window without matchMedia to be —
// except the selector's own reduced-motion question, spelt as it spells it (the app's own, with a space, is not matched): its closed
// menus go at once, rather than linger, inert and nameless, until a fake clock reaches 105 ms. On the window's prototype, so that a
// test's own (`window.matchMedia = …`, then `delete window.matchMedia`) only covers it for a while: a menu closed by the cleanup after
// such a test still finds one.
const SELECTOR_REDUCED_MOTION = "(prefers-reduced-motion:reduce)";
const noMedia = (query) => ({ matches: query === SELECTOR_REDUCED_MOTION, media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false });
if (typeof window !== "undefined" && typeof window.matchMedia !== "function") {
  // (The environment copies jsdom's window onto the global, its missing matchMedia included as an own `undefined`: that goes first.)
  if (Object.hasOwn(window, "matchMedia")) delete window.matchMedia;
  Object.defineProperty(Object.getPrototypeOf(window), "matchMedia", { value: noMedia, writable: true, configurable: true });
}
// Its menus are popovers (`popover="manual"`, shown by `showPopover()`, which it calls only where there is one). jsdom has none, and its own
// stylesheet hides every [popover] that is not `:popover-open`, which it never matches: nothing in a menu could take the focus or be found by
// its role. The stand-in shows an element when asked, as a browser does (display: block, inline), and hides it again.
if (typeof HTMLElement !== "undefined" && typeof HTMLElement.prototype.showPopover !== "function") {
  HTMLElement.prototype.showPopover = function showPopover() {
    this.style.display = "block";
  };
  HTMLElement.prototype.hidePopover = function hidePopover() {
    this.style.removeProperty("display");
  };
}

// On a narrow screen its menus are modal dialogs (`<dialog>`, `showModal()`), which jsdom draws but cannot open: the stand-in opens one (its
// `open` attribute, which jsdom's own stylesheet shows) and closes it (a `close` event, as a browser sends). Nothing is made inert by it —
// a browser's modal dialog is; the e2e check that.
if (typeof HTMLDialogElement !== "undefined" && typeof HTMLDialogElement.prototype.showModal !== "function") {
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.setAttribute("open", "");
    this.dataset.modal = "";
  };
  HTMLDialogElement.prototype.show = function show() {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function close() {
    if (!this.hasAttribute("open")) return;
    this.removeAttribute("open");
    delete this.dataset.modal;
    this.dispatchEvent(new Event("close"));
  };
}

// My drafts and unsent messages are kept across a reload in the tab's sessionStorage (src/data/unsent.js). A jsdom file's tests share one
// storage: what one test left unsent must not come back in the next one's data layer as if the page had been reloaded.
afterEach(() => {
  const storage = globalThis.sessionStorage;
  if (!storage) return;
  for (let i = storage.length - 1; i >= 0; i -= 1) {
    const key = storage.key(i);
    if (key?.startsWith("haiyo.unsentAlbums.")) storage.removeItem(key);
  }
});

// The avatar adjust dialog decodes and encodes pictures with a canvas, which jsdom does not have: every test sees the stand-in
// (tests/avatar-fake.js). It is mocked here, before anything imports the real module; the arithmetic is tested for real in
// tests/avatar-crop.test.js.
vi.mock("../src/ui/avatarImage.js", () => import("./avatar-fake.js"));

// The owner's two components (a picture being drawn, a reply's status line) stand in for themselves the same way (tests/hoshizora-fake.js:
// what the page tells them is kept for the tests to read); tests/hoshizora-components.test.jsx runs the real ones.
vi.mock("../src/vendor/hoshizora-design/ai-image-loader.mjs", () => import("./hoshizora-fake.js"));
vi.mock("../src/vendor/hoshizora-design/ai-typing-indicator.mjs", () => import("./hoshizora-fake.js"));
afterEach(async () => {
  const { loaders, indicators } = await import("./hoshizora-fake.js");
  loaders.length = 0;
  indicators.length = 0;
});

// The signed-in application is a lazy chunk (src/App.jsx). Tests that render <App> load it up front, so it is
// ready the moment React asks for it and fake timers never wait on a module being read from disk.
if (typeof document !== "undefined") {
  await import("../src/AppShell.jsx");
  // What was typed in a form and not saved is kept for the session (src/data/drafts.js): each test is a session of its own.
  const { forgetDrafts } = await import("../src/data/drafts.js");
  afterEach(() => forgetDrafts());
}

// An Agent's text turns rich at an animation frame (src/ui/markdownView.jsx `inFrame`). In tests a frame is the next
// microtask, so a text is rich as soon as its answer has arrived and nothing waits on a clock; the tests of the frames
// themselves (tests/markdown-view.test.jsx) turn a clock of their own by hand.
if (typeof document !== "undefined") {
  const { setFrameClock } = await import("../src/ui/markdownView.jsx");
  setFrameClock((run) => queueMicrotask(run));
}
// A reply being written is revealed at animation frames (src/ui/reveal.js). In tests a frame is a 16 ms timer that
// tells the time by Date.now(), so a suite with fake timers (and a fake Date) moves the reveal on as it moves its clock;
// tests/stream-reveal.test.jsx turns frames by hand.
if (typeof document !== "undefined") {
  const { setRevealFrames } = await import("../src/ui/reveal.js");
  setRevealFrames({ request: (run) => setTimeout(() => run(Date.now()), 16), cancel: (id) => clearTimeout(id) });
}
