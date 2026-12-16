import { labelSafe, speakerShown } from "../agents/runtime/prompt.ts";
import type { Tx } from "../db.ts";

/**
 * What an owner's Agent heard in a group lives in three places: the hearsay entry (`agent_hearsay`), the record of the memory change that
 * wrote it (`memory_changes.ops`, kept 30 days: an undo puts the entry back from it) and the owner's memory notice (`memory_changed`, kept
 * with the chat), whose line says `听说：「speaker」在「group」里说：text`. When a speaker's account is erased, or a message heard is
 * removed by an operator, every place that still links to it changes (the re-review of 2026-12-16, round 3):
 * - a notice written since then carries `heard` — `{conversationId, speakerId, saidAt}` per line — and is found by it forever;
 * - an older notice is found through its change's record while that is kept (its k-th 听说 line is the change's k-th `hearsay_add`);
 * - an older notice whose record has gone: by the speaker's name at the start of its line (an erasure only — a removed message's line
 *   has no link left to it).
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
  return (await t.query<{ id: string; ops: Array<Record<string, unknown>> }>(
    `select id::text, ops from memory_changes c where exists (select 1 from jsonb_array_elements(c.ops) o where ${filter}) for update`,
    params,
  )).rows;
}

/**
 * Rewrites the lines of the memory notices named — by `heard` match, by change record, or by `legacyStarts` (a line beginning so) — that
 * `pick` chooses; `rewrite` makes the new line. Returns the notices changed.
 */
async function rewriteNotices(
  t: Tx,
  o: {
    heardMatch: (h: Heard) => boolean;
    heardFilter: string;
    heardParams: unknown[];
    changeLines: Map<string, Set<number>>;
    legacyStarts: string[];
    rewrite: (line: string) => string;
  },
): Promise<NoticeChanged[]> {
  const { rows } = await t.query<{ id: string; conversation_id: string; seq: string; owner_id: string | null; body: Record<string, unknown> }>(
    `select m.id::text, m.conversation_id, m.seq::text, ac.owner_id, m.body
       from messages m left join agent_conversations ac on ac.conversation_id = m.conversation_id
      where m.kind = 'system' and m.body ->> 'event' = 'memory_changed'
        and (exists (select 1 from jsonb_array_elements(case when jsonb_typeof(m.body -> 'heard') = 'array' then m.body -> 'heard' else '[]'::jsonb end) h where ${o.heardFilter})
             or m.body ->> 'changeId' = any($${o.heardParams.length + 1}::text[])
             or exists (select 1 from jsonb_array_elements_text(case when jsonb_typeof(m.body -> 'lines') = 'array' then m.body -> 'lines' else '[]'::jsonb end) l,
                               unnest($${o.heardParams.length + 2}::text[]) p (s) where starts_with(l, p.s)))
      for update of m`,
    [...o.heardParams, [...o.changeLines.keys()], o.legacyStarts],
  );
  const changed: NoticeChanged[] = [];
  for (const r of rows) {
    const lines = Array.isArray(r.body.lines) ? (r.body.lines as unknown[]) : [];
    const heard = Array.isArray(r.body.heard) ? (r.body.heard as unknown[]) : null;
    const byChange = o.changeLines.get(String(r.body.changeId));
    let k = -1;
    const next = lines.map((line, i) => {
      if (typeof line !== "string") return line;
      if (HEARD_LINE.test(line)) k++;
      const h = heard?.[i];
      const picked =
        heard !== null
          ? isOp(h) && o.heardMatch({ conversationId: String(h.conversationId), speakerId: String(h.speakerId), saidAt: String(h.saidAt) })
          : byChange !== undefined
            ? HEARD_LINE.test(line) && byChange.has(k)
            : o.legacyStarts.some((s) => line.startsWith(s));
      return picked ? o.rewrite(line) : line;
    });
    if (next.every((l, i) => l === lines[i])) continue;
    await t.query("update messages set body = $2::jsonb where id = $1", [r.id, JSON.stringify({ ...r.body, lines: next })]);
    if (r.owner_id) changed.push({ conversationId: r.conversation_id, seq: Number(r.seq), ownerId: r.owner_id });
  }
  return changed;
}

/**
 * An erased account's speakers (`ids`: the person and their Agents; `names`: their display names as they were): in other owners' memory
 * changes their name becomes 已注销用户, and in the notices' lines too. (The hearsay rows themselves: accounts/erase.ts, step "names".)
 */
export async function forgetSpeakers(t: Tx, ids: string[], names: string[], erasedName: string): Promise<NoticeChanged[]> {
  const changeLines = new Map<string, Set<number>>();
  for (const c of await changesWith(t, "o ->> 'speakerId' = any($1::text[])", [ids])) {
    let k = -1;
    const picked = new Set<number>();
    const ops = c.ops.map((op) => {
      if (op.op === "hearsay_add") k++;
      if (typeof op.speakerId !== "string" || !ids.includes(op.speakerId)) return op;
      if (op.op === "hearsay_add") picked.add(k);
      return { ...op, speakerName: erasedName };
    });
    await t.query("update memory_changes set ops = $2::jsonb where id = $1", [c.id, JSON.stringify(ops)]);
    if (picked.size > 0) changeLines.set(c.id, picked);
  }
  const legacyStarts = [...new Set(names.map((n) => speakerShown(labelSafe(n))))].map((n) => `听说：「${n}」`);
  return rewriteNotices(t, {
    heardMatch: (h) => ids.includes(h.speakerId),
    heardFilter: "h ->> 'speakerId' = any($1::text[])",
    heardParams: [ids],
    changeLines,
    legacyStarts,
    rewrite: (line) => line.replace(HEARD_LINE, `听说：「${erasedName}」`),
  });
}

/**
 * A message an operator removed (messages/removed.ts): what Agents heard from it — matched by where, who and when — leaves their change
 * records (an undo puts back `replacement`, never the words) and their owners' notices (the line becomes `lineAfter`).
 */
export async function forgetHeard(t: Tx, heard: Heard, replacement: string, lineAfter: string): Promise<NoticeChanged[]> {
  const params = [heard.conversationId, heard.speakerId, heard.saidAt];
  const changeLines = new Map<string, Set<number>>();
  const same = "o ->> 'conversationId' = $1 and o ->> 'speakerId' = $2 and o ->> 'saidAt' = $3";
  for (const c of await changesWith(t, same, params)) {
    let k = -1;
    const picked = new Set<number>();
    const ops = c.ops.map((op) => {
      if (op.op === "hearsay_add") k++;
      if (op.conversationId !== heard.conversationId || op.speakerId !== heard.speakerId || op.saidAt !== heard.saidAt) return op;
      if (op.op === "hearsay_add") picked.add(k);
      return { ...op, text: replacement };
    });
    await t.query("update memory_changes set ops = $2::jsonb where id = $1", [c.id, JSON.stringify(ops)]);
    if (picked.size > 0) changeLines.set(c.id, picked);
  }
  return rewriteNotices(t, {
    heardMatch: (h) => h.conversationId === heard.conversationId && h.speakerId === heard.speakerId && h.saidAt === heard.saidAt,
    heardFilter: "h ->> 'conversationId' = $1 and h ->> 'speakerId' = $2 and h ->> 'saidAt' = $3",
    heardParams: params,
    changeLines,
    legacyStarts: [],
    rewrite: () => lineAfter,
  });
}
