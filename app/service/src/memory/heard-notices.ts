import type { Tx } from "../db.ts";
import { givenUp } from "../words/lock.ts";

/**
 * What an owner's Agent heard in a group lives in three places: the hearsay entry (`agent_hearsay`), the record of the memory change that
 * wrote it (`memory_changes.ops`, kept 30 days: an undo puts the entry back from it) and the owner's memory notice (`memory_changed`, kept
 * with the chat), whose line says `听说：「speaker」在「group」里说：text`. When a speaker's account is erased, or a message heard is
 * removed by an operator, every place with a stable link to it changes (the re-review of 2026-12-16, rounds 3 and 4):
 * - the change records (`ops`), by the speaker's id and the time and group heard;
 * - a notice's line, by the notice's own per-line link (`heard`: `{conversationId, speakerId, saidAt}`, written since 2026-12-16).
 * An older notice without that link is left as it is: no line is matched by its position or by a name (on the hardening list).
 * Each operation and each line is written by itself, so one that did not open (words/lock.ts) stays as it lies beside one that changes; one
 * that is to change itself loses what cannot be read of it.
 * Each notice changed is returned, so its owner's open page is sent it again.
 */
export interface NoticeChanged {
  conversationId: string;
  seq: number;
  ownerId: string;
}

/** One heard thing: where, who, when (as the hearsay's `saidAt`, an ISO time). */
export interface Heard {
  conversationId: string;
  speakerId: string;
  saidAt: string;
}

const HEARD_LINE = /^听说：「[^」]*」/;
const isOp = (o: unknown): o is Record<string, unknown> => typeof o === "object" && o !== null;

/** In the change records that have one, each operation that `match`es becomes `rewrite(op)`. `filter`: the same question in SQL, of `o`. */
async function rewriteOps(t: Tx, o: { filter: string; params: unknown[]; match: (op: Record<string, unknown>) => boolean; rewrite: (op: Record<string, unknown>) => Record<string, unknown> }): Promise<void> {
  const { rows } = await t.query<{ id: string; ops: Array<Record<string, unknown>> }>(
    `select id::text, ops from memory_changes c where exists (select 1 from jsonb_array_elements(c.ops) o where ${o.filter}) for update`,
    o.params,
  );
  for (const { id, ops } of rows) {
    for (const [i, op] of ops.entries()) {
      if (o.match(op)) await t.query("update memory_changes set ops = jsonb_set(ops, array[$3::int::text], $2::jsonb) where id = $1", [id, JSON.stringify(givenUp(o.rewrite(op))), i]);
    }
  }
}

/**
 * Rewrites the lines of the memory notices whose per-line link (`heard`) matches: each matching line becomes `rewrite(line)`. A notice
 * without that link is never touched — no line is ever matched by its position or by a name in it. Returns the notices changed.
 */
async function rewriteNotices(
  t: Tx,
  o: { heardMatch: (h: Heard) => boolean; heardFilter: string; heardParams: unknown[]; rewrite: (line: string) => string },
): Promise<NoticeChanged[]> {
  // A notice's two keys by name, and only the lines written back (`jsonb_set`): memory's code never reads a message's whole body
  // (tests/reply-replay.test.ts, "the facts have one reader").
  const { rows } = await t.query<{ id: string; conversation_id: string; seq: string; owner_id: string | null; lines: unknown; heard: unknown[] }>(
    `select m.id::text, m.conversation_id, m.seq::text, ac.owner_id, m.body -> 'lines' as lines, m.body -> 'heard' as heard
       from messages m left join agent_conversations ac on ac.conversation_id = m.conversation_id
      where m.kind = 'system' and m.body ->> 'event' = 'memory_changed' and jsonb_typeof(m.body -> 'heard') = 'array'
        and exists (select 1 from jsonb_array_elements(m.body -> 'heard') h where ${o.heardFilter})
      for update of m`,
    o.heardParams,
  );
  const changed: NoticeChanged[] = [];
  for (const r of rows) {
    const lines = Array.isArray(r.lines) ? (r.lines as unknown[]) : [];
    const heard = r.heard;
    let written = false;
    for (const [i, line] of lines.entries()) {
      const h = heard[i];
      const linked = typeof line === "string" && isOp(h) && o.heardMatch({ conversationId: String(h.conversationId), speakerId: String(h.speakerId), saidAt: String(h.saidAt) });
      if (!linked) continue;
      const next = givenUp(o.rewrite(line));
      if (next === line) continue;
      await t.query("update messages set body = jsonb_set(body, array['lines', $3::int::text], $2::jsonb) where id = $1", [r.id, JSON.stringify(next), i]);
      written = true;
    }
    if (written && r.owner_id) changed.push({ conversationId: r.conversation_id, seq: Number(r.seq), ownerId: r.owner_id });
  }
  return changed;
}

/**
 * An erased account's speakers (`ids`: the person and their Agents): in other owners' memory change records their name becomes 已注销用户,
 * and in the notices' linked lines too. (The hearsay rows themselves: accounts/erase.ts, step "names".)
 */
export async function forgetSpeakers(t: Tx, ids: string[], erasedName: string): Promise<NoticeChanged[]> {
  await rewriteOps(t, {
    filter: "o ->> 'speakerId' = any($1::text[])",
    params: [ids],
    match: (op) => typeof op.speakerId === "string" && ids.includes(op.speakerId),
    rewrite: (op) => ({ ...op, speakerName: erasedName }),
  });
  return rewriteNotices(t, {
    heardMatch: (h) => ids.includes(h.speakerId),
    heardFilter: "h ->> 'speakerId' = any($1::text[])",
    heardParams: [ids],
    rewrite: (line) => line.replace(HEARD_LINE, `听说：「${erasedName}」`),
  });
}

/**
 * A message an operator removed (messages/removed.ts): what Agents heard from it — matched by where, who and when — leaves their change
 * records (an undo puts back `replacement`, never the words) and their owners' notices' linked lines (the line becomes `lineAfter`).
 */
export async function forgetHeard(t: Tx, heard: Heard, replacement: string, lineAfter: string): Promise<NoticeChanged[]> {
  const params = [heard.conversationId, heard.speakerId, heard.saidAt];
  // The moment is written two ways (an add's `toISOString`, a drop's `exactTs`): compared as a moment, never as a string.
  const at = Date.parse(heard.saidAt);
  await rewriteOps(t, {
    filter: "o ->> 'conversationId' = $1 and o ->> 'speakerId' = $2 and (o ->> 'saidAt')::timestamptz = $3::timestamptz",
    params,
    match: (op) => op.conversationId === heard.conversationId && op.speakerId === heard.speakerId && typeof op.saidAt === "string" && Date.parse(op.saidAt) === at,
    rewrite: (op) => ({ ...op, text: replacement }),
  });
  return rewriteNotices(t, {
    heardMatch: (h) => h.conversationId === heard.conversationId && h.speakerId === heard.speakerId && Date.parse(h.saidAt) === at,
    heardFilter: "h ->> 'conversationId' = $1 and h ->> 'speakerId' = $2 and (h ->> 'saidAt')::timestamptz = $3::timestamptz",
    heardParams: params,
    rewrite: () => lineAfter,
  });
}
