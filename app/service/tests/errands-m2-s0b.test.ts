import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import type { Config } from "../src/config.ts";
import { ensureSocial } from "../src/conversations/store.ts";
import type { Db, Tx } from "../src/db.ts";
import { postOpening, recordAccepted, withdraw, type PostDeps } from "../src/errands/opening.ts";
import { orderedPair } from "../src/social/pair.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * Errands milestone 2, S0b (docs/design/2026-12-01-errands-m2-plan.md, the task table's row S0b; §0.1; ruling 3): the opening's post keeps
 * its lock order exactly when its lock functions move to `errands/basis.ts` — the oracle every later post (R2's step) is held to.
 */
const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, { social: { enabled: true } }),
  agentWorker: false,
});

const config = (): Config => ({
  ...app.deps.config,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true },
});
const log = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };

// ---------- the lock-order oracle

/** One statement a recorded transaction sent: its text and its values. */
interface Sent {
  text: string;
  values: unknown[];
}

/** `db`, each of whose transactions records every statement it sends (in order) as one entry of `into`. */
function recording(into: Sent[][]): Db {
  return {
    get pool() {
      return db.pool;
    },
    query: ((...args: unknown[]) => (db.query as (...a: unknown[]) => unknown)(...args)) as Db["query"],
    close: () => db.close(),
    tx: <T>(fn: (t: Tx) => Promise<T>) =>
      db.tx((t) => {
        const sent: Sent[] = [];
        into.push(sent);
        const proxy = new Proxy(t, {
          get(target, p) {
            if (p === "query") {
              return (q: string | { text: string; values?: unknown[] }, values?: unknown[]) => {
                sent.push(typeof q === "string" ? { text: q, values: values ?? [] } : { text: q.text, values: q.values ?? values ?? [] });
                return (target.query as (...a: unknown[]) => unknown)(q, values);
              };
            }
            const v = Reflect.get(target, p, target) as unknown;
            return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
          },
        });
        return fn(proxy as Tx);
      }),
  };
}

const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

/**
 * The locks a recorded transaction took, in the order it took them, named by role (`names`: id → A, B, X, Y, S, E): advisory locks (the
 * pair locks by their key, the memory locks by their name) and row locks (`for update`), each statement once.
 */
function locksOf(sent: readonly Sent[], names: ReadonlyMap<string, string>, pairs: ReadonlyMap<number, string>): string[] {
  const name = (v: unknown): string => (Array.isArray(v) ? v.map(name).join(",") : typeof v === "string" ? (names.get(v) ?? v).toString() : String(v));
  const roles = (s: string): string => [...names].reduce((out, [id, n]) => out.split(id).join(n), s);
  const out: string[] = [];
  for (const { text, values } of sent) {
    const t = flat(text);
    if (/pg_advisory_xact_lock\(\$1::int\)/.test(t)) out.push(`advisory ${pairs.get(Number(values[0])) ?? "?"}`);
    else if (/pg_advisory_xact_lock\(hashtextextended/.test(t)) out.push(`advisory ${roles(String(values[0]))}`);
    else if (/^select id, type, title, creator_id, seq, closed_at from conversations where id = \$1 for update$/.test(t)) out.push(`row conversations ${name(values[0])}`);
    else if (/^select principal_id from agents where principal_id = any\(\$1::uuid\[\]\) order by principal_id for update$/.test(t)) out.push(`row agents ${name(values[0])}`);
    else if (/from agent_contacts where agent_id = \$1 and subject_id = any\(\$2::uuid\[\]\) order by subject_id for update$/.test(t)) out.push(`row agent_contacts ${name(values[0])} of ${name(values[1])}`);
    else if (/from errands e where e\.id = \$1 for update$/.test(t)) out.push(`row errands ${name(values[0])}`);
    else if (/\bfor (update|no key update|share|key share)\b/.test(t)) out.push(`other ${t.slice(0, 60)}`);
  }
  return out;
}

/** The roles of a seeded errand's ids, and the two pair locks' keys (`lockPairs`: `hashtext` of the ordered pair) named. */
async function rolesOf(s: SeededErrand, a: Actor, b: Actor, S: string | null): Promise<{ names: Map<string, string>; pairs: Map<number, string> }> {
  const names = new Map<string, string>([
    [a.id, "A"],
    [b.id, "B"],
    [s.x, "X"],
    [s.y, "Y"],
    [s.errand.id, "E"],
    [s.own, "own"],
  ]);
  if (S !== null) names.set(S, "S");
  const key = async (p: string, q: string) => (await db.query<{ k: number }>("select hashtext($1) as k", [orderedPair(p, q).join("")])).rows[0]!.k;
  const pairs = new Map<number, string>([
    [await key(a.id, b.id), "pair (A, B)"],
    [await key(s.x, s.y), "pair (X, Y)"],
  ]);
  return { names, pairs };
}

/** A cross-owner errand of A's X toward B's Y, held and due, its acceptance's record written, S made (Y's row for X live). */
async function heldDue(tag: string): Promise<{ s: SeededErrand; a: Actor; b: Actor; S: string }> {
  const a = await signUp(app, `lo_a_${tag}`);
  const b = await signUp(app, `lo_b_${tag}`);
  const s = await seedErrand(app, { a, b, state: "drafting" });
  const S = await db.tx(async (t) => {
    const { conversationId } = await ensureSocial(t, s.x, s.y);
    await t.query("insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $3, 'live', 'approved') on conflict do nothing", [s.y, s.x, a.id]);
    return conversationId;
  });
  await db.query("update errands set notes_revision = 0, state = 'holding', opening_text = $2, hold_until = now() - interval '1 second' where id = $1", [
    s.errand.id,
    "你好，我主人想约你主人周末吃饭。",
  ]);
  await db.tx((t) => recordAccepted(t, s.errand.id, new Date()));
  return { s, a, b, S };
}

const postDeps = (into: Sent[][]): PostDeps => ({ db: recording(into), config: config(), log, now: Date.now });

/**
 * The statements of the post's transaction from its first lock through the re-check of what the acceptance recorded (`guardState`, then
 * the record looked up): what `basis.ts` moves, as sent. Measured on the commit before the move (1fda8a6f) and pinned here: the move sends
 * the very same statements in the very same order.
 */
const POST_PREFIX_SHA = "e4d1e38a3af1c804";

describe("the opening's post: its lock order is the oracle (§0.1, ruling 3)", () => {
  test("pair locks → S → both Agents → Y's contacts → the errand → A's room → X's room → X's hearsay, then the re-check, before any write", async () => {
    const { s, a, b, S } = await heldDue("post");
    const into: Sent[][] = [];
    expect(await postOpening(postDeps(into), s.errand.id)).toBe("posted");
    const post = into[0]!;
    const { names, pairs } = await rolesOf(s, a, b, S);
    const locks = locksOf(post, names, pairs);
    const pairOrder = [...pairs].sort((p, q) => p[0] - q[0]).map(([, n]) => `advisory ${n}`);
    const agents = [s.x, s.y].map((id) => names.get(id)).join(",");
    expect(locks.slice(0, 9)).toEqual([
      ...pairOrder,
      "row conversations S",
      `row agents ${agents}`,
      "row agent_contacts Y of X,A",
      "row errands E",
      "advisory memory-room:owner:A",
      "advisory memory-room:self:X",
      "advisory memory-hearsay:X",
    ]);
    // After the last memory lock: the re-check (the guard input read again, then the acceptance's record looked up) — and nothing written
    // before it.
    const lastLock = post.findIndex((x) => flat(x.text).includes("hashtextextended") && String(x.values[0]).startsWith("memory-hearsay:"));
    const recheck = post.findIndex((x) => /^select 1 from errand_marks where key = \$1$/.test(flat(x.text)));
    expect(lastLock).toBeGreaterThan(0);
    expect(recheck).toBeGreaterThan(lastLock);
    expect(post.slice(0, recheck + 1).filter((x) => /^(insert|update|delete)\b/i.test(flat(x.text)))).toEqual([]);
    const prefix = post.slice(0, recheck + 1).map((x) => flat(x.text));
    const sha = createHash("sha256").update(prefix.join("\n")).digest("hex").slice(0, 16);
    if (sha !== POST_PREFIX_SHA) console.log(`S0B post prefix ${sha}:\n${prefix.join("\n")}`);
    expect(sha).toBe(POST_PREFIX_SHA);
  });

  test("撤回 takes the post's first locks: pair locks → S → both Agents → the errand", async () => {
    const { s, a, b, S } = await heldDue("withdraw");
    const into: Sent[][] = [];
    expect(await withdraw(postDeps(into), s.errand.id, a.id)).toBe("withdrawn");
    const { names, pairs } = await rolesOf(s, a, b, S);
    const pairOrder = [...pairs].sort((p, q) => p[0] - q[0]).map(([, n]) => `advisory ${n}`);
    expect(locksOf(into[0]!, names, pairs).slice(0, 5)).toEqual([...pairOrder, "row conversations S", `row agents ${[s.x, s.y].map((id) => names.get(id)).join(",")}`, "row errands E"]);
  });
});
