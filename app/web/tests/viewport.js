import { act, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, vi } from "vitest";

export function installViewport(listeners) {
  for (const key of Object.keys(listeners)) delete listeners[key];
  const vv = {
    scale: 1,
    offsetLeft: 0,
    offsetTop: 0,
    width: 402,
    height: 874,
    addEventListener: (type, fn) => (listeners[type] ??= new Set()).add(fn),
    removeEventListener: (type, fn) => listeners[type]?.delete(fn),
  };
  Object.defineProperty(window, "visualViewport", { configurable: true, value: vv });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 874 });
  return vv;
}

export function installKeyboardViewport(listeners) {
  const vv = installViewport(listeners);
  window.scrollTo = vi.fn();
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((fn) => setTimeout(() => fn(Date.now()), 16));
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => clearTimeout(id));
  return vv;
}

export function setupViewport() {
  const listeners = {};
  let vv;
  beforeEach(() => {
    vv = installViewport(listeners);
  });
  afterEach(() => {
    cleanup();
    delete window.visualViewport;
  });
  const frame = () => act(() => new Promise((done) => requestAnimationFrame(() => done())));
  const fire = async (type) => {
    listeners[type]?.forEach((fn) => fn());
    await frame();
  };
  return { get vv() { return vv; }, listeners, frame, fire };
}
