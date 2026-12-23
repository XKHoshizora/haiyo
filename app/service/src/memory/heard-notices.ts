import type { Tx } from "../db.ts";
import { didOpen } from "../words/lock.ts";

/**
 * What an owner's Agent heard in a group lives in three places: the hearsay entry (`agent_hearsay`), the record of the memory change that
 * wrote it (`memory_changes.ops`, kept 30 days: an undo puts the entry back from it) and the owner's memory notice (`memory_changed`, kept
 * with the chat), whose line says `听说：「speaker」在「group」里说：text`. When a speaker's account is erased, or a message heard is
 * removed by an operator, every place with a stable link to it changes (the re-review of 2026-12-16, rounds 3 and 4):
 * - the change records (`ops`), by the speaker's id and the time and group heard;
 * - a notice's line, by the notice's own per-line link (`heard`: `{conversationId, speakerId, saidAt}`, written since 2026-12-16).
 * An older notice without that link is left as it is: no line is matched by its position or by a name (on the hardening list).
 * So is a record or a notice whose words did not open (words/lock.ts): nobody can read them, and a key put back finds them whole.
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

/** The change records whose hearsay operations match `which`: each with its `hearsay_add` operations in order. */
async function changesWith(t: Tx, filter: string, params: unknown[]): Promise<Array<{ id: string; ops: Array<Record<string, unknown>> }>> {
  const { rows } = await t.query<{ id: string; ops: Array<Record<string, unknown>> }>(
    `select id::text, ops from memory_changes c where exists (select 1 from jsonb_array_elements(c.ops) o where ${filter}) for update`,
    params,
  );
  return rows.filter((c) => didOpen(c.ops));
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
    const next = lines.map((line, i) => {
      const h = heard[i];
      const linked = typeof line === "string" && isOp(h) && o.heardMatch({ conversationId: String(h.conversationId), speakerId: String(h.speakerId), saidAt: String(h.saidAt) });
      return linked ? o.rewrite(line as string) : line;
    });
    if (next.every((l, i) => l === lines[i]) || !didOpen(lines)) continue;
    await t.query("update messages set body = jsonb_set(body, '{lines}', $2::jsonb) where id = $1", [r.id, JSON.stringify(next)]);
    if (r.owner_id) changed.push({ conversationId: r.conversation_id, seq: Number(r.seq), ownerId: r.owner_id });
  }
  return changed;
}

/**
 * An erased account's speakers (`ids`: the person and their Agents): in other owners' memory change records their name becomes 已注销用户,
 * and in the notices' linked lines too. (The hearsay rows themselves: accounts/erase.ts, step "names".)
 */
export async function forgetSpeakers(t: Tx, ids: string[], erasedName: string): Promise<NoticeChanged[]> {
  for (const c of await changesWith(t, "o ->> 'speakerId' = any($1::text[])", [ids])) {
    const ops = c.ops.map((op) => (typeof op.speakerId === "string" && ids.includes(op.speakerId) ? { ...op, speakerName: erasedName } : op));
    await t.query("update memory_changes set ops = $2::jsonb where id = $1", [c.id, JSON.stringify(ops)]);
  }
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
  const same = (op: Record<string, unknown>) => op.conversationId === heard.conversationId && op.speakerId === heard.speakerId && typeof op.saidAt === "string" && Date.parse(op.saidAt) === at;
  for (const c of await changesWith(t, "o ->> 'conversationId' = $1 and o ->> 'speakerId' = $2 and (o ->> 'saidAt')::timestamptz = $3::timestamptz", params)) {
    const ops = c.ops.map((op) => (same(op) ? { ...op, text: replacement } : op));
    await t.query("update memory_changes set ops = $2::jsonb where id = $1", [c.id, JSON.stringify(ops)]);
  }
  return rewriteNotices(t, {
    heardMatch: (h) => h.conversationId === heard.conversationId && h.speakerId === heard.speakerId && Date.parse(h.saidAt) === at,
    heardFilter: "h ->> 'conversationId' = $1 and h ->> 'speakerId' = $2 and (h ->> 'saidAt')::timestamptz = $3::timestamptz",
    heardParams: params,
    rewrite: () => lineAfter,
  });
}
