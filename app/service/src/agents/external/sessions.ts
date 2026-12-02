import { createHash } from "node:crypto";
import type { Queryable } from "../../db.ts";
import { cutAt, refOf, type Projection, type SessionStart } from "./view.ts";

/**
 * External Agents (design 2026-12-01 revision 4, §3.4, ruling A's P5; task S5): THE SESSIONS' PREFIX DIGEST. One product session per
 * (Agent, conversation, `epoch`) — `external_sessions` (migration 086). After a run the hub records what the session now holds: the digest
 * of the projection the run was sent, cut at its last placed entry (`prefix_upto`). A later run RESUMES that session only when its own fresh
 * projection, cut at `prefix_upto`, has the same digest — then it is sent only what follows (view.ts `renderEnvelope`, `new`); otherwise the
 * epoch rises and it starts fresh. The digest is of the ACTUAL prefix (§3.4: "comparing the actual prefix is simpler and exact"): the system
 * text as sent (notes, summary, switches, persona, the day, the errand's purpose — whatever it says) and every entry's place, side and
 * parts. So an edited message, a vaulted note, a slid window, a changed switch or a new purpose each starts the session afresh, by the
 * text itself and not by a list of conditions. A group's or a social conversation's labels carry the run's own mark (prompt.ts `newMark`),
 * drawn anew for every run: there a session never resumes, each run is sent its whole projection — the in-site rule, unchanged.
 *
 * Statements: `startSession` one read, then — not resuming — one upsert of the session's row; `recordSession` one update of that row. No
 * other row is locked; the session's row is the only lock either takes (taken last by a caller that holds others). The clock is the
 * database's, read in the statement after its row lock (`clock_timestamp()`).
 */

/** The session's key: one product session per Agent and conversation (and epoch). */
export interface SessionKey {
  agentId: string;
  conversationId: string;
}

/** A part as the digest reads it: a text as it is; an image or a PDF by its kind and content's digest (`refOf`). */
const canonical = (p: Projection["entries"][number]["parts"][number]): unknown =>
  p.type === "text" ? p.text : p.type === "image" ? ["image", p.mime, refOf(p)] : p.type === "file" ? ["pdf", p.name, refOf(p)] : ["tool", p.type];

/** The digest of `p`'s prefix at `upto` (view.ts `cutAt`): its system text and each entry's place, side and parts. Null: no prefix. */
export function prefixDigest(p: Pick<Projection, "system" | "entries">, upto: number): string | null {
  const { prefix } = cutAt(p, upto);
  if (prefix.length === 0) return null;
  const body = JSON.stringify({ system: p.system, entries: prefix.map((e) => [e.place, e.role, e.parts.map(canonical)]) });
  return createHash("sha256").update(body).digest("hex");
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
 * How run with projection `p` starts its session: RESUMED (the stored epoch, sent what follows `upto`) when the session holds a prefix whose
 * digest equals `p`'s cut at the same `upto` and something follows it; otherwise FRESH — the epoch raised (1 for a session not yet made) and
 * the stored prefix cleared in one statement, so two runs that both start fresh never share an epoch.
 */
export async function startSession(q: Queryable, key: SessionKey, p: Pick<Projection, "system" | "entries">): Promise<SessionStart> {
  const { rows } = await q.query<{ epoch: number; prefix_digest: string | null; prefix_upto: string | null }>(
    "select epoch, prefix_digest, prefix_upto::text from external_sessions where agent_id = $1 and conversation_id = $2",
    [key.agentId, key.conversationId],
  );
  const held = rows[0];
  if (held !== undefined && held.prefix_digest !== null && held.prefix_upto !== null) {
    const upto = Number(held.prefix_upto);
    if (cutAt(p, upto).next.length > 0 && prefixDigest(p, upto) === held.prefix_digest) return { resume: true, epoch: held.epoch, upto };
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
 * After the run with projection `p` posted in `epoch`: what the session now holds (`heldUpTo`, `prefixDigest`) — only while the session is
 * still that epoch (a run started fresh since has the session now: false, nothing written). A projection that holds nothing a later one
 * repeats clears the stored prefix: the next run starts fresh.
 */
export async function recordSession(q: Queryable, key: SessionKey, epoch: number, p: Pick<Projection, "system" | "entries">): Promise<boolean> {
  const upto = heldUpTo(p);
  const digest = upto === null ? null : prefixDigest(p, upto);
  const { rowCount } = await q.query(
    `update external_sessions set prefix_digest = $4, prefix_upto = $5, updated_at = clock_timestamp()
      where agent_id = $1 and conversation_id = $2 and epoch = $3`,
    [key.agentId, key.conversationId, epoch, digest, digest === null ? null : upto],
  );
  return (rowCount ?? 0) > 0;
}
