/**
 * A DESK TURN ON THE WIRE (docs/design/2026-12-12-dsh-native-session.md, third review ruling 1): the fields one
 * `POST /api/connector/chat/turn` carries, how big its body is, and how a turn too big for one request is cut into continuations. Pure —
 * the main thread cuts (it keeps the waiting list), the worker signs and checks; both measure the body here, the same way.
 *
 * A turn is one request whenever it fits the route's 256 KB (the site splits a long text into messages itself, inside one transaction).
 * Only a larger one continues: `more` 0, 1, 2 …, each request whole and in order — `said` first (it starts in part 0), then `answer`,
 * each cut only between code points. The cut depends on nothing but the turn and its binding, so a turn sent again after a restart is
 * cut exactly as before: the site's receipt for each continuation then gives the same answer.
 */

/** The most one request's body may be: the route takes 256 KB; counted as 256 000 bytes, under any reading of that. */
export const TURN_BODY_MAX = 256_000;

/** A finished desk turn: whose, under which binding it was made, which turn, when it ended, what was said and answered. */
export interface WireTurn {
  requestId?: string;
  end?: "completed" | "stopped" | "failed";
  agentId: string;
  connectionId: string;
  generation: number;
  /** `<session id>/<turn id>`: the site's identity of the turn (with the continuation number). */
  turn: string;
  endedAt: string;
  said: string;
  answer: string | null;
}

/** One request's share of a turn. */
export interface TurnPart {
  last?: boolean;
  more: number;
  said: string;
  answer: string | null;
}

/**
 * The operation's fields, in the order they are signed (after the connection, its generation and the signature's time — `signedBody`).
 * The turn's own time is `endedAt`: the payload's `at` is the signature's, which the site checks is fresh, and a turn may wait for days.
 */
export const turnFields = (t: Pick<WireTurn, "agentId" | "turn" | "endedAt" | "requestId" | "end">, p: TurnPart) => ({
  agentId: t.agentId,
  turn: t.turn,
  more: p.more,
  endedAt: t.endedAt,
  said: p.said,
  answer: p.answer,
  ...(t.requestId ? { requestId: t.requestId, end: t.end, last: p.last ?? false } : {}),
});

/** A signature's time as `toISOString` writes every time of these years: 24 characters. */
const AT = new Date(0).toISOString();
/** An Ed25519 signature in base64: 88 characters, none of which JSON escapes. */
const SIG = "A".repeat(88);

/** The bytes of the request body `signedBody` makes for these fields under this binding (its JSON in UTF-8, the payload escaped twice). */
export function turnBodyBytes(connectionId: string, generation: number, fields: ReturnType<typeof turnFields>): number {
  const payload = JSON.stringify({ connectionId, generation, at: AT, ...fields });
  return Buffer.byteLength(JSON.stringify({ payload, sig: SIG }), "utf8");
}

/**
 * Whether `s` has anything the site would show: a character that is not white space, a control, a default-ignorable one, the Braille
 * blank or half a character (the site's `hasVisibleText` after `stripUnsafeText`). The site refuses a request with nothing visible in it.
 */
export const visible = (s: string | null): boolean => s !== null && /[^\s\p{Cc}\p{Default_Ignorable_Code_Point}\u{2800}\p{Cs}]/u.test(s);

/** What one code point adds to the body: JSON escapes each character on its own, so the body is the fixed part plus these. */
function bytesOf(cp: string): number {
  if (cp.length === 1) {
    const c = cp.charCodeAt(0);
    if (c >= 0x20 && c < 0x7f && c !== 0x22 && c !== 0x5c) return 1;
  }
  return Buffer.byteLength(JSON.stringify(JSON.stringify(cp).slice(1, -1)).slice(1, -1), "utf8");
}

/**
 * The requests a turn takes, in order: one when it fits; else continuations, each body at most `max` bytes, `said` from part 0 on, then
 * `answer`, never cut inside a code point. A part that carries no answer text says `answer: null` (nothing of the Agent's in it). Every
 * part is sent with its own number — one of white space alone too (the site keeps it: it is part of the text); only a FIRST part must show
 * something (the waiting list leaves out a turn whose first part does not). A turn with nothing in it takes none. Throws only when the
 * fixed fields alone leave no room (never for a turn the recorder makes).
 */
export function partsOf(t: WireTurn, max = TURN_BODY_MAX): TurnPart[] {
  const said = Array.from(t.said);
  const answer = t.answer === null ? null : Array.from(t.answer);
  if (said.length === 0 && (answer === null || answer.length === 0)) return [];
  const parts: TurnPart[] = [];
  let i = 0;
  let j = 0;
  for (let more = 0; ; more++) {
    // The fixed part of this request (its `more` written in full), with either form of an empty answer.
    const fixed = Math.max(
      turnBodyBytes(t.connectionId, t.generation, turnFields(t, { more, said: "", answer: null })),
      turnBodyBytes(t.connectionId, t.generation, turnFields(t, { more, said: "", answer: "" })),
    );
    let room = max - fixed;
    const s0 = i;
    while (i < said.length) {
      const b = bytesOf(said[i]!);
      if (b > room) break;
      room -= b;
      i += 1;
    }
    let a: string | null = null;
    if (i === said.length && answer !== null) {
      const a0 = j;
      while (j < answer.length) {
        const b = bytesOf(answer[j]!);
        if (b > room) break;
        room -= b;
        j += 1;
      }
      if (j > a0) a = answer.slice(a0, j).join("");
    }
    if (i === s0 && a === null) throw new Error("a turn's fixed fields leave no room");
    parts.push({ more, said: said.slice(s0, i).join(""), answer: a });
    if (i === said.length && (answer === null || j === answer.length)) {
      if (t.requestId) parts[parts.length - 1]!.last = true;
      return parts;
    }
  }
}
