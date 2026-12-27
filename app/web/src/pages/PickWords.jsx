// 选择文字 (a message's menu): the words of one message, to select a part of them. A finger's long press on a bubble is the app's own menu, so
// a bubble on a touch screen takes no selection; here a long press is the phone's, with its handles and its own 拷贝. They are drawn as
// the bubble draws them (the same Markdown and mentions), but no link, mention or citation in them opens: a press on words only ever selects. What
// the message's cards say (a file's name, a proposal, a poll, a timer) stands with them as plain lines, in the order the message is read.
import React, { useEffect, useRef } from "react";
import { useStore } from "../data/store.jsx";
import { messageGone } from "../state/selectors.js";
import { AgentText } from "../ui/AgentText.jsx";
import { CitesContext, PLAIN_LINKS } from "../ui/cites.jsx";
import { TextWithDiagrams } from "../ui/DiagramBlock.jsx";
import { MarkdownView } from "../ui/markdownView.jsx";
import { PlainWords } from "../ui/MentionText.jsx";
import { Btn, Modal } from "../ui/primitives.jsx";
import { copyAction } from "./messageActions.js";

/** `words`: `{copied, drawn, above, below}` (messageActions.js `wordActions`): the message's words, between what its cards say over and under them. */
function PickWords({ words: { copied, drawn, above = [], below = [] }, onClose }) {
  const { dispatch } = useStore();
  const box = useRef(null);
  const all = [...above, copied, ...below].filter(Boolean).join("\n");
  const cards = above.length + below.length > 0;
  let own = copied;
  if (drawn?.by === "agent") {
    own = (
      // (A view of its own: the chat's list, under this, would never call this text near.)
      <MarkdownView listRef={box}>
        <CitesContext.Provider value={PLAIN_LINKS}>
          <AgentText text={drawn.text} mentions={drawn.mentions} />
        </CitesContext.Provider>
      </MarkdownView>
    );
  } else if (drawn) own = <TextWithDiagrams text={drawn.text} mentions={drawn.mentions} />;
  return (
    <Modal title="选择文字" wide onClose={onClose} footer={<Btn onClick={copyAction(dispatch, all).run}>复制全部</Btn>}>
      <div className="pick-words" ref={box}>
        <PlainWords.Provider value={true}>
          {above.length > 0 && <div>{above.join("\n")}</div>}
          {cards && copied ? <div>{own}</div> : own}
          {below.length > 0 && <div>{below.join("\n")}</div>}
        </PlainWords.Provider>
      </div>
    </Modal>
  );
}

/**
 * The words the store holds open (`words/open`), over whatever page is shown: a list read again under it changes nothing in it. It closes when
 * its message is taken back or removed, as a file or a picture opened from one does.
 */
export function PickWordsHost() {
  const { state, dispatch } = useStore();
  const words = state.pickedWords;
  const gone = words !== null && messageGone(state, words.conversationId, words.seq);
  const close = () => dispatch({ type: "words/close" });
  useEffect(() => {
    if (gone) close();
  }, [gone]);
  return words && !gone ? <PickWords words={words} onClose={close} /> : null;
}
