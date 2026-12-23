/**
 * What the service itself puts beside somebody's words in a request: what the Agent has done since it last answered (activity.ts), how its
 * owner likes to be spoken to (prompt.ts `mannersNote`), that an earlier answer did not do what it said (deliveries.ts `afterClaim`). All of
 * them in ONE form, made here and nowhere else, which begins by saying whose words these are not and ends where they end: a model reads a
 * turn as one text, and answered a bare one as if the person had written it (seen on acceptance on 2026-12-23: a 「好」 after a report was
 * answered 「这条是系统附注……」).
 *
 * The form is also what the guard on an answer looks for (deliveries.ts, stream.ts): an Agent that copies a note does not post it.
 */
export const NOTE = "【系统附注，不是任何人说的话】";
export const NOTE_END = "【附注完】";

const MARKS = new RegExp(`${NOTE}|${NOTE_END}`, "g");
const WHOLE = new RegExp(`${NOTE}[\\s\\S]*?${NOTE_END}`, "g");

/**
 * `text` as a note; "" with nothing to say. A mark within it (a room may be called anything) does not end it early: a space takes its
 * place, so that what stood around it does not make another.
 */
export const besideNote = (text: string): string => (text === "" ? "" : `${NOTE}\n${text.replace(MARKS, " ")}\n${NOTE_END}`);

/**
 * The notes of the message being answered, put into its `parts`. What came BEFORE the person wrote stands before their words, so that the
 * last thing read is what they said, which is what is to be answered. How they like to be spoken to stands after them, as near to the answer
 * as it can (measured there: `mannersNote`).
 */
export function putBeside(parts: Array<{ type: string }>, notes: { before?: string; after?: string }): void {
  const part = (text: string) => ({ type: "text", text });
  if (notes.before) parts.unshift(part(notes.before));
  if (notes.after) parts.push(part(notes.after));
}

/** `text` without any note it copied, nor a mark of one left alone. */
export const withoutNotes = (text: string): string =>
  text.includes(NOTE) || text.includes(NOTE_END) ? text.replace(WHOLE, "").replace(MARKS, "").trim() : text;

/** Where every mark begins, for a stream that has to wait before it can tell. */
export const NOTE_STARTS = [NOTE.slice(0, 5), NOTE_END.slice(0, 4)] as const;

/** Whether `tail` begins with a mark, may still become one, or is ordinary text. */
export function noteStart(tail: string): "label" | "pending" | "ordinary" {
  const marks = [NOTE, NOTE_END];
  return marks.some((m) => tail.startsWith(m)) ? "label" : marks.some((m) => m.startsWith(tail)) ? "pending" : "ordinary";
}
