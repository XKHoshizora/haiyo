import { GENERATE_IMAGE } from "../tools/image-words.ts";
import { SEND_FILE } from "../tools/send-file-words.ts";
import { besideNote, noteStart, withoutNotes } from "./beside.ts";

/**
 * Only the two labels once put in the Agent's own voice by loadPage. The file number was optional and taking a
 * citation out can leave a space. The request in a drawing's label is one line and may itself contain a bracket.
 * Nothing about the language of a promise, the owner's request, an upload's name or the words around a label
 * decides whether a tool was needed. A product label is never part of the Agent's words, even beside a real card.
 */
const DRAWN = /\[图片(?:[ \t]*〔f\d+〕)?[ \t]*[：:](?:按主人的话「[^\r\n]*?」画的|你画的一张图)\]/;
const SENT = /\[你发的文件(?:[ \t]*〔f\d+〕)?[ \t]*[：:][^\r\n\]]+\]/;
const LABELS = new RegExp(`${DRAWN.source}|${SENT.source}`, "g");
const AT_START = new RegExp(`^(?:${LABELS.source})`);

/**
 * The stream has seen the opening words of a possible label. A complete one belongs to the post; until
 * then keep only a prefix the next piece could still finish. In particular the colon does not decide it:
 * an upload has the same beginning as a drawing. The optional file number may arrive one digit at a
 * time, and even a closing bracket in a quoted drawing request need not be the end of the label. A mark
 * of the service's own notes (beside.ts) is held in the same way.
 */
export function deliveryStart(tail: string): "label" | "pending" | "ordinary" {
  const note = noteStart(tail);
  if (note !== "ordinary") return note;
  if (AT_START.test(tail)) return "label";
  const head = /^\[(图片|你发的文件)(?:[ \t]*〔f\d+〕)?[ \t]*[：:]/.exec(tail);
  if (!head) return /^\[(?:图片|你发的文件)[ \t]*(?:〔|〔f\d*|〔f\d+〕[ \t]*)?$/.test(tail) ? "pending" : "ordinary";
  const rest = tail.slice(head[0].length);
  if (/[\r\n]/.test(rest)) return "ordinary";
  if (head[1] === "你发的文件") return rest.includes("]") ? "ordinary" : "pending";
  const quoted = "按主人的话「";
  return "你画的一张图]".startsWith(rest) || quoted.startsWith(rest) || rest.startsWith(quoted) ? "pending" : "ordinary";
}

/** A finished reply may have had nothing but this label. Its failure then belongs to the picture. */
export const hasPictureLabel = (text: string): boolean => DRAWN.test(text);

/** What an Agent wrote, without what is never its own words: the labels of a delivery, and a note of the service's that it copied. */
export function withoutDeliveryLabels(written: string): string {
  const text = withoutNotes(written);
  if (!DRAWN.test(text) && !SENT.test(text)) return text;
  return text.split(/\r?\n/).flatMap((line) => {
    const words = line.replace(LABELS, "");
    return words !== line && words.trim() === "" ? [] : [words];
  }).join("\n").trim();
}

/** A label that survived into the answer is evidence of a claim, even when the label itself
 * is taken out. Only the transaction that claims the attachments knows which claims are true. */
export function deliveryClaims(text: string): { claimed?: { picture: boolean; file: boolean } } {
  const picture = DRAWN.test(text);
  const file = SENT.test(text);
  return picture || file ? { claimed: { picture, file } } : {};
}

/** The words in the record are the speaker's. These are ours, on the input side, in the form
 * every note of ours has (beside.ts), and only beside that speaker's own turn. Never turn an
 * arbitrary value from a body into a prompt. */
export function afterClaim(unkept: unknown): { after?: string } {
  switch (unkept) {
    case "action": return { after: besideNote("这条回复说要做的事没有执行。") };
    case "picture": return { after: besideNote("这条回复没有发出图片。") };
    case "file": return { after: besideNote("这条回复没有发出文件。") };
    case "both": return { after: besideNote("这条回复没有发出图片，也没有发出文件。") };
    default: return {};
  }
}

/** Only the fact about the discarded draft goes back. Never repeat the draft, or ask for a particular answer. */
export function missingDelivery(text: string, canCall: (name: string) => boolean): string | null {
  const draw = DRAWN.test(text) && canCall(GENERATE_IMAGE);
  const send = SENT.test(text) && canCall(SEND_FILE);
  if (!draw && !send) return null;
  return [
    ...(draw ? ["刚才的草稿没有生成图片。要画图，请调用 generate_image。"] : []),
    ...(send ? ["刚才的草稿没有附上文件。要发文件，请调用 send_file。"] : []),
  ].join("\n");
}
