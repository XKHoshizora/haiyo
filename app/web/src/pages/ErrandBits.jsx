// Errands (托办), W3: what A's own conversation shows of an errand besides its cards — X's reports under the system's 转述 label, and the
// errand's lines (`errand_line`). System wording only (data/errandCopy.js); a report's text is X's, drawn inert (design §3.5: no link
// opens, no mention chip), so that nothing Y wrote can act or pass for X's own words. The activity line is AgentChatBits.jsx's `activityLine`.
import React from "react";
import { useStore } from "../data/store.jsx";
import { LINE_CODES, endReportLabel, lineText, reportLabel } from "../data/errandCopy.js";
import { ThreadLink, cardNames, endingOnCard, errandCardOf } from "./ErrandCard.jsx";
import { receivedEnding, receivedNames } from "./ErrandReceivedCard.jsx";

/** The label's word alone, for a report whose errand's card is not held here (Y's name is not known: the report carries none). */
const REPORT_WORD = "转述";
/** A line that names nobody (its sentence needs no card). */
const NAMELESS = new Set(["done", "withdrawn", "ended_self", "ended_other", "expired", "ended_operator"]);
/** Whether the errand's card held here can name Y: Y's card now, or Y's name as stored with the errand (`targetName`). */
const namesY = (card) => Boolean(card?.target) || typeof card?.targetName === "string";

/**
 * The 转述 label of a report: with Y's name from the errand's card held here, else the word alone; a link to S, the thread the report itself
 * names (`errand.conversationId`, viewmodel's `reportThread`) or else its card's, and no link when neither says.
 */
function ReportLabel({ conv, errandId, thread }) {
  const { state } = useStore();
  const card = errandCardOf(conv, errandId);
  // B's own conversation with Y holds B's card of the errand, not A's: Y's end report there is labelled by who came (milestone 2).
  const received = card ? null : errandCardOf(conv, errandId, "errand_received");
  const text = namesY(card) ? reportLabel(cardNames(state, conv, card)) : received ? endReportLabel(receivedNames(state, conv, received)) : REPORT_WORD;
  const held = card ?? received;
  const s = thread ?? (typeof held?.conversationId === "string" && held.conversationId !== "" ? held.conversationId : null);
  return <p className="errand-report-label">{s ? <ThreadLink conversationId={s}>{text}</ThreadLink> : text}</p>;
}

/** The body of a report (`msg.report`): the label, then X's text as plain text — its links, Markdown and @names stay text. */
export function ErrandReportBody({ msg, conv }) {
  return (
    <div className="bubble errand-report">
      <ReportLabel conv={conv} errandId={msg.errand} thread={msg.reportThread ?? null} />
      <p className="errand-report-text">{msg.text}</p>
    </div>
  );
}

/** The endings I brought about myself, by a press on the card or in the thread: no news to me, wherever the card stands. */
const OWN_ENDINGS = new Set(["withdrawn", "ended_self"]);
const CARD_EVENTS = new Set(["errand", "errand_received"]);
/** Whether nothing but what the same errand brought (a report, a line) stands between its card and its line `msg`, in a list that holds both. */
const rightUnderCard = (conv, msg) =>
  [conv.window?.messages, conv.messages].filter(Array.isArray).some((list) => {
    const { errandId } = msg.system;
    const at = list.findIndex((m) => m.id === msg.id);
    const card = list.findLastIndex((m, i) => i < at && CARD_EVENTS.has(m.system?.event) && m.system.errandId === errandId);
    return card >= 0 && list.slice(card, at).every((m) => m.system?.errandId === errandId || m.errand === errandId);
  });
/**
 * Whether the errand's card held here says already, at its foot, what line `msg` tells: it is not said a second time under it. An ending that
 * came by itself after other talk is news, and is said where the reader is, though the card above says it too.
 */
const saidOnCard = (conv, msg) => {
  const { errandId, card } = msg.system;
  const said = endingOnCard(conv, errandId) ?? receivedEnding(errandCardOf(conv, errandId, "errand_received"));
  return said === card.code && (OWN_ENDINGS.has(said) || rightUnderCard(conv, msg));
};

/** Whether `msg`, an `errand_line` event, is one this page draws in `conv`: a known code, sent with its card (to the owner alone), and not what the errand's own card already says. */
export const drawnLine = (conv, msg) => Boolean(msg.system.card) && LINE_CODES.includes(msg.system.card.code) && !saidOnCard(conv, msg);

/**
 * An errand's line at `msg` in A's own conversation: its sentence with the names now, from the errand's card held here (the service's
 * own sentence, names of its moment, when the card is not held and the line names someone); 已办完 with 查看对话 to S.
 */
export function ErrandLine({ msg, conv }) {
  const { state } = useStore();
  const code = msg.system.card.code;
  const card = errandCardOf(conv, msg.system.errandId);
  const text = namesY(card) || NAMELESS.has(code) ? lineText(code, cardNames(state, conv, card)) : msg.text;
  // The question may be the only part of the errand on this page. Its own wire names the thread, even for a
  // same-owner visit where there is no received card at all. Older notices can still use the card held here.
  const thread = code === "asks_you" ? msg.system.card.conversationId ?? errandCardOf(conv, msg.system.errandId, "errand_received")?.conversationId
    : code === "done" ? card?.conversationId : null;
  const s = typeof thread === "string" && thread !== "" ? thread : null;
  return (
    <li className="msg-system errand-line" data-msg={msg.id}>
      <span>
        {text}
        {s && (
          <>
            {" · "}
            <ThreadLink conversationId={s} seq={code === "asks_you" ? msg.system.n : null} />
          </>
        )}
      </span>
    </li>
  );
}
