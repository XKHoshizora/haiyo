// @vitest-environment jsdom
// The list's place is the reader's. Give jsdom the rectangles a scrolled chat would have, including one row only
// partly in sight and one ending exactly at the top. Watch for a write too: putting the list back after moving it
// would still be a jump. The browser story checks the same with the real flex gap and the browser's scroll anchoring.
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import { GistDivider, useGistFold } from "../src/pages/GistDivider.jsx";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const line = (state) => <ol><GistDivider state={state} agentName="A" /></ol>;

describe("the line between the messages", () => {
  it("says what is happening once and politely while the four points gather", () => {
    render(line("working"));
    const status = screen.getByRole("status");
    expect(status.getAttribute("aria-live")).toBe("polite");
    expect(status.textContent).toBe("正在整理前面的对话");
    expect(status.querySelector("svg").getAttribute("aria-hidden")).toBe("true");
    expect(status.querySelectorAll("circle")).toHaveLength(5);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("settles into the core and the Agent's name with no announcement and nothing to open", () => {
    const { container, rerender } = render(line("working"));
    const divider = screen.getByRole("status");
    rerender(line("done"));
    expect(divider.textContent).toBe("前面的对话，A 已经整理好啦");
    expect(divider.querySelectorAll("circle")).toHaveLength(1);
    expect(divider.querySelector("svg").getAttribute("aria-hidden")).toBe("true");
    expect(divider.tabIndex).toBe(-1);
    expect(container.querySelector('[role="status"], [aria-live], button, [role="button"], a, [tabindex]')).toBeNull();
    divider.focus();
    expect(document.activeElement === divider).toBe(false);
  });
});

const tick = (ms) => act(() => vi.advanceTimersByTime(ms));
const rect = (top, bottom) => () => new DOMRect(0, top, 360, bottom - top);

describe("making room in a scrolled chat", () => {
  function chatAt(end, scrollTop = 137) {
    const view = (shown) => (
      <ol style={{ overflowY: "auto", rowGap: 12 }}>
        <li />
        {shown && <GistDivider state="working" />}
        <li />
      </ol>
    );
    const chat = render(view(false));
    const list = chat.container.firstElementChild;
    Object.defineProperties(list, { scrollHeight: { value: 1000 }, clientHeight: { value: 360 } });
    list.getBoundingClientRect = rect(100, 460);
    list.firstElementChild.getBoundingClientRect = rect(end - 80, end);
    list.lastElementChild.getBoundingClientRect = rect(end + 60, end + 140);
    list.scrollTop = scrollTop;
    const write = vi.spyOn(list, "scrollTop", "set");
    chat.rerender(view(true));
    return { list, write, remove: () => chat.rerender(view(false)) };
  }

  it.each([520, 280])("keeps the first visible row still when the preceding row ends at %i", (end) => {
    const { write, remove } = chatAt(end);
    remove();
    expect(write).not.toHaveBeenCalled();
  });

  it("makes room above the reader and checks again after the reader scrolls up", () => {
    const { list, remove } = chatAt(100);
    expect(list.scrollTop).toBe(185);
    list.scrollTop = 20;
    list.firstElementChild.getBoundingClientRect = rect(105, 185);
    remove();
    expect(list.scrollTop).toBe(20);
  });

  it("keeps the newest reply in place when following the end of the chat", () => {
    const { list, remove } = chatAt(280, 592);
    expect(list.scrollTop).toBe(640);
    remove();
    expect(list.scrollTop).toBe(592);
  });
});

function gathering({ top = 100, bottom = 460, state = "working" } = {}) {
  vi.useFakeTimers();
  const view = (phase) => (
    <ol className="messages">
      <li className="msg" data-msg="1" />
      <li className="msg" data-msg="2" />
      <li className="msg-system" data-msg="3" />
      <li className="msg" data-msg="4" />
      {phase && <GistDivider state={phase} agentName="A" />}
      <li className="msg" data-msg="5" />
    </ol>
  );
  const chat = render(view(state));
  const list = chat.container.firstElementChild;
  const rows = [...list.querySelectorAll("[data-msg]")];
  const divider = list.querySelector(".gist-divider");
  list.getBoundingClientRect = rect(top, bottom);
  divider.getBoundingClientRect = rect(320, 344);
  const ends = [40, 100, 180, 220, 320, 400];
  rows.forEach((row, i) => { row.getBoundingClientRect = rect(ends[i], ends[i + 1]); });
  list.scrollTop = 137;
  const write = vi.spyOn(list, "scrollTop", "set");
  const hook = renderHook((phase) => useGistFold(list, phase ? divider : null, phase), { initialProps: state });
  return {
    list, rows, divider,
    phase(next) {
      chat.rerender(view(next));
      hook.rerender(next);
    },
    folded() {
      return rows.map((row) => row.classList.contains("gist-fold"));
    },
    still() {
      expect(list.scrollTop).toBe(137);
      expect(write).not.toHaveBeenCalled();
    },
  };
}

describe("gathering only the bubbles in sight above the line", () => {
  it("waits for the line, goes upwards forty milliseconds apart, reads once and gives the rows back", () => {
    const { list, rows, phase, folded, still } = gathering({ top: 125 });
    const before = rows.map((row) => row.outerHTML);
    still();
    tick(239);
    expect(folded().some(Boolean)).toBe(false);
    tick(1);
    expect(folded()).toEqual([false, false, false, true, false]);
    tick(39);
    expect(folded()[1]).toBe(false);
    tick(1);
    expect(folded()).toEqual([false, true, false, true, false]);
    expect(rows.every((row) => !row.hasAttribute("style"))).toBe(true);
    tick(219);
    expect(list.querySelector(".gist-band")).toBeNull();
    tick(1);
    expect(list.querySelectorAll(".gist-band")).toHaveLength(1);
    still();
    tick(600);
    expect(list.querySelector(".gist-band")).toBeNull();
    tick(6000);
    expect(folded()).toEqual([false, true, false, true, false]);
    expect(list.querySelector(".gist-band")).toBeNull();
    phase("done");
    expect(folded().some(Boolean)).toBe(false);
    still();
    tick(300);
    expect(rows.map((row) => row.outerHTML)).toEqual(before);
    still();
  });

  it("cancels the stagger and the pass when the answer comes early", () => {
    const { list, phase, folded, still } = gathering();
    tick(245);
    phase("done");
    tick(300);
    expect(folded().some(Boolean)).toBe(false);
    expect(list.querySelector(".gist-band, .gist-back")).toBeNull();
    still();
  });

  it("fades a failed line without another announcement and leaves nothing behind", () => {
    const { list, phase, folded, still } = gathering();
    tick(550);
    phase(null);
    expect(list.querySelector(".gist-leaving")?.getAttribute("aria-hidden")).toBe("true");
    expect(list.querySelector("[aria-live], .gist-band")).toBeNull();
    expect(folded().some(Boolean)).toBe(false);
    still();
    tick(300);
    expect(list.children).toHaveLength(5);
    expect(list.querySelector(".gist-back")).toBeNull();
    still();
  });

  it("lets go if the line itself leaves the list while the caller still says working", async () => {
    const { list, divider, folded, still } = gathering();
    tick(300);
    await act(async () => { divider.remove(); });
    tick(300);
    expect(folded().some(Boolean)).toBe(false);
    expect(list.children).toHaveLength(5);
    still();
  });

  it("leaves the list alone when the older messages are out of sight", () => {
    const { list, folded, still } = gathering({ top: 344 });
    tick(550);
    expect(folded().some(Boolean)).toBe(false);
    expect(list.querySelector(".gist-band")).toBeNull();
    still();
  });

  it("does not gather a row that left the screen during the stagger", () => {
    const { rows, folded } = gathering();
    tick(250);
    rows[1].getBoundingClientRect = rect(10, 99);
    tick(50);
    expect(folded()).toEqual([false, false, false, true, false]);
  });

  it("plays nothing for a divider already settled when the chat opens", () => {
    const { list, folded, still } = gathering({ state: "done" });
    tick(550);
    expect(folded().some(Boolean)).toBe(false);
    expect(list.querySelector(".gist-band")).toBeNull();
    still();
  });

  it("keeps just the line and its words under reduced motion", () => {
    vi.spyOn(window, "matchMedia").mockImplementation((media) => ({ media, matches: media === "(prefers-reduced-motion: reduce)", addEventListener() {}, removeEventListener() {} }));
    const { list, phase, folded, still } = gathering();
    tick(550);
    expect(screen.getByRole("status").textContent).toBe("正在整理前面的对话");
    expect(folded().some(Boolean)).toBe(false);
    expect(list.querySelector(".gist-band")).toBeNull();
    phase("done");
    expect(list.querySelector(".gist-divider").textContent).toBe("前面的对话，A 已经整理好啦");
    still();
  });
});
