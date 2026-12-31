// @vitest-environment jsdom
// The owner's two lines are choices of the caller. In particular the activity sent to everyone in a group can never
// turn into the owner's words, and making a search openable does not make the line beside it openable too.
import React from "react";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { StoreProvider, emptyState } from "../src/data/store.jsx";
import { StreamBubble, activityLine } from "../src/pages/AgentChatBits.jsx";
import { ChatView } from "../src/pages/ChatView.jsx";
import { ReplyLookups } from "../src/pages/ReplyLookups.jsx";

afterEach(cleanup);

function chat() {
  const state = emptyState({ id: "me", name: "M" });
  state.siteModels = [];
  state.providers = {};
  state.agents.a = { reasoning: "none", model: null, id: "a", name: "A", mine: true, ownerId: "me" };
  const conv = { id: "c", type: "agent", agentId: "a", members: ["me", "a"], messages: [], found: () => [], run: { id: "r", status: "running" } };
  state.convs.c = conv;
  return { state, conv };
}

describe("the words of thinking back", () => {
  it("leaves an ordinary chat as it was even when a run carries an unknown activity", () => {
    const { state, conv } = chat();
    const view = (run) => (
      <StoreProvider initialState={state}>
        <ChatView conv={{ ...conv, run }} />
      </StoreProvider>
    );
    const { container, rerender } = render(view(conv.run));
    const ordinary = container.innerHTML;
    expect(screen.getByText("正在回复…")).toBeTruthy();
    expect(container.querySelector(".gist-divider, .msg-lookups")).toBeNull();
    expect(ordinary.includes("整理前面")).toBe(false);
    rerender(view({ ...conv.run, activity: "gist" }));
    expect(container.innerHTML === ordinary).toBe(true);
  });

  it("says what the Agent is doing in place of the usual words only when asked on its own bubble", () => {
    const { state, conv } = chat();
    const view = (activity) => (
      <StoreProvider initialState={state}>
        <ol><StreamBubble conv={conv} activity={activity} /></ol>
      </StoreProvider>
    );
    const { rerender } = render(view("gist"));
    expect(screen.getByText("正在整理前面的对话…")).toBeTruthy();
    expect(screen.queryByText("正在回复…")).toBeNull();
    expect(activityLine("gist")).toBeNull();
    rerender(view());
    expect(screen.getByText("正在回复…")).toBeTruthy();
    expect(screen.queryByText("正在整理前面的对话…")).toBeNull();
  });

  it("can say that the Agent thought back even when there was no lookup", () => {
    const { conv } = chat();
    const msg = { id: "m" };
    const { container, rerender } = render(<ReplyLookups conv={conv} msg={msg} />);
    expect(container.innerHTML).toBe("");
    rerender(<ReplyLookups conv={conv} msg={msg} remembered />);
    expect(screen.getByText("整理了前面的对话").tabIndex).toBe(-1);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("keeps the words outside the button even for a reply whose lookups open", () => {
    const { conv } = chat();
    const msg = { id: "m", lookups: { search: 1 } };
    const { rerender } = render(<ReplyLookups conv={conv} msg={msg} remembered />);
    expect(screen.getByText("查了 1 次聊天记录")).toBeTruthy();
    expect(screen.getByText("整理了前面的对话")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    rerender(<ReplyLookups conv={conv} msg={{ ...msg, found: [{ conversationId: "c", seq: 1 }] }} remembered />);
    expect(screen.getByRole("button").textContent).toBe("查了 1 次聊天记录");
    expect(screen.getByText("整理了前面的对话").closest("button, a, [role=button], [tabindex]")).toBeNull();
  });
});
