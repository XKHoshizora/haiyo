// What a new account meets where a list is still empty (the owner's ruling, 2026-12-16): one short line and two real next steps, 创建我的第一个
// Agent and 找朋友 — not a sentence pointing at a "+" in a corner. In a list (`inList`) on a screen of one column; in the main pane where two
// show (the list then keeps only its line: the buttons are said once).
import React, { useRef, useState } from "react";
import { useStore } from "../data/store.jsx";
import { Btn } from "../ui/primitives.jsx";
import { AddFriendModal } from "./AddFriendModal.jsx";

export function StartHere({ line, inList = false }) {
  const { dispatch } = useStore();
  const [finding, setFinding] = useState(false);
  const find = useRef(null);
  const body = (
    <>
      <p className="start-line">{line}</p>
      <div className="start-actions">
        <Btn variant="primary" onClick={() => dispatch({ type: "nav", patch: { section: "agents", pane: "main", agentView: "create", agentId: null } })}>
          创建我的第一个 Agent
        </Btn>
        <Btn ref={find} onClick={() => setFinding(true)}>找朋友</Btn>
      </div>
      {finding && <AddFriendModal returnTo={() => find.current} onClose={() => setFinding(false)} />}
    </>
  );
  return inList ? <li className="start-here in-list">{body}</li> : <div className="start-here">{body}</div>;
}
