// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { StoreProvider, emptyState } from "../src/data/store.jsx";
import { formatMessageAt, formatMessageTitle, formatTimeLine } from "../src/data/viewmodel.js";
import { ChatView } from "../src/pages/ChatView.jsx";

const person = (id, name) => ({ id, kind: "person", name, handle: `@${id}`, cell: [0, 0] });
const text = (id, from, body, extra = {}) => ({ id, from, kind: "text", text: body, at: "10:00", status: "read", ...extra });
const quoting = (id, from, body) => ({ replyTo: id, quote: { seq: Number(id.slice(1)), visible: true, from, text: body, kind: "text", attachmentName: null } });

function stateWithChats() {
  const s = emptyState(person("me", "你"));
  s.people.ann = person("ann", "小安");
  s.people.bo = person("bo", "阿波");
  s.convs.d1 = {
    id: "d1",
    type: "human",
    title: null,
    members: ["me", "ann"],
    admin: null,
    unread: 0,
    found: () => [],
    at: "10:02",
    messages: [text("m1", "ann", "早上好"), text("m2", "me", "早", quoting("m1", "ann", "早上好")), text("m3", "ann", "今天见面吗")],
  };
  s.convs.g1 = {
    id: "g1",
    type: "group",
    title: "周末小组",
    members: ["me", "ann", "bo"],
    admin: "me",
    unread: 0,
    found: () => [],
    at: "10:05",
    messages: [text("m1", "bo", "周六可以吗"), text("m2", "ann", "可以", quoting("m1", "bo", "周六可以吗")), text("m3", "me", "好的")],
  };
  s.order = ["g1", "d1"];
  s.nav.convId = "d1";
  return s;
}

beforeAll(() => {
  Element.prototype.scrollIntoView = () => {};
});
afterEach(cleanup);

function mount(convId) {
  const state = stateWithChats();
  return render(
    <StoreProvider initialState={state}>
      <ChatView conv={state.convs[convId]} />
    </StoreProvider>,
  );
}

describe("chat view smoke", () => {
  it("renders a direct chat with a reply quote", () => {
    mount("d1");
    expect(screen.getByText("今天见面吗")).toBeTruthy();
    expect(screen.getByText("早上好", { selector: "blockquote > button > span" })).toBeTruthy();
    expect(screen.queryByText("群资料")).toBeNull();
  });

  it("renders a group chat with its group profile button", () => {
    mount("g1");
    expect(screen.getByRole("heading", { name: "周末小组" })).toBeTruthy();
    expect(screen.getByText("周六可以吗", { selector: "blockquote > button > span" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "群资料" })).toBeTruthy();
  });

  it("shows a message from yesterday under a time line 昨天 HH:mm, with the full time on hover (none over the message itself)", () => {
    const state = stateWithChats();
    const ms = new Date(2026, 10, 16, 23, 5).getTime();
    const now = new Date(2026, 10, 17, 9, 0).getTime();
    state.convs.d1.messages = [
      text("m1", "ann", "昨晚的话", {
        at: formatMessageAt(ms, now),
        atTitle: formatMessageTitle(ms),
        atLine: formatTimeLine(ms, now),
        createdAt: new Date(ms).toISOString(),
      }),
    ];
    render(
      <StoreProvider initialState={state}>
        <ChatView conv={state.convs.d1} />
      </StoreProvider>,
    );
    const line = screen.getByText("昨天 23:05");
    expect(line.matches("li.msg-time")).toBe(true);
    const item = line.nextElementSibling;
    expect(item.dataset.msg).toBe("m1");
    expect(item.querySelector(".msg-main").getAttribute("title")).toBe("2026年11月16日 星期一 23:05");
    expect(item.querySelector("time")).toBeNull();
  });

  it("names nobody over a direct chat's messages; a group names the others over theirs, never me", () => {
    mount("d1");
    expect(document.querySelectorAll(".msg-meta")).toHaveLength(0);
    cleanup();
    mount("g1");
    const meta = (id) => document.querySelector(`[data-msg="${id}"] .msg-meta`);
    expect(meta("m1").querySelector("strong").textContent).toBe("阿波");
    expect(meta("m3")).toBeNull();
  });
});
