// Errands (托办), W3: what A's own conversation shows of an errand besides its cards — X's reports under the system's 转述 label, and the
// errand's lines (`errand_line`). System wording only (data/errandCopy.js); a report's text is X's, drawn inert (design §3.5: no link
// opens, no mention chip), so that nothing Y wrote can act or pass for X's own words. The activity line is AgentChatBits.jsx's `activityLine`.
import React from "react";
import { useStore } from "../data/store.jsx";
import { LINE_CODES, lineText, reportLabel } from "../data/errandCopy.js";
import { ThreadLink, cardNames, errandSourceOf } from "./ErrandCard.jsx";

/** The label's word alone, for a report whose errand's card is not held here (its names and S are not known). */
const REPORT_WORD = "转述";
/** A line that names nobody (its sentence needs no card). */
const NAMELESS = new Set(["done", "withdrawn", "ended_self", "ended_other", "expired"]);

/** The 转述 label of a report: a link to S with Y's name, from the errand's card held here (or what the report carries); else the word alone. */
function ReportLabel({ conv, errandId, source }) {
  const { state } = useStore();
  const card = errandSourceOf(conv, errandId, source);
  if (!card?.target) return <p className="errand-report-label">{REPORT_WORD}</p>;
  const text = reportLabel(cardNames(state, conv, card));
  const s = typeof card.conversationId === "string" ? card.conversationId : null;
  return <p className="errand-report-label">{s ? <ThreadLink conversationId={s}>{text}</ThreadLink> : text}</p>;
}

/** The body of a report (`msg.report`): the label, then X's text as plain text — its links, Markdown and @names stay text. */
export function ErrandReportBody({ msg, conv }) {
  return (
    <div className="bubble errand-report">
      <ReportLabel conv={conv} errandId={msg.errand} source={msg.errandSource} />
      <p className="errand-report-text">{msg.text}</p>
    </div>
  );
}

/** Whether an `errand_line` event is one this page draws: a known code, sent with its card (to the owner alone). */
export const drawnLine = (system) => Boolean(system?.card) && LINE_CODES.includes(system.card.code);

/**
 * An errand's line at `msg` in A's own conversation: its sentence with the names now, from the errand's card held here (the service's
 * own sentence, names of its moment, when the card is not held and the line names someone); 已办完 with 查看对话 to S.
 */
export function ErrandLine({ msg, conv }) {
  const { state } = useStore();
  const code = msg.system.card.code;
  const card = errandSourceOf(conv, msg.system.errandId, msg.system.card);
  const text = card?.target || NAMELESS.has(code) ? lineText(code, cardNames(state, conv, card)) : msg.text;
  const s = code === "done" && typeof card?.conversationId === "string" ? card.conversationId : null;
  return (
    <li className="msg-system errand-line" data-msg={msg.id}>
      <span>
        {text}
        {s && (
          <>
            {" · "}
            <ThreadLink conversationId={s} />
          </>
        )}
      </span>
    </li>
  );
}
