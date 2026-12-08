import { afterEach, vi } from "vitest";

// My unsent albums are kept across a reload in the tab's sessionStorage (src/data/unsentAlbums.js). A jsdom file's tests share one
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
if (typeof document !== "undefined") await import("../src/AppShell.jsx");
// The picture loader's script is a chunk of its own too (src/ui/AiImageLoader.jsx `loadImageLoader`, HZD-LAZY): loaded up front the same
// way. What a card does before it has come is tested on fresh modules in tests/picture-loader-chunk.test.jsx.
if (typeof document !== "undefined") await (await import("../src/ui/AiImageLoader.jsx")).loadImageLoader();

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
