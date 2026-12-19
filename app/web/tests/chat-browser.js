import { act, cleanup } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, vi } from "vitest";

export function setupChatBrowser({ visible = false } = {}) {
  beforeAll(() => {
    Element.prototype.scrollIntoView = () => {};
    if (visible) Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
  });
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(Element.prototype, "getClientRects").mockImplementation(() => [{ top: 0 }]);
    history.replaceState(null, "", "/");
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
}

export const flush = () =>
  act(async () => {
    for (let i = 0; i < 6; i += 1) await vi.advanceTimersByTimeAsync(0);
  });
