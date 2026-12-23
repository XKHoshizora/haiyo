// What a new account meets where a list is still empty (the owner's ruling, 2026-12-16): one short line and two real next steps, 创建我的第一个
// Agent and 找朋友 — not a sentence pointing at a "+" in a corner. In a list (`inList`) on a screen of one column; in the main pane where two
// show (the list then keeps only its line: the buttons are said once). On 我的 Agent the first step alone (`friends={false}`).
import React from "react";
import { useStore } from "../data/store.jsx";
import { myAgents } from "../state/selectors.js";
import { Btn } from "../ui/primitives.jsx";

export function StartHere({ line, inList = false, friends = true }) {
  const { state, dispatch } = useStore();
  // (Somebody whose earlier Agents are all deleted is not making a first one.)
  const first = myAgents(state).length === 0;
  const body = (
    <>
      <p className="start-line">{line}</p>
      <div className="start-actions">
        <Btn variant="primary" onClick={() => dispatch({ type: "nav", patch: { section: "agents", pane: "main", agentView: "create", agentId: null } })}>
          {first ? "创建我的第一个 Agent" : "创建 Agent"}
        </Btn>
        {/* (The dialog is the shell's (`nav.addFriend`, AppShell's AddFriendHost; 通讯录's own list in its section), never this block's: a
            request or a conversation that arrives meanwhile takes this block away, and would close the dialog with it.) */}
        {friends && <Btn onClick={() => dispatch({ type: "nav", patch: { addFriend: true } })}>找朋友</Btn>}
      </div>
    </>
  );
  return inList ? <li className="start-here in-list">{body}</li> : <div className="start-here">{body}</div>;
}
