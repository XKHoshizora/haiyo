// An errand to a person (design 2026-12-04 Revision 2; task P6): X's opening in S, P's conversation with A's Agent X, drawn as a question
// card in the message column, as A's card is in A–X (design A: the head, the words at a message's size, a footer row). P reads the header
// 「{X} 替 {A} 来问 · {A} 看得到这里的对话」 (R2-10), the question whole as plain text, while it is open how long it can still be answered,
// 「回复这个问题」 (when the composer's chip is not on for it) and 不回答 (R2-9: seamless, 撤销 for a few seconds); a closed card says only
// that the question has ended; an opening that came before S's word on it says nothing yet. A, who watches S, reads 「{X} 替你问 {P}」 and
// nothing to press. Whether it is open is the one rule of state/questionOpen.js.
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useStore } from "../data/store.jsx";
import { socialErrorText } from "../data/errorTexts.js";
import { DECLINE, DECLINED_HERE, QUESTION_ENDED, REPLY_THIS, UNDO_DECLINE, answerWithin, questionHead, questionHeadOwner, questionLead, questionSees } from "../data/errandCopy.js";
import { serverNow } from "../api/serverClock.js";
import { errandBanner, isObserved, socialOn } from "../state/social.js";
import { isQuestionCard, personErrandOf, questionLeft, questionNames, questionStatusIn } from "../state/question.js";
import { Btn } from "../ui/primitives.jsx";
import { useBubbleMenu } from "../ui/BubbleMenu.jsx";
import { messageActions } from "./messageActions.js";
import { ErrandHead } from "./ErrandCard.jsx";

/** The longest a timer may wait (setTimeout's limit). */
const MAX_WAIT = 2_147_483_647;

/** Drawn again when `expiresAt` (an ISO time) comes, by the service's clock — and, `everyMinute`, at each whole minute before it. */
export function useExpiryTick(expiresAt, { everyMinute = false } = {}) {
  const [, setTick] = useState(0);
  const at = typeof expiresAt === "string" ? Date.parse(expiresAt) : NaN;
  useEffect(() => {
    if (!Number.isFinite(at)) return undefined;
    const left = at - serverNow();
    if (left <= 0) return undefined;
    const timer = setTimeout(() => setTick((n) => n + 1), Math.min(left, everyMinute ? 60_000 : MAX_WAIT));
    return () => clearTimeout(timer);
  });
}

/** The question card at `msg` (X's opening, `msg.question` its errand) in S `conv`. */
export function ErrandQuestion({ msg, conv }) {
  const { state, dispatch, actions } = useStore();
  // Its menu, as a message's (long-press, right-click): 复制 its words and 选择文字, under its time in full (回复 is the card's own button).
  const menu = useBubbleMenu(
    (link, touch) => messageActions({ state, dispatch, actions, msg, conv, onReply: null, link, touch }),
    () => msg.atTitle || null,
  );
  const errand = personErrandOf(conv);
  useExpiryTick(errand?.id === msg.question ? errand.expiresAt : null, { everyMinute: true });
  const names = questionNames(state, conv, msg);
  const owner = isObserved(conv);
  const status = questionStatusIn(state, conv, msg.question);
  const open = status === "open";
  const left = open ? questionLeft(conv) : null;
  // P's alone (the person asked), never A's; no button whose route answers 404 while the Agent social switch is off.
  const mine = !owner && errand?.targetId === state.account?.id && socialOn(state);
  // (One life §6: 不回答 is offered whenever the card is open — after P replied too; the service closes it `ended_other` then.)
  const declineOffered = open && mine;
  // 「回复这个问题」: whenever the composer's chip is not on for this open card.
  const replyOffered = open && mine && state.replyTo?.[conv.id] !== msg.question;
  const undoOffered = status === "declining" && mine;
  const failed = state.questions?.[conv.id]?.declineError;
  const refusal = open && failed?.errandId === msg.question ? socialErrorText(failed.error) : null;
  // After 不回答 the focus goes to 撤销, after 撤销 back to 不回答 (the button pressed is gone).
  const undoRef = useRef(null);
  const declineRef = useRef(null);
  const moved = useRef(null);
  useEffect(() => {
    const to = moved.current;
    moved.current = null;
    if (to === "undo") undoRef.current?.focus();
    if (to === "decline") declineRef.current?.focus();
  }, [status]);
  // (13, etp-P6 review) When the button that had the focus goes with nothing in its place (the window over, the card ended), the card
  // itself takes it — never the page; and what P's question came to is said in a live region that is there from the start (one made with
  // its words is not read). A card that ends while the focus is elsewhere takes nothing.
  const cardRef = useRef(null);
  const focusInside = useRef(false);
  const [said, setSaid] = useState("");
  const was = useRef(status);
  useLayoutEffect(() => {
    const before = was.current;
    was.current = status;
    if (before === status || !mine) return;
    if (status === "declining") setSaid(DECLINED_HERE);
    else if (status === "open") setSaid("");
    else if (before === "open" || before === "declining") setSaid(QUESTION_ENDED);
    const card = cardRef.current;
    if (status !== "open" && status !== "declining" && focusInside.current && card && !card.contains(document.activeElement)) card.focus();
  }, [status, mine]);
  const decline = () => {
    moved.current = "undo";
    actions.declineErrand(msg.question, conv.id);
  };
  const undo = () => {
    moved.current = "decline";
    actions.undoDecline(msg.question);
  };
  const head = owner ? questionHeadOwner(names) : questionHead(names);
  const [lead, sees] = owner ? [head, null] : [questionLead(names), questionSees(names)];
  // (Where I watch, the banner under the chat says how S's question ended: the only card here does not say it a second time. Among several each
  // says that it is over, the last as the ones before it.)
  const alone = () => (conv.window?.messages ?? conv.messages).filter((m) => isQuestionCard(conv, m)).length === 1;
  const bannerSays = owner && !open && errand?.id === msg.question && errandBanner(state, conv) !== null && alone();
  const foot = open ? (left !== null ? answerWithin(left) : "") : status === "declining" ? DECLINED_HERE : status === "pending" ? "" : QUESTION_ENDED;
  return (
    <li className="msg-memory errand-row" data-msg={msg.id} {...menu.bind}>
      {/* (Who asked and when, for a screen reader, as on every message: the time over it is a line the reader does not hear.) */}
      <span className="sr-only">{msg.atTitle ? `${names.x}，${msg.atTitle}` : names.x}</span>
      <div
        ref={cardRef}
        title={msg.atTitle || undefined}
        className="errand-face errand-card errand-question"
        role="group"
        aria-label={head}
        tabIndex={-1}
        onFocus={() => {
          focusInside.current = true;
        }}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) focusInside.current = false;
        }}
      >
        <ErrandHead agentId={msg.from} name={names.x} line1={lead} line2={sees} wrap hidden />
        <div className="errand-body">
          <p className="errand-opening">{msg.text}</p>
        </div>
        {!bannerSays && <div className="errand-foot">
          <span className={`errand-foot-state${open || status === "pending" ? "" : " errand-ending"}`}>{foot}</span>
          {(replyOffered || declineOffered || undoOffered) && (
            <div className="errand-foot-actions">
              {replyOffered && <Btn onClick={() => actions.setReplyTo(conv.id, msg.question, { pressed: true })}>{REPLY_THIS}</Btn>}
              {declineOffered && (
                <Btn ref={declineRef} onClick={decline}>
                  {DECLINE}
                </Btn>
              )}
              {undoOffered && (
                <Btn ref={undoRef} onClick={undo}>
                  {UNDO_DECLINE}
                </Btn>
              )}
            </div>
          )}
        </div>}
        {mine && (
          <span className="sr-only" aria-live="polite">
            {said}
          </span>
        )}
        {refusal && (
          <p className="field-msg" role="alert">
            {refusal}
          </p>
        )}
      </div>
      {menu.element}
    </li>
  );
}
