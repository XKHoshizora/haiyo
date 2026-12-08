// @vitest-environment jsdom
// The picture loader's own script (src/vendor/hoshizora-design/ai-image-loader.mjs, the owner's component) is a chunk of its own
// (HZD-LAZY): it leaves the signed-in application's first bundle and is asked for the first time a drawing's card is made. A card made
// before it has come is built when it comes and told what its card was told meanwhile; a card gone by then is never built; a chunk that
// cannot be loaded leaves an arriving picture simply shown. Each test reads fresh modules (the chunk's state is per module), the
// component's stand-in (tests/hoshizora-fake.js) behind a gate the test opens.
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { deferred, settle } from "./fixtures.js";

const VENDOR = "../src/vendor/hoshizora-design/ai-image-loader.mjs";

afterEach(() => {
  cleanup();
  vi.doUnmock(VENDOR);
  vi.resetModules();
});

/** Fresh page modules whose loader chunk waits for `gate` (rejected: it cannot be loaded); counts how often it is asked for. */
async function fresh(gate) {
  vi.resetModules();
  const asked = { count: 0 };
  vi.doMock(VENDOR, async () => {
    asked.count += 1;
    await gate.promise;
    return import("./hoshizora-fake.js");
  });
  const { PictureLoader, loadImageLoader } = await import("../src/ui/AiImageLoader.jsx");
  const { loaders } = await import("./hoshizora-fake.js");
  return { PictureLoader, loadImageLoader, loaders, asked };
}

const open = async (gate) =>
  act(async () => {
    gate.resolve();
    await settle();
  });

describe("the picture loader's chunk", () => {
  it("is not asked for until a drawing's card is made; a card made before it comes is an empty frame, built when it comes", async () => {
    const gate = deferred();
    const { PictureLoader, loaders, asked } = await fresh(gate);
    // (Reading the page's module asks for nothing: the script is not in its bundle.)
    expect(asked.count).toBe(0);
    const { container, rerender } = render(<PictureLoader drawKey="d1" aspect="1 / 1" />);
    await settle();
    expect(asked.count).toBe(1);
    expect(container.querySelector(".picture-loader")).not.toBeNull();
    expect(container.querySelector(".ail")).toBeNull();
    expect(loaders).toHaveLength(0);
    // What the card is told meanwhile is kept: how far the vendor says it is.
    rerender(<PictureLoader drawKey="d1" aspect="1 / 1" progress={0.4} />);
    // A second card meanwhile asks for nothing more.
    render(<PictureLoader drawKey="d2" aspect="1 / 1" failed />);
    await settle();
    expect(asked.count).toBe(1);
    await open(gate);
    expect(loaders).toHaveLength(2);
    expect(container.querySelector(".picture-loader .ail")).not.toBeNull();
    const [d1, d2] = loaders;
    expect(d1.calls).toEqual([["start"], ["setProgress", 0.4]]);
    // (A failed card is a loader started and failed at once, as when the script was here.)
    expect(d2.calls).toEqual([["start"], ["fail"]]);
    // Once it is here, a card is built as it is made.
    render(<PictureLoader drawKey="d3" aspect="1 / 1" />);
    expect(loaders).toHaveLength(3);
    expect(asked.count).toBe(1);
  });

  it("a card gone before the chunk comes is never built; a picture that arrived meanwhile is handed over when it comes, and develops", async () => {
    const gate = deferred();
    const { PictureLoader, loaders } = await fresh(gate);
    const gone = render(<PictureLoader drawKey="gone" aspect="1 / 1" />);
    gone.unmount();
    const img = document.createElement("img");
    const onDone = vi.fn();
    render(<PictureLoader drawKey="d1" aspect="1 / 1" result={img} onDone={onDone} />);
    await settle();
    await open(gate);
    expect(loaders).toHaveLength(1);
    expect(loaders[0].calls).toEqual([["start"], ["resolve", img]]);
    expect(onDone).not.toHaveBeenCalled();
    act(() => loaders[0].finish());
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("a chunk that cannot be loaded: no error, the card stays an empty frame, and a picture that arrives is simply shown (its arrival settles)", async () => {
    const { PictureLoader, loadImageLoader, loaders } = await fresh(deferred());
    // (The chunk asked for as the page would, and refused — as a stale tab's import is.)
    const refused = deferred();
    loadImageLoader(() => refused.promise);
    const onDone = vi.fn();
    const { container, rerender } = render(<PictureLoader drawKey="d1" aspect="1 / 1" onDone={onDone} />);
    await act(async () => {
      refused.reject(new Error("Failed to fetch dynamically imported module"));
      await settle();
    });
    expect(loaders).toHaveLength(0);
    expect(container.querySelector(".picture-loader")).not.toBeNull();
    expect(onDone).not.toHaveBeenCalled();
    const img = document.createElement("img");
    rerender(<PictureLoader drawKey="d1" aspect="1 / 1" result={img} onDone={onDone} />);
    expect(onDone).toHaveBeenCalledTimes(1);
    // A card made after the failure, with its picture: settled too; nothing is asked for again.
    const later = vi.fn();
    render(<PictureLoader drawKey="d2" aspect="1 / 1" result={img} onDone={later} />);
    expect(later).toHaveBeenCalledTimes(1);
    expect(loaders).toHaveLength(0);
  });
});
