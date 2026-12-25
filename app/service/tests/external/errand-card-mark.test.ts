import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { externalOfSql } from "../../src/conversations/system.ts";
import { errandWireOf } from "../../src/errands/deliver.ts";
import { externalCardColumn, setExternalWire, type ExternalWire } from "../../src/messages/principals.ts";
import type { StoredMessage } from "../../src/messages/model.ts";
import { signUp, type Actor } from "../helpers/actors.ts";
import { SITE_ENV } from "../helpers/agents.ts";
import { seedErrand, type SeededErrand } from "../helpers/errands.ts";
import { useApp } from "../helpers/harness.ts";

/**
 * Slice A, task A5 (docs/design/2026-12-08-external-errands-and-agent-talk.md §2; hardening EXT-D): A's errand card names an EXTERNAL Y
 * with its mark 「外接 · {产品}」 (`target.external`, the one card shape every other card query already carries, EI-7) and carries the company
 * that reads along (`external`) — only while S8's switch is on; off, the card and its statement are as before.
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

const tag = () => Math.floor(Math.random() * 1e6);
/** Makes `owner`'s Agent `id` external. */
async function external(owner: Actor, id: string, product: "claude_code" | "opencode", processor: string | null = null): Promise<void> {
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [id]);
  const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [owner.id]);
  await db.query(
    "insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form, processor) values ($1, $2, $3, 'local', 'cli', 'subscription', 'subscription', 'full', $4)",
    [id, c.rows[0]!.id, product, processor],
  );
}
type Card = { target: { id: string; external?: unknown } | null; external?: unknown };
/** A's card of a seeded errand, as A is sent it. */
async function cardOf(e: SeededErrand): Promise<Card> {
  const notice = { id: "9000001", seq: 1, conversationId: e.own, senderId: e.x, kind: "system", body: { event: "errand", errandId: e.errand.id, actorId: e.x }, createdAt: new Date().toISOString() } as unknown as StoredMessage;
  return (await errandWireOf(db, [notice], { errandsOn: true, socialOn: true })).get(notice.id)!.card as unknown as Card;
}

describe("A's errand card names an external Y with its mark (A5, EXT-D)", () => {
  it("on: `target.external` = {product, mark}; off: no key, and the one statement differs only by what is read of the external Agents", async () => {
    const a = await signUp(app, `ecm${tag()}`);
    const e = await seedErrand(app, { a, state: "open", nextSide: "target" });
    await external(a, e.y, "claude_code");
    const off = await recorded(() => cardOf(e));
    setExternalWire(wire);
    const added = [externalCardColumn("a"), `, ${externalOfSql("px")} as x_ext, ${externalOfSql("py")} as y_ext`];
    const onn = await recorded(() => cardOf(e));
    setExternalWire(null);
    expect(onn.out.target).toMatchObject({ id: e.y, external: { product: "claude_code", mark: "外接 · Claude Code" } });
    expect(off.out.target).toMatchObject({ id: e.y });
    expect("external" in off.out.target!).toBe(false);
    expect("external" in off.out).toBe(false);
    expect(onn.texts.map((s) => added.reduce((left, sql) => left.split(sql).join(""), s))).toEqual(off.texts);
  });
});

describe("A's errand card says whose company reads along (`external`, as B's notice carries it)", () => {
  it("of each external Agent of the errand; none for in-site ones", async () => {
    const a = await signUp(app, `ecr${tag()}`);
    const e = await seedErrand(app, { a, state: "open" });
    setExternalWire(wire);
    expect("external" in (await cardOf(e))).toBe(false);
    await external(a, e.y, "opencode", "OpenAI");
    const y = { agentId: e.y, product: "opencode", processor: "OpenAI" };
    expect((await cardOf(e)).external).toEqual(y);
    await external(a, e.x, "claude_code");
    expect((await cardOf(e)).external).toEqual([{ agentId: e.x, product: "claude_code", processor: "Anthropic" }, y]);
  });

  it("nothing of a Y that A may not find (any more), as its card names it by its stored name alone", async () => {
    const [a, b] = [await signUp(app, `ecs${tag()}`), await signUp(app, `ect${tag()}`)];
    const e = await seedErrand(app, { a, b, state: "open" });
    await external(b, e.y, "opencode", "OpenAI");
    await db.query("update agents set contact_policy = 'none' where principal_id = $1", [e.y]);
    setExternalWire(wire);
    const card = await cardOf(e);
    expect(card.target).toBeNull();
    expect("external" in card).toBe(false);
  });
});
