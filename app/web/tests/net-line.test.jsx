// @vitest-environment jsdom
// The one line about the network: under the header of what a person sees, after three seconds without a connection, gone at once when it is back.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, screen } from "@testing-library/react";
import { ANN, D1, ME_ID, apiError, direct, syncOf, wire } from "./fixtures.js";
import { flush, installBrowser, openApp } from "./harness.jsx";
import { COARSE_QUERY, PHONE_QUERY } from "../src/ui/pointer.js";
import { ONE_COLUMN_MAX } from "../src/ui/breakpoints.js";

const LINE = "网络断开，正在重连";
const lines = () => screen.queryAllByText(LINE);
const sync = () => syncOf([direct(D1, ANN, { lastSeq: 2, readSeq: 2 })], [wire(D1, 1, ANN, "早"), wire(D1, 2, ME_ID, "早呀")]);
/** The network is gone: the socket falls and no ticket can be had. */
const lose = async (app) => {
  app.transport.handlers.ticket = () => {
    throw apiError(0, "network_error");
  };
  await act(async () => app.transport.socket.drop(1006));
  await flush();
};
const pass = async (app, ms) => {
  await act(async () => app.timers.advance(ms));
  await flush();
};

beforeEach(installBrowser);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.matchMedia;
});

describe("no network", () => {
  it("is said once, under the list's header, after three seconds, and is gone the moment the connection is back", async () => {
    history.replaceState(null, "", `/chat/${D1}`);
    const app = await openApp({ sync });
    await lose(app);
    await pass(app, 2_900);
    expect(lines()).toHaveLength(0);
    await pass(app, 200);
    expect(lines()).toHaveLength(1);
    expect(lines()[0].getAttribute("role")).toBe("status");
    expect(lines()[0].previousElementSibling.className).toBe("list-head");
    // It stays while one attempt after the other fails, and nothing of it is on a message.
    await pass(app, 60_000);
    expect(lines()).toHaveLength(1);
    app.transport.handlers.ticket = () => undefined;
    await pass(app, 60_000);
    expect(app.layer.getSnapshot().connection).toBe("live");
    expect(lines()).toHaveLength(0);
  });

  it("a connection that is back within three seconds is nobody's business", async () => {
    const app = await openApp({ sync });
    await act(async () => app.transport.socket.drop(1006));
    await pass(app, 2_900);
    expect(app.layer.getSnapshot().connection).toBe("live");
    await pass(app, 10_000);
    expect(lines()).toHaveLength(0);
  });

  it("stands under a chat's own header where only the chat is shown (a phone)", async () => {
    window.matchMedia = (query) => ({ matches: [PHONE_QUERY, COARSE_QUERY, `(max-width: ${ONE_COLUMN_MAX}px)`].includes(query), media: query, addEventListener() {}, removeEventListener() {} });
    history.replaceState(null, "", `/chat/${D1}`);
    const app = await openApp({ sync });
    await lose(app);
    await pass(app, 3_000);
    expect(document.querySelector(".chat-head").nextElementSibling.textContent).toBe(LINE);
  });

  it("a page that was away says nothing on waking: the three seconds are counted from when it is looked at again", async () => {
    const seen = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const look = async (state) => {
      seen.mockReturnValue(state);
      await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    };
    const app = await openApp({ sync });
    await lose(app);
    await look("hidden");
    // (A phone freezes the page, its timers with it: they are long over when it runs again, before anything has been tried.)
    await pass(app, 60_000);
    expect(lines()).toHaveLength(0);
    await look("visible");
    await pass(app, 2_900);
    expect(lines()).toHaveLength(0);
    await pass(app, 200);
    expect(lines()).toHaveLength(1);
    // Said before I left, it is not the first thing I see either.
    await look("hidden");
    await look("visible");
    expect(lines()).toHaveLength(0);
    await pass(app, 3_000);
    expect(lines()).toHaveLength(1);
  });

  it("a newer page of mine in this one's place is no lost network; none when its turn comes again is", async () => {
    const app = await openApp({ sync });
    await act(async () => app.transport.socket.drop(4002));
    await pass(app, 30_000);
    expect(lines()).toHaveLength(0);
    expect(app.layer.getSnapshot().failed).toBe(false);
    app.transport.handlers.ticket = () => {
      throw apiError(0, "network_error");
    };
    await pass(app, 45_000);
    expect(lines()).toHaveLength(0);
    await pass(app, 3_000);
    expect(lines()).toHaveLength(1);
  });

  it("the browser's word is taken: gone offline, the socket is given up at once; online again, the next attempt does not wait", async () => {
    const app = await openApp({ sync });
    const attempts = () => app.transport.log.filter((x) => x === "connect").length;
    app.transport.handlers.ticket = () => {
      throw apiError(0, "network_error");
    };
    await act(async () => window.dispatchEvent(new Event("offline")));
    await flush();
    expect(app.layer.getSnapshot().connection).toBe("reconnecting");
    await pass(app, 120_000);
    expect(lines()).toHaveLength(1);
    app.transport.handlers.ticket = () => undefined;
    const before = attempts();
    await act(async () => window.dispatchEvent(new Event("online")));
    await flush();
    expect(attempts()).toBe(before + 1);
    expect(app.layer.getSnapshot().connection).toBe("live");
    expect(lines()).toHaveLength(0);
  });
});
