import { createHash } from "node:crypto";
import type { Queryable } from "../../db.ts";
import { cutAt, refOf, type ProjectedEntry, type Projection, type SessionStart } from "./view.ts";

/**
 * External Agents (design 2026-12-01 revision 4, §3.4, ruling A's P5; task S5): THE SESSIONS' PREFIX DIGEST. One product session per
 * (Agent, conversation, `epoch`) — `external_sessions` (migration 103). After a run POSTED, the hub records what the session now holds: the
 * digest of the projection the run delivered, cut at its last placed entry (`prefix_upto`), and the answer the site posted — the product's
 * session holds its own answer, so a resume is exact only when that answer is the one the site shows. A later run RESUMES that session only
 * when its own fresh projection, cut at `prefix_upto`, has the same digest — its answer at the cut included — and then it is sent only what
 * follows (view.ts `renderEnvelope`, `new`); otherwise the epoch rises and it starts fresh. The digest is of the ACTUAL prefix (§3.4:
 * "comparing the actual prefix is simpler and exact"): the system text as sent (notes, summary, switches, persona, the day, the errand's
 * purpose — whatever it says) and every entry's place, side, parts and the attachment it offered. So an edited message, a vaulted note, a
 * slid window, a changed switch or a new purpose each starts the session afresh, by the text itself and not by a list of conditions. A
 * group's or a social conversation's labels carry the run's own mark (prompt.ts `newMark`), drawn anew for every run: there a session never
 * resumes, each run is sent its whole projection — the in-site rule, unchanged.
 *
 * What cannot be verified is not recorded: an answer not posted as the product wrote it (`answer` null), or a run that sent a file as a ref
 * (the session holds the ref, not the text a later projection inlines) — the next run starts fresh. A resume CONSUMES the stored prefix: a
 * run stopped after the product got its turn leaves none (its next run starts fresh, never resending the stopped turn); a run that posts
 * records it again.
 *
 * Statements: `startSession` one read, then one update of the session's row (resuming: consume the prefix it read, matched by epoch and
 * digest — lost to another, it starts fresh) or one upsert (fresh); `recordSession` one update of that row. No other row is locked; the
 * session's row is the only lock either takes (taken last by a caller that holds others). The clock is the database's, read in the statement
 * after its row lock (`clock_timestamp()`).
 */

/** The session's key: one product session per Agent and conversation (and epoch). */
export interface SessionKey {
  agentId: string;
  conversationId: string;
}

/** A part as the digest reads it: a text as it is; an image or a PDF by its kind and content's digest (`refOf`). */
const canonical = (p: ProjectedEntry["parts"][number]): unknown =>
  p.type === "text" ? p.text : p.type === "image" ? ["image", p.mime, refOf(p)] : p.type === "file" ? ["pdf", p.name, refOf(p)] : ["tool", p.type];

const digestOf = (system: string, prefix: readonly ProjectedEntry[], answer: readonly unknown[][]): string =>
  createHash("sha256")
    .update(JSON.stringify({ system, entries: prefix.map((e) => [e.place, e.role, e.parts.map(canonical), e.offered?.ref ?? null]), answer }))
    .digest("hex");

/**
 * The digest of `p`'s prefix at `upto` (view.ts `cutAt`): its system text, each entry's place, side, parts and offered attachment, and the
 * Agent's answer at the cut (each entry's parts). Null: no prefix.
 */
export function prefixDigest(p: Pick<Projection, "system" | "entries">, upto: number): string | null {
  const { prefix, answer } = cutAt(p, upto);
  if (prefix.length === 0) return null;
  return digestOf(p.system, prefix, answer.map((e) => e.parts.map(canonical)));
}

/**
 * Where the session's prefix ends after a run sent `p`: its last entry's place — null when an entry has none (an entry added after, a
 * greeting's turn: what the session holds is then nothing a later projection repeats).
 */
export function heldUpTo(p: Pick<Projection, "entries">): number | null {
  if (p.entries.length === 0 || p.entries.some((e) => e.place === null)) return null;
  return Math.max(...p.entries.map((e) => e.place!));
}

/**
 * What the session holds after the run that sent `p` posted `answer` (its messages' texts, as posted): `upto` and the digest a later
 * projection cut there must have (`prefixDigest`, the posted answer at the cut). Null: nothing a later projection can be compared with.
 */
export function heldDigest(p: Pick<Projection, "system" | "entries">, answer: readonly string[]): { upto: number; digest: string } | null {
  const upto = heldUpTo(p);
  if (upto === null) return null;
  const cut = cutAt(p, upto);
  if (cut.prefix.length === 0 || cut.answer.length > 0 || cut.next.length > 0) return null;
  return { upto, digest: digestOf(p.system, cut.prefix, answer.map((t) => [t])) };
}

/**
 * How run with projection `p` starts its session: RESUMED (the stored epoch, sent what follows `upto`) when the session holds a prefix whose
 * digest equals `p`'s cut at the same `upto`, something follows it, and this run consumed it; otherwise FRESH — the epoch raised (1 for a
 * session not yet made) and the stored prefix cleared in one statement, so two runs that both start fresh never share an epoch.
 */
// Test seam: Resume decisions stay covered while the hub sends full history.
export async function startSession(q: Queryable, key: SessionKey, p: Pick<Projection, "system" | "entries">): Promise<SessionStart> {
  const { rows } = await q.query<{ epoch: number; prefix_digest: string | null; prefix_upto: string | null }>(
    "select epoch, prefix_digest, prefix_upto::text from external_sessions where agent_id = $1 and conversation_id = $2",
    [key.agentId, key.conversationId],
  );
  const held = rows[0];
  if (held !== undefined && held.prefix_digest !== null && held.prefix_upto !== null) {
    const upto = Number(held.prefix_upto);
    if (cutAt(p, upto).next.length > 0 && prefixDigest(p, upto) === held.prefix_digest) {
      const took = await q.query(
        `update external_sessions set prefix_digest = null, prefix_upto = null, updated_at = clock_timestamp()
          where agent_id = $1 and conversation_id = $2 and epoch = $3 and prefix_digest = $4`,
        [key.agentId, key.conversationId, held.epoch, held.prefix_digest],
      );
      if ((took.rowCount ?? 0) > 0) return { resume: true, epoch: held.epoch, upto };
    }
  }
  const raised = await q.query<{ epoch: number }>(
    `insert into external_sessions (agent_id, conversation_id, updated_at) values ($1, $2, clock_timestamp())
     on conflict (agent_id, conversation_id)
       do update set epoch = external_sessions.epoch + 1, prefix_digest = null, prefix_upto = null, updated_at = clock_timestamp()
     returning epoch`,
    [key.agentId, key.conversationId],
  );
  return { resume: false, epoch: raised.rows[0]!.epoch };
}

/**
 * After the run with projection `p`, started in `epoch`, posted: what the session now holds (`heldDigest`) — only while the session is still
 * that epoch (a run started fresh since has the session now: false, nothing written). `answer`: the posted messages' texts when they are
 * exactly what the product wrote, else null; `demoted`: the envelope's text files sent as refs (`Rendered.demoted`). A session that holds
 * nothing a later projection can be compared with — an unplaced entry, an answer not verified, a file sent as a ref — has its prefix
 * cleared: the next run starts fresh.
 */
// Test seam: Keep the persistence contract paired with the dormant resume path.
export async function recordSession(
  q: Queryable,
  key: SessionKey,
  epoch: number,
  p: Pick<Projection, "system" | "entries">,
  o: { answer: readonly string[] | null; demoted: number },
): Promise<boolean> {
  const held = o.answer === null || o.demoted > 0 ? null : heldDigest(p, o.answer);
  const { rowCount } = await q.query(
    `update external_sessions set prefix_digest = $4, prefix_upto = $5, updated_at = clock_timestamp()
      where agent_id = $1 and conversation_id = $2 and epoch = $3`,
    [key.agentId, key.conversationId, epoch, held?.digest ?? null, held?.upto ?? null],
  );
  return (rowCount ?? 0) > 0;
}
