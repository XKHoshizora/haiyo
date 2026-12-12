// @vitest-environment jsdom
// The app icon's number in the iOS shell, at the level of the whole app (AppShell's `IconNumber` → shell/push.js `setBadge`): after the
// account's first sync the page says the two tab numbers together, and again at every change — also on a phone inside a conversation,
// where no tab bar is drawn. (shell-push.test.js covers `setBadge` itself; this file covers the wiring, which a first version got wrong.)
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, screen } from "@testing-library/react";
import { COARSE_QUERY, PHONE_QUERY } from "../src/ui/pointer.js";
import { stopShell, startShell } from "../src/shell/bridge.js";
import { pushSessionEnded } from "../src/shell/push.js";
import { ANN, BO, D1, direct, emptySocial, syncOf, wire } from "./fixtures.js";
import { CY, D2, PEOPLE, click, flush, installBrowser, openApp, push, request } from "./harness.jsx";
import { installShell } from "./shell-fake.js";

let shell;
beforeEach(async () => {
  installBrowser();
  shell = installShell();
  await startShell();
});
afterEach(async () => {
  cleanup();
  await pushSessionEnded();
  stopShell();
  delete window.webkit;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const sets = () => shell.named("badge.set").map((c) => c.args.n);
// Two unread from ANN, one from BO; one friend request waits.
const sync = () => syncOf([direct(D1, ANN, { lastSeq: 2, readSeq: 0, unread: 2 }), direct(D2, BO, { lastSeq: 1, readSeq: 0, unread: 1 })], [wire(D1, 1, ANN, "早"), wire(D1, 2, ANN, "在吗"), wire(D2, 1, BO, "嗨")]);
const social = () => ({ ...emptySocial(), friends: [PEOPLE[ANN]], incoming: [request("r1", PEOPLE[CY])] });

describe("the icon's number, from the app", () => {
  it("wide: after the first sync the two tab numbers together are said, once; a new message says the new number", async () => {
    const { transport } = await openApp({ sync, social: social() });
    await flush();
    expect(sets()).toEqual([4]); // (2 + 1 unread, one request waiting)
    await push(transport, { type: "message", message: wire(D2, 2, BO, "还在") });
    await flush();
    expect(sets()).toEqual([4, 5]);
  });

  it("phone, inside a conversation (no tab bar): a message elsewhere still changes the icon", async () => {
    window.matchMedia = (query) => ({ matches: [PHONE_QUERY, COARSE_QUERY].includes(query), media: query, addEventListener() {}, removeEventListener() {} });
    const { transport } = await openApp({ sync, social: social() });
    await flush();
    const first = sets().at(-1);
    await click(screen.getAllByText(/.+/, { selector: ".row-name" })[0]);
    await flush();
    expect(document.querySelector('nav[aria-label="主导航"]')).toBeNull();
    const before = sets().at(-1);
    expect(before).toBeLessThanOrEqual(first);
    await push(transport, { type: "message", message: wire(D2, 2, BO, "还在") });
    await flush();
    expect(sets().at(-1)).not.toBe(before);
  });
});
