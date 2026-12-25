// @vitest-environment jsdom
// A tab left open across a deploy asks for chunk files that are gone, or the line drops as one is asked for: reload once that helps, else say so
// instead of a blank page. (The page's very first files: tests/opening.test.js.)
import React, { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { StoreProvider, createDataLayer } from "../src/data/store.jsx";
import { ChunkBoundary } from "../src/ui/ChunkBoundary.jsx";
import { ASK_AGAIN_MS, LEAVING_MS, RELOAD_GUARD_MS, installStaleChunkReload, reloadForNewer } from "../src/staleChunk.js";
import { reloadWaitsFor } from "../src/reloadGuard.js";
import { reloadForBuild } from "../src/staleBuild.js";
import { ANN, D1, ME_ID, apiError, deferred, direct, fakeFile, fakeTimers, fakeTransport, fakeUploads, range, syncOf, wire } from "./fixtures.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function Boom({ message = "Failed to fetch dynamically imported module", name = "Error" }) {
  throw Object.assign(new Error(message), { name });
}

describe("ChunkBoundary", () => {
  it("shows the reload prompt instead of a blank page, and the button reloads", () => {
    const reload = vi.fn();
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(
      <ChunkBoundary reload={reload}>
        <Boom />
      </ChunkBoundary>,
    );
    expect(screen.getByRole("alert").textContent).toBe("没能打开，请检查网络后重新加载");
    fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("says something went wrong for any other error, with the same button, and logs the original error", () => {
    const reload = vi.fn();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    render(
      <ChunkBoundary reload={reload}>
        <Boom message="Cannot read properties of undefined" />
      </ChunkBoundary>,
    );
    expect(screen.getByRole("alert").textContent).toBe("出了点问题，请重新加载");
    expect(log.mock.calls.some((args) => args.some((a) => a instanceof Error && a.message === "Cannot read properties of undefined"))).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["Failed to fetch dynamically imported module: /assets/AppShell-x.js", "Error"],
    ["error loading dynamically imported module", "Error"],
    ["Importing a module script failed.", "TypeError"],
    ["Unable to preload CSS for /assets/AppShell-x.css", "Error"],
    ["whatever", "ChunkLoadError"],
  ])("tells a chunk-load failure apart (%s, %s) and logs it", (message, name) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    render(
      <ChunkBoundary>
        <Boom message={message} name={name} />
      </ChunkBoundary>,
    );
    expect(screen.getByRole("alert").textContent).toBe("没能打开，请检查网络后重新加载");
    expect(log.mock.calls.some((args) => args.some((a) => a instanceof Error && a.message === message))).toBe(true);
  });

  it("shows its children when nothing fails", () => {
    render(<ChunkBoundary>fine</ChunkBoundary>);
    expect(screen.getByText("fine")).toBeTruthy();
  });
});

const page = (entry) => `<!doctype html><div id="root"></div><script src="/theme.js"></script><script type="module" crossorigin src="${entry}"></script>`;
const [MINE, NEWER] = ["/assets/index-aaaa.js", "/assets/index-bbbb.js"];
const serves = (answer) => vi.spyOn(globalThis, "fetch").mockImplementation(answer);

const storageOf = () => {
  const held = new Map();
  return { getItem: (k) => held.get(k) ?? null, setItem: (k, v) => void held.set(k, String(v)) };
};

// (A build the site takes no more, as its answer says: tests/stale-build.test.js.)
describe("reloadForBuild", () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("reloads once, then not again within the guard (a page that stays old cannot loop), and again after it", async () => {
    const storage = storageOf();
    const reload = vi.fn();
    let now = 1_000_000;
    const o = { storage, now: () => now, reload };
    await reloadForBuild(o);
    await reloadForBuild(o);
    expect(reload).toHaveBeenCalledTimes(1);
    now += RELOAD_GUARD_MS + 1;
    await reloadForBuild(o);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("does nothing when it cannot remember that it reloaded", async () => {
    const reload = vi.fn();
    const storage = { getItem: () => null, setItem: () => { throw new Error("no storage"); } };
    await reloadForBuild({ storage, now: () => 1, reload });
    expect(reload).not.toHaveBeenCalled();
  });

  it("waits while something not sent would be lost by it, and while somebody writes; one that waits already is enough", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const reload = vi.fn();
    const o = { storage: storageOf(), now: () => 1_000_000, reload };
    let goingUp = true;
    const off = reloadWaitsFor(() => goingUp);
    void reloadForBuild(o);
    void reloadForBuild({ ...o, storage: storageOf() });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(reload).not.toHaveBeenCalled();
    goingUp = false;
    document.body.innerHTML = '<div class="composer"><textarea>写到一半</textarea></div>';
    document.querySelector("textarea").focus();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(reload).not.toHaveBeenCalled();
    document.activeElement.blur();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reload).toHaveBeenCalledTimes(1);
    off();
  });
});

describe("installStaleChunkReload", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    document.body.innerHTML = page(MINE);
    serves(async () => new Response(page(NEWER)));
  });
  afterEach(() => vi.useRealTimers());
  /** The listener has asked the server and heard its answer. */
  const heard = () => vi.advanceTimersByTimeAsync(0);
  const setup = () => {
    const store = new Map();
    const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
    const target = new EventTarget();
    const reload = vi.fn();
    let clock = 1_000_000;
    const off = installStaleChunkReload({ target, storage, reload, now: () => clock });
    return { target, reload, off, advance: (ms) => (clock += ms) };
  };

  it("the server has a newer build: reloads once; a second error right after leaves it to the boundary (no loop)", async () => {
    const { target, reload } = setup();
    target.dispatchEvent(new Event("vite:preloadError"));
    await heard();
    expect(reload).toHaveBeenCalledTimes(1);
    target.dispatchEvent(new Event("vite:preloadError"));
    await heard();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("may reload again after the guard time", async () => {
    const { target, reload, advance } = setup();
    target.dispatchEvent(new Event("vite:preloadError"));
    await heard();
    advance(RELOAD_GUARD_MS + 1);
    target.dispatchEvent(new Event("vite:preloadError"));
    await heard();
    expect(reload).toHaveBeenCalledTimes(2);
  });

  // Seen in Safari's engine: a page left while a part of it was loading reloaded itself, and the person stayed where they were (e2e/legal.spec.mjs).
  it("the server still has this build: a page being left is let go, one still here a little later reloads", async () => {
    serves(async () => new Response(page(MINE)));
    const { target, reload } = setup();
    target.dispatchEvent(new Event("vite:preloadError"));
    await vi.advanceTimersByTimeAsync(LEAVING_MS - 1);
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  const offline = async () => Promise.reject(new TypeError("Failed to fetch"));
  it("no signal: nothing is reloaded, the page that is there stays; the server is asked again, less often each time, and reloads the page once it answers", async () => {
    const ask = serves(offline);
    const { target, reload } = setup();
    target.dispatchEvent(new Event("vite:preloadError"));
    // (Another part that does not come meanwhile asks nothing of its own.)
    target.dispatchEvent(new Event("vite:preloadError"));
    await vi.advanceTimersByTimeAsync(ASK_AGAIN_MS * 7);
    expect(ask).toHaveBeenCalledTimes(4);
    expect(reload).not.toHaveBeenCalled();
    ask.mockImplementation(async () => new Response(page(MINE)));
    await vi.advanceTimersByTimeAsync(ASK_AGAIN_MS * 8 + LEAVING_MS);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("…at once when the browser says it is online; just after another reload, as soon as that one is long enough ago", async () => {
    const ask = serves(async () => new Response(page(NEWER)));
    const { target, reload, advance } = setup();
    target.dispatchEvent(new Event("vite:preloadError"));
    await heard();
    expect(reload).toHaveBeenCalledTimes(1);
    ask.mockImplementation(offline);
    target.dispatchEvent(new Event("vite:preloadError"));
    await heard();
    ask.mockImplementation(async () => new Response(page(NEWER)));
    window.dispatchEvent(new Event("online"));
    await heard();
    expect(reload).toHaveBeenCalledTimes(1);
    advance(RELOAD_GUARD_MS + 1);
    window.dispatchEvent(new Event("online"));
    await heard();
    expect(reload).toHaveBeenCalledTimes(2);
  });

  /** A form as the app's are: React's, what the person has written of one field in it shown from its state. */
  function NameForm({ saved }) {
    const [name, setName] = useState(saved);
    return (
      <form>
        <input aria-label="昵称" value={name} data-saved={saved} onChange={(e) => setName(e.target.value)} />
        <textarea aria-label="人设" defaultValue="已保存的人设" />
      </form>
    );
  }
  const write = (field, value) => act(() => (field.focus(), fireEvent.change(field, { target: { value } })));

  // (The server is there and the file is not, and the line comes and goes: each time it was back the page loaded itself again, with no end.)
  it("a file that never comes: the page loads itself again three times in one tab and then leaves it to the button, however often the line is back; another build of the page begins anew", async () => {
    const storage = storageOf();
    const reload = vi.fn();
    let clock = 1_000_000;
    let off = () => {};
    /** The page is loaded in this tab, the file does not come as the line drops, and the line is back an hour later. */
    const load = async (entry) => {
      off();
      document.body.innerHTML = page(entry);
      const target = new EventTarget();
      const ask = serves(offline);
      off = installStaleChunkReload({ target, storage, reload, now: () => clock });
      target.dispatchEvent(new Event("vite:preloadError"));
      await heard();
      clock += 60 * 60_000;
      ask.mockImplementation(async () => new Response(page(entry)));
      window.dispatchEvent(new Event("online"));
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      return reload.mock.calls.length;
    };
    const times = [];
    for (let i = 0; i < 5; i += 1) times.push(await load(MINE));
    expect(times).toEqual([1, 2, 3, 3, 3]);
    expect(await load(NEWER)).toBe(4);
    off();
  });

  it("words in a form would be lost by a reload: not while they are there; the words in a chat's box are kept, and hold nothing up", async () => {
    const { target, reload } = setup();
    document.body.insertAdjacentHTML("beforeend", '<div class="composer"><textarea>在写</textarea></div>');
    render(<NameForm saved="" />);
    write(screen.getByLabelText("昵称"), "阿哲");
    target.dispatchEvent(new Event("vite:preloadError"));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(reload).not.toHaveBeenCalled();
    write(screen.getByLabelText("昵称"), "");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  // (我的资料 opens with the name and the account name in its boxes, and stays open for hours.)
  it("a form that opened with words in it holds nothing up, looked into or not; once something in it is another it does, emptied as well, until it is as it was", async () => {
    const { target, reload } = setup();
    render(<NameForm saved="阿哲" />);
    const field = screen.getByLabelText("昵称");
    field.focus();
    write(field, "阿");
    write(screen.getByLabelText("人设"), "");
    field.focus();
    target.dispatchEvent(new Event("vite:preloadError"));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    write(screen.getByLabelText("人设"), "已保存的人设");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(reload).not.toHaveBeenCalled();
    write(field, "阿哲");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reload).toHaveBeenCalledTimes(1);
    const other = setup();
    other.target.dispatchEvent(new Event("vite:preloadError"));
    await heard();
    expect(other.reload).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["leaves the box", () => document.activeElement.blur()],
    ["empties it (the message is sent)", () => (document.activeElement.value = "")],
    ["puts the page away", () => {
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    }],
  ])("whoever is writing in a chat's box keeps the cursor: the page waits until the person %s", async (_what, done) => {
    const { target, reload } = setup();
    document.body.insertAdjacentHTML("beforeend", '<div class="composer"><textarea>写到一半</textarea></div>');
    document.querySelector(".composer textarea").focus();
    target.dispatchEvent(new Event("vite:preloadError"));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(reload).not.toHaveBeenCalled();
    done();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("a file not sent yet, of a chat that is not open: not while it goes up, nor while its message is on its way; then the page reloads", async () => {
    const { target, reload } = setup();
    const up = fakeUploads();
    const answer = deferred();
    const layer = createDataLayer({
      transport: fakeTransport({ sync: () => syncOf([direct(D1, ANN, { lastSeq: 1 })], range(D1, 1, 1)) }),
      api: { uploadAttachment: up.uploadAttachment, sendMessage: () => answer.promise, sentByTxn: async () => Promise.reject(apiError(404, "not_found")) },
      timers: fakeTimers(),
      random: () => 0.5,
      uuid: () => "tx-1",
    });
    const pass = (ms) => act(() => vi.advanceTimersByTimeAsync(ms));
    render(<StoreProvider dataLayer={layer}>another page</StoreProvider>);
    act(() => layer.start());
    await pass(100);
    act(() => void layer.actions.stage(D1, [fakeFile("a.pdf", 100)]));
    target.dispatchEvent(new Event("vite:preloadError"));
    await pass(10 * 60_000);
    expect([up.calls.length, reload.mock.calls.length]).toEqual([1, 0]);
    up.finish(0);
    await pass(100);
    act(() => void layer.actions.sendStaged(D1, ""));
    await pass(10 * 60_000);
    expect(reload).not.toHaveBeenCalled();
    answer.resolve({ message: wire(D1, 2, ME_ID, "a.pdf", { clientTxn: "tx-1" }) });
    await pass(60_000);
    expect(reload).toHaveBeenCalledTimes(1);
    act(() => layer.stop());
  });

  // (A browser set to keep nothing: a file that stays gone would reload the page for ever. The boundary's button is left.)
  it("where the browser keeps nothing at all, it never reloads by itself", async () => {
    const target = new EventTarget();
    const reload = vi.fn();
    const off = installStaleChunkReload({ target, storage: null, reload });
    target.dispatchEvent(new Event("vite:preloadError"));
    await heard();
    expect(reload).not.toHaveBeenCalled();
    off();
  });

  it("does not reload when it cannot remember that it did, and stops listening when removed", async () => {
    const target = new EventTarget();
    const reload = vi.fn();
    const off = installStaleChunkReload({ target, storage: { getItem: () => null, setItem: () => { throw new Error("blocked"); } }, reload });
    target.dispatchEvent(new Event("vite:preloadError"));
    await heard();
    expect(reload).not.toHaveBeenCalled();
    off();
    const again = setup();
    again.off();
    again.target.dispatchEvent(new Event("vite:preloadError"));
    await heard();
    expect(again.reload).not.toHaveBeenCalled();
  });
});

// (The PDF drawing: a phone that lost its signal keeps its page and its chat; a tab older than the last deploy can never load it.)
describe("optionalChunk: a chunk the app can do without", () => {
  const failed = new TypeError("Failed to fetch dynamically imported module");
  let store;
  let reload;
  let optionalChunk;
  const load = (work) => optionalChunk(work, { storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) }, reload, now: () => 1_000_000 });
  beforeEach(async () => {
    store = new Map();
    reload = vi.fn();
    document.body.innerHTML = page(MINE);
    vi.resetModules(); // (what a page has lost already is the page's)
    ({ optionalChunk } = await import("../src/staleChunk.js"));
  });

  it("the server has a newer build: the page reloads itself, once, and the caller still hears that it failed", async () => {
    const ask = serves(async () => new Response(page(NEWER)));
    await expect(load(() => Promise.reject(failed))).rejects.toBe(failed);
    expect(ask).toHaveBeenCalledWith("/", expect.objectContaining({ cache: "no-store" }));
    expect(reload).toHaveBeenCalledTimes(1);
    await expect(load(() => Promise.reject(failed))).rejects.toBe(failed);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["no signal", async () => Promise.reject(new TypeError("Failed to fetch"))],
    ["the same build", async () => new Response(page(MINE))],
    ["a service that is starting", async () => new Response(page(NEWER), { status: 503 })],
    ["another site's page (a hotel's sign-in)", async () => new Response("<html>Wi-Fi</html>")],
  ])("%s: nothing is reloaded", async (_what, answer) => {
    serves(answer);
    await expect(load(() => Promise.reject(failed))).rejects.toBe(failed);
    expect(reload).not.toHaveBeenCalled();
  });

  // (Chrome answers a second `import()` of a file that failed with the first one's failure, for as long as the page lives.)
  it("it fails again although the server is there with the same build: asking for it a third time would not help either, the page reloads itself", async () => {
    serves(async () => Promise.reject(new TypeError("Failed to fetch")));
    await expect(load(() => Promise.reject(failed))).rejects.toBe(failed);
    await expect(load(() => Promise.reject(failed))).rejects.toBe(failed);
    expect(reload).not.toHaveBeenCalled();
    serves(async () => new Response(page(MINE)));
    await expect(load(() => Promise.reject(failed))).rejects.toBe(failed);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  // (What Vite's own `import()` does with a file that is gone — vite 8, `handlePreloadError`: it tells the page, and throws unless the page took the event.)
  it("fails as Vite says it, with the page's own listener there: that one reloads nothing, and the failure is heard", async () => {
    const target = new EventTarget();
    const { installStaleChunkReload: install } = await import("../src/staleChunk.js");
    const off = install({ target, storage: { getItem: () => null, setItem: () => {} }, reload });
    const gone = async () => {
      const event = new Event("vite:preloadError", { cancelable: true });
      target.dispatchEvent(event);
      if (!event.defaultPrevented) throw failed;
    };
    serves(async () => Promise.reject(new TypeError("Failed to fetch")));
    await expect(load(gone)).rejects.toBe(failed);
    expect(reload).not.toHaveBeenCalled();
    serves(async () => new Response(page(NEWER)));
    await expect(load(gone)).rejects.toBe(failed);
    expect(reload).toHaveBeenCalledTimes(1);
    off();
  });

  it("a file asked for anew each time (the Markdown worker's): only a newer build reloads the page", async () => {
    const deps = { storage: { getItem: () => null, setItem: () => {} }, reload };
    serves(async () => new Response(page(MINE)));
    await reloadForNewer(deps);
    expect(reload).not.toHaveBeenCalled();
    serves(async () => new Response(page(NEWER)));
    await reloadForNewer(deps);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("loaded: the server is asked nothing", async () => {
    const ask = serves(async () => new Response(page(MINE)));
    await expect(load(async () => "chunk")).resolves.toBe("chunk");
    expect(ask).not.toHaveBeenCalled();
  });
});
