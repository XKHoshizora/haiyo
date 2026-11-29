import { beforeEach, describe, expect, test } from "vitest";
import type { Config } from "../src/config.ts";
import type { Queryable } from "../src/db.ts";
import { circleOf, flagsNow, typedHandles } from "../src/errands/recipient.ts";
import { keysOf, resolveText, type Decision, type Row } from "../src/errands/resolve.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { SOCIAL_ON, seedSocial, seedSocialAgents } from "./helpers/social.ts";

/**
 * Errands, lane A: the rows the recipient resolver v4 reads (A0, with ruling R-h), in ONE statement (`circleOf`), and the resolver over them
 * with every key passing. The rules themselves are tested pure (errands-a-resolve-props / -table); here: who is in the circle C, who is
 * only in U (by a typed handle), what each row's flags say, that a hidden Agent and an unknown one cost the same, and that eligibility and
 * strength read those flags.
 *
 * (Resolver v4 deleted the old tests of `reducedText`, quote and address removal, handle-run masking, "a match inside a longer matched name
 * is dropped" and the old strength table: none of those rules exists any more — see errands-laneA-resolver-report.md.)
 */
const { app, db } = useApp({ env: SITE_ENV, config: SOCIAL_ON, agentWorker: false });

/** A statement counter in front of the database: how many statements one read costs. */
function counted(): { q: Queryable; n: () => number } {
  let n = 0;
  return {
    q: { query: ((...args: unknown[]) => (n++, (db.query as (...a: unknown[]) => unknown)(...args))) as Queryable["query"] },
    n: () => n,
  };
}

let a: Actor;
let xId: string;
let made = 0;

async function person(handle: string, name: string): Promise<Actor> {
  const p = await signUp(app, handle);
  await db.query("update principals set display_name = $2 where id = $1", [p.id, name]);
  return p;
}

async function agent(owner: Actor, name: string, part = `ag${++made}`): Promise<{ id: string; handle: string }> {
  const created = await mustCreateAgent(app, owner, { handle: part, name });
  return { id: created.id as string, handle: `${owner.handle}.${part}` };
}

const settleNames = () => db.query("update principals set name_changed_at = now() - interval '30 days'");
const ownConversation = async () => (await db.query<{ c: string }>("select conversation_id as c from agent_conversations where agent_id = $1", [xId])).rows[0]!.c;

/** History of A's own doing (R-h): an errand A started with `y` that reached `open` (now done). */
async function history(y: string): Promise<void> {
  const s = await seedSocialAgents(app, { x: xId, y });
  await db.query(
    `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, conversation_id, strong, state, opened_at)
     select $1, $2, $3, p.owner_id, $4, $5, true, 'done', now() from principals p where p.id = $3`,
    [a.id, xId, y, await ownConversation(), s.conversationId],
  );
}

const cfg = (errands: Partial<Config["errands"]> = {}): Pick<Config, "errands" | "social"> => ({
  social: app.deps.config.social,
  errands: { ...app.deps.config.errands, ...errands },
});

const rowsFor = (text: string, o: { config?: Pick<Config, "errands" | "social">; q?: Queryable } = {}): Promise<Row[]> =>
  circleOf(o.q ?? db, o.config ?? cfg(), { ownerId: a.id, agentId: xId, text });
const rowOf = async (text: string, id: string, o: { config?: Pick<Config, "errands" | "social"> } = {}) => (await rowsFor(text, o)).find((r) => r.id === id);

/** The resolver over the circle, every key passing. */
async function resolve(text: string, o: { config?: Pick<Config, "errands" | "social"> } = {}): Promise<string> {
  const d: Decision = resolveText(text, await rowsFor(text, o), () => "pass").decision;
  if (d.outcome === "selected") return `selected ${d.selection.id} ${d.strong ? "STRONG" : "WEAK"}`;
  if (d.outcome === "ambiguous" || d.outcome === "whose") return `${d.outcome} ${d.reason} ${[...d.asked].sort().join(",")}`;
  return d.outcome;
}

beforeEach(async () => {
  a = await person("ann", "安娜");
  xId = (await agent(a, "小助")).id;
});

describe("circleOf: the circle C and U (A0, R-h)", () => {
  test("A's own Agents and X itself are in C; X is `self`; A's own are never fresh", async () => {
    const mine = await agent(a, "阿白");
    await db.query("update principals set name_changed_at = now() where id = $1", [mine.id]);
    const rows = await rowsFor("");
    expect(rows.find((r) => r.id === xId)).toMatchObject({ self: true, circle: true, own: true });
    expect(rows.find((r) => r.id === mine.id)).toMatchObject({ self: false, circle: true, own: true, fresh: false, discX: true, only: true });
    expect(await resolve("让阿白去问问")).toBe(`selected ${mine.id} STRONG`);
    expect(await resolve("小助，你去问问")).toBe("not_named");
  });

  test("a stranger's Agent is in U only when its full handle is typed (circle false: no name key); a hidden one and an unknown handle cost the same — one statement, no row", async () => {
    const lin = await person("lin", "小林");
    const amo = await agent(lin, "阿默", "amo");
    await settleNames();
    expect(await rowOf("让阿默去问问", amo.id)).toBeUndefined();
    expect(await rowOf(`跟 @${amo.handle} 说一声`, amo.id)).toMatchObject({ circle: false, friend: false, rowLive: false, history: false });
    // Full-width ＠ and capitals are the same handle (the fold).
    expect(typedHandles(`跟 ＠${amo.handle.toUpperCase()} 说一声`)).toEqual([amo.handle]);
    expect(await resolve(`跟 @${amo.handle} 说一声`)).toBe(`whose first_contact ${amo.id}`);

    await db.query("update agents set contact_policy = 'none' where principal_id = $1", [amo.id]);
    const hidden = counted();
    expect((await rowsFor(`跟 @${amo.handle} 说一声`, { q: hidden.q })).some((r) => r.id === amo.id)).toBe(false);
    const unknown = counted();
    expect((await rowsFor("跟 @lin.nobody 说一声", { q: unknown.q })).length).toBe(1);
    expect(hidden.n()).toBe(1);
    expect(unknown.n()).toBe(1);
    // Both are a veto: the mention starts no handle occurrence.
    expect(await resolve(`跟 @${amo.handle} 说一声`)).toBe("veto");
    expect(await resolve("跟 @lin.nobody 说一声")).toBe("veto");
  });

  test("R-h: history is A's own doing — an errand A started that reached open, or A writing in A's own social conversation with it; an inbound errand alone is not", async () => {
    const lin = await person("lin", "小林");
    const amo = await agent(lin, "阿默", "amo");
    const mo = await agent(lin, "阿墨", "mo");
    const inbound = await agent(lin, "阿木", "mu");
    await settleNames();
    expect(await rowOf("", amo.id)).toBeUndefined();

    await history(amo.id);
    expect(await rowOf("", amo.id)).toMatchObject({ circle: true, history: true });
    expect(await resolve("让阿默去问问")).toBe(`selected ${amo.id} STRONG`);

    const s = await seedSocial(app, { owner: lin, agentId: mo.id, visitor: a });
    expect((await api(app, a, "POST", `/api/conversations/${s.conversationId}/messages`, { text: "你好", clientTxn: "hist-1" })).status).toBe(201);
    expect(await rowOf("", mo.id)).toMatchObject({ circle: true, history: true });

    // The other side asked: B's Agent opened an errand with X. Not A's doing: no history (and with no other tie, not in C).
    const s2 = await seedSocialAgents(app, { x: inbound.id, y: xId });
    const linOwn = (await db.query<{ c: string }>("select conversation_id as c from agent_conversations where agent_id = $1", [inbound.id])).rows[0]!.c;
    await db.query(
      `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, conversation_id, strong, state, opened_at)
       values ($1, $2, $3, $4, $5, $6, true, 'done', now())`,
      [lin.id, inbound.id, xId, a.id, linOwn, s2.conversationId],
    );
    const row = await rowOf(`@${inbound.handle}`, inbound.id);
    expect(row?.history).toBe(false);
  });

  test("a live row (A's or X's): rowLive — a bare name is not eligible, with its owner's name typed it is (WEAK)", async () => {
    const lin = await person("lin", "小林");
    const amo = await agent(lin, "阿默", "amo");
    await settleNames();
    await db.query("insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $3, 'live', 'approved')", [amo.id, xId, a.id]);
    expect(await rowOf("", amo.id)).toMatchObject({ circle: true, rowLive: true, friend: false, history: false });
    expect(await resolve("让阿默去问问")).toBe(`whose not_eligible ${amo.id}`);
    expect(await resolve("让小林的阿默去问问")).toBe(`selected ${amo.id} WEAK`);
  });

  test("a friend's Agent: friend — with its owner's name or handle typed WEAK, bare not eligible; by handle STRONG (R-b)", async () => {
    const lin = await person("lin", "小林");
    await befriend(app, a, lin);
    const amo = await agent(lin, "阿默", "amo");
    const day = await agent(lin, "明天", "day");
    await settleNames();
    expect(await rowOf("", amo.id)).toMatchObject({ circle: true, friend: true });
    expect(await resolve("让小林的阿默去问问")).toBe(`selected ${amo.id} WEAK`);
    expect(await resolve("问问 @lin 的阿默")).toBe(`selected ${amo.id} WEAK`);
    expect(await resolve("让阿默去问问")).toBe(`whose not_eligible ${amo.id}`);
    expect(await resolve("明天再说吧")).toBe(`whose not_eligible ${day.id}`);
    expect(await resolve(`让 @${amo.handle} 去问问`)).toBe(`selected ${amo.id} STRONG`);
  });

  test("a group co-member's Agent (a member itself, or a member's Agent): comemberOnly, in C — by name never, by handle a first contact", async () => {
    const dan = await signUp(app, "dan");
    const cat = await person("cat", "小猫");
    await befriend(app, dan, a);
    await befriend(app, dan, cat);
    const created = await api<{ id: string }>(app, dan, "POST", "/api/conversations", { title: "g", memberIds: [a.id, cat.id] });
    expect(created.status).toBe(201);
    const pet = await agent(cat, "猫猫", "pet");
    const other = await agent(cat, "狗狗", "dog");
    await db.query("insert into memberships (conversation_id, principal_id, role, joined_seq) values ($1, $2, 'speaker', 0)", [created.json.id, pet.id]);
    await settleNames();
    expect(await rowOf("", pet.id)).toMatchObject({ circle: true, comemberOnly: true });
    expect(await rowOf("", other.id)).toMatchObject({ circle: true, comemberOnly: true });
    expect(await resolve("让猫猫去问问")).toBe(`whose not_eligible ${pet.id}`);
    expect(await resolve("让小猫的猫猫去问问")).toBe(`whose not_eligible ${pet.id}`);
    expect(await resolve(`让 @${pet.handle} 去问问`)).toBe(`whose first_contact ${pet.id}`);
  });

  test("fresh: a name given or changed in the last nameQuarantineDays (the Agent's or its owner's) — by name not eligible; A's own never fresh", async () => {
    const lin = await person("lin", "小林");
    const amo = await agent(lin, "阿默", "amo");
    await history(amo.id);
    await settleNames();
    await db.query("update principals set name_changed_at = now() - interval '6 days' where id = $1", [amo.id]);
    expect((await rowOf("", amo.id))!.fresh).toBe(true);
    expect(await resolve("让阿默去问问")).toBe(`whose not_eligible ${amo.id}`);
    expect(await resolve(`让 @${amo.handle} 去问问`)).toBe(`selected ${amo.id} STRONG`);
    await db.query("update principals set name_changed_at = now() - interval '8 days' where id = $1", [amo.id]);
    expect((await rowOf("", amo.id))!.fresh).toBe(false);
    await db.query("update principals set name_changed_at = now() - interval '6 days' where id = $1", [lin.id]);
    expect((await rowOf("", amo.id))!.fresh).toBe(true);
  });

  test("onlyOwners: an Agent of an unlisted owner is read (it still competes) but `only` is false — never selected", async () => {
    const lin = await person("lin", "小林");
    const wang = await person("wang", "小王");
    const one = await agent(lin, "阿默", "amo");
    const two = await agent(wang, "阿白", "amo");
    await history(one.id);
    await history(two.id);
    await settleNames();
    const c = cfg({ onlyOwners: [lin.id] });
    expect((await rowOf("", one.id, { config: c }))!.only).toBe(true);
    expect((await rowOf("", two.id, { config: c }))!.only).toBe(false);
    expect(await resolve("让阿白去问问", { config: c })).toBe(`whose not_eligible ${two.id}`);
    expect(await resolve("让阿默去问问", { config: c })).toBe(`selected ${one.id} STRONG`);
  });

  test("a stored ask-back's ids are read whatever their tie now, carrying the keys stored with it (R-f)", async () => {
    const lin = await person("lin", "小林");
    const amo = await agent(lin, "阿默", "amo");
    await settleNames();
    const stored = keysOf({ name: "旧名字", handle: amo.handle, ownerName: "小林", ownerHandle: "lin" });
    const rows = await circleOf(db, cfg(), { ownerId: a.id, agentId: xId, text: "", stored: new Map([[amo.id, stored]]) });
    expect(rows.find((r) => r.id === amo.id)).toMatchObject({ circle: false, stored });
  });

  test("flagsNow (R-k): one Agent's flags read again, whatever its tie; null when hidden from A", async () => {
    const lin = await person("lin", "小林");
    const amo = await agent(lin, "阿默", "amo");
    await settleNames();
    expect(await flagsNow(db, cfg(), { ownerId: a.id, agentId: xId, targetId: amo.id })).toMatchObject({ friend: false, history: false, rowLive: false, discX: true });
    await befriend(app, a, lin);
    expect(await flagsNow(db, cfg(), { ownerId: a.id, agentId: xId, targetId: amo.id })).toMatchObject({ friend: true });
    await db.query("update agents set contact_policy = 'none' where principal_id = $1", [amo.id]);
    expect(await flagsNow(db, cfg(), { ownerId: a.id, agentId: xId, targetId: amo.id })).toBeNull();
  });

  for (const total of [12, 105]) {
    test(`${total} friends' Agents: one statement, and both same-named Agents are read (an ask-back)`, async () => {
      const friends: Actor[] = [];
      for (let i = 0; i < Math.ceil(total / 18); i++) {
        const f = await person(`fr${i}x`, `朋友${i}`);
        await befriend(app, a, f);
        friends.push(f);
      }
      const ids: string[] = [];
      for (let i = 0; i < total; i++) {
        const owner = friends[i % friends.length]!;
        const name = i === 0 || i === total - 1 ? "阿默" : `助手${i}`;
        ids.push((await agent(owner, name, `n${i}`)).id);
      }
      await history(ids[0]!);
      await history(ids[total - 1]!);
      await settleNames();
      const c = counted();
      const rows = await rowsFor("让阿默去问问", { q: c.q });
      expect(c.n()).toBe(1);
      expect(rows.filter((r) => r.circle && !r.self)).toHaveLength(total);
      expect(await resolve("让阿默去问问")).toBe(`ambiguous many ${[ids[0]!, ids[total - 1]!].sort().join(",")}`);
    });
  }
});
