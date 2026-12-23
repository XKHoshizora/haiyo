/**
 * What the service itself puts beside somebody's words in a request: what the Agent has done since it last answered (activity.ts), how its
 * owner likes to be spoken to (prompt.ts `mannersNote`), that an earlier answer did not do what it said (deliveries.ts `afterClaim`). All of
 * them in ONE form, made here and nowhere else, which begins by saying whose words these are not and ends where they end: a model reads a
 * turn as one text, and answered a bare one as if the person had written it (seen on acceptance on 2026-12-23: a 「好」 after a report was
 * answered 「这条是系统附注……」).
 *
 * An Agent that copies a note into its answer does not post it (deliveries.ts, stream.ts). The guard knows a note by what this very
 * request held (`notesIn`), never by its form: the marks are anybody's to write, and to quote.
 */
export const NOTE = "【系统附注，不是任何人说的话】";
export const NOTE_END = "【附注完】";

const MARKS = new RegExp(`${NOTE}|${NOTE_END}`, "g");

/**
 * `text` as a note; "" with nothing to say. A mark within it (a room may be called anything) does not end it early: a space takes its
 * place, so that what stood around it does not make another.
 */
export const besideNote = (text: string): string => (text === "" ? "" : `${NOTE}\n${text.replace(MARKS, " ")}\n${NOTE_END}`);

/**
 * The notes of the message being answered, put into its `parts`. What came BEFORE the person wrote stands before their words, so that the
 * last thing read is what they said, which is what is to be answered. How they like to be spoken to stands after them, as near to the answer
 * as it can (measured there: `mannersNote`). `beforeLowered`: what stands before them where the request is sent without the earlier calls
 * (models/gateway.ts `whenLowered`), which then says nothing of what those had brought.
 */
export function putBeside(parts: Array<{ type: string }>, notes: { before?: string; beforeLowered?: string; after?: string }): void {
  const { before = "", beforeLowered = before } = notes;
  if (before || beforeLowered) parts.unshift({ ...notePart(before), ...(beforeLowered === before ? {} : { whenLowered: beforeLowered }) });
  if (notes.after) parts.push(notePart(notes.after));
}

/** A note as a part of a turn: it says that it is one, for `notesIn` alone (no protocol is sent that). */
export const notePart = (text: string): { type: "text"; text: string; note: true } => ({ type: "text", text, note: true });

/** The notes a request holds, in either form it may be sent in. */
export const notesIn = (messages: ReadonlyArray<{ parts: ReadonlyArray<{ type: string; text?: string; whenLowered?: string; note?: true }> }>): string[] =>
  messages.flatMap((m) => m.parts.flatMap((p) => (p.note ? [p.text, p.whenLowered].filter((text) => text !== undefined && text !== "") as string[] : [])));

const SPACE = /\s/;

/**
 * Where a copy of one of `notes` that begins at `at` in `text` ends, with the line it stood on; "open" when `text` ends before the copy
 * does; null when there is none. Compared by its words: a copy may break its lines differently.
 */
export function noteAt(text: string, at: number, notes: readonly string[]): number | "open" | null {
  let open = false;
  next: for (const note of notes) {
    let i = at;
    const past = (): void => { while (i < text.length && SPACE.test(text[i]!)) i++; };
    for (const c of note.replace(/\s+/g, "")) {
      past();
      if (i >= text.length) {
        open = true;
        continue next;
      }
      if (!text.startsWith(c, i)) continue next;
      i += c.length;
    }
    past();
    return i;
  }
  return open ? "open" : null;
}

/** `text`, an answer that is finished, without the copies in it of `notes`: also one its end cut off, past the mark. */
export function withoutNotes(text: string, notes: readonly string[]): string {
  let out = "";
  let from = 0;
  for (let at = text.indexOf(NOTE); at >= 0; at = text.indexOf(NOTE, Math.max(from, at + 1))) {
    const end = noteAt(text, at, notes);
    if (end === null || (end === "open" && text.slice(at).trimEnd() === NOTE)) continue;
    out += text.slice(from, at);
    from = end === "open" ? text.length : end;
  }
  return from === 0 ? text : (out + text.slice(from)).trim();
}
