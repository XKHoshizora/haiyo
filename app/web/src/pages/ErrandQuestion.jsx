// An errand to a person (design 2026-12-04 Revision 2; task P6): X's opening in S, P's conversation with A's Agent X, drawn as a question
// card in the message column, as A's card is in A–X (design A: the head, the words at a message's size, a footer row). P reads the header
// 「{X} 替 {A} 来问 · {A} 看得到这里的对话」 (R2-10), the question whole as plain text, while it is open how long it can still be answered and
// 不回答 (R2-9); a closed card says only that the question has ended. A, who watches S, reads 「{X} 替你问 {P}」 and nothing to press.
import React, { useEffect, useState } from "react";
import { useStore } from "../data/store.jsx";
import { socialErrorText } from "../data/errorTexts.js";
import { DECLINE, QUESTION_ENDED, answerWithin, questionHead, questionHeadOwner, questionLead, questionSees } from "../data/errandCopy.js";
import { serverNow } from "../api/serverClock.js";
import { isObserved, socialOn } from "../state/social.js";
import { personErrandOf, questionLeft, questionNames, questionOpen } from "../state/question.js";
import { Btn } from "../ui/primitives.jsx";
import { ErrandHead } from "./ErrandCard.jsx";
import { useDecision } from "./AgentChatBits.jsx";

/** Drawn again when the open question's lifetime runs out (and at each whole minute before, so its words follow), never before it opens. */
function useLifetimeTick(expiresAt) {
  const [, setTick] = useState(0);
  const at = typeof expiresAt === "string" ? Date.parse(expiresAt) : NaN;
  useEffect(() => {
    if (!Number.isFinite(at)) return undefined;
    const left = at - serverNow();
    if (left <= 0) return undefined;
    const timer = setTimeout(() => setTick((n) => n + 1), Math.min(left, 60_000));
    return () => clearTimeout(timer);
  });
}

/** The question card at `msg` (X's opening, `msg.question` its errand) in S `conv`. */
export function ErrandQuestion({ msg, conv }) {
  const { state, actions } = useStore();
  const { busy, refusal, decide } = useDecision();
  const errand = personErrandOf(conv);
  useLifetimeTick(errand?.id === msg.question ? errand.expiresAt : null);
  const names = questionNames(state, conv, msg);
  const owner = isObserved(conv);
  const open = questionOpen(conv, msg.question);
  const left = open ? questionLeft(conv) : null;
  // 不回答: P's alone (the person asked), while the card is open; no button whose route answers 404 while the Agent social switch is off.
  const declineOffered = open && !owner && errand?.targetId === state.account?.id && socialOn(state);
  const decline = () =>
    decide(
      "decline",
      actions.declineErrand(msg.question, conv.id).then(
        () => ({ ok: true }),
        (err) => ({ ok: false, text: socialErrorText(err) }),
      ),
    );
  const head = owner ? questionHeadOwner(names) : questionHead(names);
  const [lead, sees] = owner ? [head, null] : [questionLead(names), questionSees(names)];
  return (
    <li className="msg-memory errand-row" data-msg={msg.id}>
      <div className="errand-face errand-card errand-question" role="group" aria-label={head}>
        <ErrandHead agentId={msg.from} name={names.x} line1={lead} line2={sees} wrap hidden />
        <div className="errand-body">
          <p className="errand-opening">{msg.text}</p>
        </div>
        <div className="errand-foot">
          <span className={`errand-foot-state${open ? "" : " errand-ending"}`}>{open ? (left !== null ? answerWithin(left) : "") : QUESTION_ENDED}</span>
          {declineOffered && (
            <div className="errand-foot-actions">
              <Btn disabled={busy !== null} aria-busy={busy === "decline" ? "true" : undefined} onClick={decline}>
                {busy === "decline" ? "处理中…" : DECLINE}
              </Btn>
            </div>
          )}
        </div>
        {refusal && declineOffered && (
          <p className="field-msg" role="alert">
            {refusal}
          </p>
        )}
      </div>
    </li>
  );
}
