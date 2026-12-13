// A list on its own, with the same scroller and the actual three places that say what the Agent is doing. Blank
// strokes stand in for the messages. Nothing here reads a conversation, asks for an avatar or starts a connection.
import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { StoreProvider, emptyState } from "../src/data/store.jsx";
import { StreamBubble } from "../src/pages/AgentChatBits.jsx";
import { GistDivider, useGistFold } from "../src/pages/GistDivider.jsx";
import { ReplyLookups } from "../src/pages/ReplyLookups.jsx";
import { Avatar, Tag } from "../src/ui/primitives.jsx";
import { applyTheme } from "../src/ui/theme.js";
import "../src/styles.css";

const state = emptyState({ id: "me", name: "我", avatar: "" });
state.siteModels = [];
state.providers = {};
state.agents.a = { id: "a", name: "A", avatar: "", mine: true, reasoning: "none", model: null };
const conv = { id: "c", type: "agent", agentId: "a", run: { id: "r", status: "running" } };
const reply = { id: "m", lookups: { search: 1 } };

function Row({ index, children }) {
  const mine = index % 2 === 0;
  return (
    <li className={mine ? "msg mine" : "msg theirs"} data-msg={index}>
      <Avatar id={mine ? "me" : "a"} size={40} />
      <div className="msg-main">
        {!mine && <div className="msg-meta"><strong>A</strong><Tag>Agent</Tag></div>}
        <div className="bubble" style={{ width: 142 + (index * 47) % 136 }}>
          {[100, 64].slice(0, mine ? 1 : 2).map((width) => (
            <span key={width} style={{ display: "block", height: 8, width: `${width}%`, margin: "8px 0", background: "currentColor", opacity: .24, borderRadius: 4 }} />
          ))}
        </div>
        {children}
        <div className="msg-foot" />
      </div>
    </li>
  );
}

function Story() {
  const [phase, setPhase] = useState(null);
  const [list, setList] = useState(null);
  const [divider, setDivider] = useState(null);
  useGistFold(list, divider, phase);
  useEffect(() => {
    const key = (event) => {
      if (event.key === "w") setPhase("working");
      if (event.key === "d") setPhase("done");
      if (event.key === "Escape") setPhase(null);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  return (
    <div className="app">
      <main className="chat" style={{ maxWidth: 900, margin: "0 auto" }}>
        <ol className="messages" ref={setList}>
          {Array.from({ length: 10 }, (_, i) => <Row key={i} index={i + 1} />)}
          {phase && <GistDivider ref={setDivider} state={phase} agentName={state.agents.a.name} />}
          <Row index={11} />
          <Row index={12} />
          {phase === "done" ? (
            <Row index={13}><ReplyLookups msg={reply} conv={conv} remembered /></Row>
          ) : (
            <StreamBubble conv={conv} activity={phase === "working" ? "gist" : null} />
          )}
        </ol>
      </main>
    </div>
  );
}

const theme = new URLSearchParams(location.search).get("theme") === "dark" ? "dark" : "light";
applyTheme(document, theme, theme);
createRoot(document.getElementById("root")).render(<StoreProvider initialState={state}><Story /></StoreProvider>);
