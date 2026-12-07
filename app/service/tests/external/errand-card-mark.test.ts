import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { errandWireOf } from "../../src/errands/deliver.ts";
import { externalCardColumn, setExternalWire, type ExternalWire } from "../../src/messages/principals.ts";
import type { StoredMessage } from "../../src/messages/model.ts";
import { signUp } from "../helpers/actors.ts";
import { SITE_ENV } from "../helpers/agents.ts";
import { seedErrand } from "../helpers/errands.ts";
import { useApp } from "../helpers/harness.ts";

/**
 * Slice A, task A5 (docs/design/2026-12-08-external-errands-and-agent-talk.md §2; hardening EXT-D): A's errand card names an EXTERNAL Y
 * with its mark 「外接 · {产品}」 (`target.external`, the one card shape every other card query already carries, EI-7) — only while S8's
 * switch is on; off, the card and its statement are as before.
 */
const { app, db } = useApp({ env: SITE_ENV, agentWorker: false });
const wire: ExternalWire = { online: () => false };
afterEach(() => setExternalWire(null));

async function recorded<T>(fn: () => Promise<T>): Promise<{ texts: string[]; out: T }> {
  const texts: string[] = [];
  const original = pg.Client.prototype.query;
  pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
    const q = args[0] as string | { text?: string } | undefined;
    const text = typeof q === "string" ? q : q?.text;
    if (typeof text === "string") texts.push(text);
    return (original as (...a: unknown[]) => unknown).apply(this, args);
  } as typeof original;
  try {
    return { out: await fn(), texts };
  } finally {
    pg.Client.prototype.query = original;
  }
}

describe("A's errand card names an external Y with its mark (A5, EXT-D)", () => {
  it("on: `target.external` = {product, mark}; off: no key, and the one statement differs only by the mark's column", async () => {
    const a = await signUp(app, `ecm${Math.floor(Math.random() * 1e6)}`);
    const e = await seedErrand(app, { a, state: "open", nextSide: "target" });
    await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [e.y]);
    const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [a.id]);
    await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', 'subscription', 'subscription', 'full')", [
      e.y,
      c.rows[0]!.id,
    ]);
    const notice = { id: "9000001", seq: 1, conversationId: e.own, senderId: e.x, kind: "system", body: { event: "errand", errandId: e.errand.id, actorId: e.x }, createdAt: new Date().toISOString() } as unknown as StoredMessage;
    const read = async () => ((await errandWireOf(db, [notice], { errandsOn: true, socialOn: true })).get(notice.id)?.card as { target?: { id: string; external?: unknown } } | undefined)?.target;
    const off = await recorded(read);
    setExternalWire(wire);
    const column = externalCardColumn("a");
    const onn = await recorded(read);
    setExternalWire(null);
    expect(onn.out).toMatchObject({ id: e.y, external: { product: "claude_code", mark: "外接 · Claude Code" } });
    expect(off.out).toMatchObject({ id: e.y });
    expect(off.out && "external" in off.out).toBe(false);
    expect(onn.texts.map((s) => s.split(column).join(""))).toEqual(off.texts);
  });
});
