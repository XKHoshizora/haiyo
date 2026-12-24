// 「你被移出了「周末爬山小队」」 over the chat list, one line for each group somebody took me out of (`state.takenOut`: the sync says it, so it is
// there after a week away too), until I say 知道了. It says that it happened, not who did it.
import React from "react";
import { useStore } from "../data/store.jsx";
import { Btn } from "../ui/primitives.jsx";
import { refusalText, settled, useAction } from "./useAction.js";

function Line({ group }) {
  const { actions } = useStore();
  const { busy, run } = useAction();
  return (
    <li className="rows-note taken-out">
      <span role="status">{group.title ? `你被移出了「${group.title}」` : "你被移出了一个群聊"}</span>
      <Btn small variant="text" disabled={busy !== null} onClick={() => run("seen", () => settled(actions.seenTakenOut(group.conversationId)), refusalText)}>
        知道了
      </Btn>
    </li>
  );
}

export function TakenOutLines() {
  const { state } = useStore();
  return (state.takenOut ?? []).map((group) => <Line key={group.conversationId} group={group} />);
}
