// An errand to a person (design 2026-12-04 Revision 2; task P6): X's opening in S, P's conversation with A's Agent X, drawn as a question
// card in the message column, as A's card is in A–X (design A: the head, the words at a message's size, a footer row). P reads the header
// 「{X} 替 {A} 来问 · {A} 看得到这里的对话」 (R2-10), the question whole as plain text, while it is open how long it can still be answered,
// 「回复这个问题」 (when the composer's chip is not on for it) and 不回答 (R2-9: seamless, 撤销 for a few seconds); a closed card says only
// that the question has ended; an opening that came before S's word on it says nothing yet. A, who watches S, reads 「{X} 替你问 {P}」 and
// nothing to press. Whether it is open is the one rule of state/questionOpen.js.
import React, { useEffect, useRef, useState } from "react";
import { useStore } from "../data/store.jsx";
import { socialErrorText } from "../data/errorTexts.js";
import { DECLINE, DECLINED_HERE, QUESTION_ENDED, REPLY_THIS, UNDO_DECLINE, answerWithin, questionHead, questionHeadOwner, questionLead, questionSees } from "../data/errandCopy.js";
import { serverNow } from "../api/serverClock.js";
import { isObserved, socialOn } from "../state/social.js";
import { personErrandOf, questionLeft, questionNames, questionStatusIn } from "../state/question.js";
import { Btn } from "../ui/primitives.jsx";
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
  const { state, actions } = useStore();
  const errand = personErrandOf(conv);
  useExpiryTick(errand?.id === msg.question ? errand.expiresAt : null, { everyMinute: true });
  const names = questionNames(state, conv, msg);
  const owner = isObserved(conv);
  const status = questionStatusIn(state, conv, msg.question);
  const open = status === "open";
  const left = open ? questionLeft(conv) : null;
  // P's alone (the person asked), never A's; no button whose route answers 404 while the Agent social switch is off.
  const mine = !owner && errand?.targetId === state.account?.id && socialOn(state);
  // (Task R1b: a settled card — `done`, still answerable — offers no 不回答: P has answered it already.)
  const declineOffered = open && mine && errand?.state !== "done";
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
  const foot = open ? (left !== null ? answerWithin(left) : "") : status === "declining" ? DECLINED_HERE : status === "pending" ? "" : QUESTION_ENDED;
  return (
    <li className="msg-memory errand-row" data-msg={msg.id}>
      <div className="errand-face errand-card errand-question" role="group" aria-label={head}>
        <ErrandHead agentId={msg.from} name={names.x} line1={lead} line2={sees} wrap hidden />
        <div className="errand-body">
          <p className="errand-opening">{msg.text}</p>
        </div>
        <div className="errand-foot">
          <span className={`errand-foot-state${open || status === "pending" ? "" : " errand-ending"}`} role={status === "declining" ? "status" : undefined}>
            {foot}
          </span>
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
        </div>
        {refusal && (
          <p className="field-msg" role="alert">
            {refusal}
          </p>
        )}
      </div>
    </li>
  );
}
