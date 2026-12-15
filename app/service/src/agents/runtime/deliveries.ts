import { GENERATE_IMAGE } from "../tools/image-words.ts";
import { SEND_FILE } from "../tools/send-file-words.ts";

/**
 * Only the two labels once put in the Agent's own voice by loadPage. The file number was optional and taking a
 * citation out can leave a space. The request in a drawing's label is one line and may itself contain a bracket.
 * Nothing about the language of a promise, the owner's request, an upload's name or the words around a label
 * decides whether a tool was needed. A product label is never part of the Agent's words, even beside a real card.
 */
const DRAWN = /\[图片(?:[ \t]*〔f\d+〕)?[ \t]*[：:](?:按主人的话「[^\r\n]*?」画的|你画的一张图)\]/;
const SENT = /\[你发的文件(?:[ \t]*〔f\d+〕)?[ \t]*[：:][^\r\n\]]+\]/;
const LABELS = new RegExp(`${DRAWN.source}|${SENT.source}`, "g");

/** A finished reply may have had nothing but this label. Its failure then belongs to the picture. */
export const hasPictureLabel = (text: string): boolean => DRAWN.test(text);

export function withoutDeliveryLabels(text: string): string {
  if (!DRAWN.test(text) && !SENT.test(text)) return text;
  return text.split(/\r?\n/).flatMap((line) => {
    const words = line.replace(LABELS, "");
    return words !== line && words.trim() === "" ? [] : [words];
  }).join("\n").trim();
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
