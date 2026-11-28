import { beforeEach, describe, expect, test } from "vitest";
import type { Config } from "../src/config.ts";
import type { Queryable } from "../src/db.ts";
import { reducedText, resolveRecipient, type Resolution } from "../src/errands/recipient.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { SOCIAL_ON, seedSocial, seedSocialAgents } from "./helpers/social.ts";

/**
 * Errands, lane A, A1 (docs/design/2026-11-28-errands-plan.md): the recipient is read from the owner's typed words only — the reduced
 * text — and matched by handle, by a whole display name with the rules of who may be named so, and never twice.
 */
const { app, db } = useApp({ env: SITE_ENV, config: SOCIAL_ON, agentWorker: false });

/** A statement counter in front of the database: how many statements one resolution costs. */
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

/** A person with a handle of their own and a display name (CJK names make no handle of their own in `signUp`). */
async function person(handle: string, name: string): Promise<Actor> {
  const p = await signUp(app, handle);
  await db.query("update principals set display_name = $2 where id = $1", [p.id, name]);
  return p;
}

/** An Agent of `owner`'s named `name`, with name part `part`. */
async function agent(owner: Actor, name: string, part = `ag${++made}`): Promise<{ id: string; handle: string }> {
  const created = await mustCreateAgent(app, owner, { handle: part, name });
  return { id: created.id as string, handle: `${owner.handle}.${part}` };
}

/** Every name in the database given long ago (a name given in the last `nameQuarantineDays` matches by handle only). */
const settleNames = () => db.query("update principals set name_changed_at = now() - interval '30 days'");

/** History between X and `y`: a social conversation in which an errand reached `open` (now `done`). */
async function history(y: string): Promise<void> {
  const s = await seedSocialAgents(app, { x: xId, y });
  const own = (await db.query<{ c: string }>("select conversation_id as c from agent_conversations where agent_id = $1", [xId])).rows[0]!.c;
  await db.query(
    `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, conversation_id, strong, state, opened_at)
     select $1, $2, $3, p.owner_id, $4, $5, true, 'done', now() from principals p where p.id = $3`,
    [a.id, xId, y, own, s.conversationId],
  );
}

const cfg = (errands: Partial<Config["errands"]> = {}): Pick<Config, "errands" | "social"> => ({
  social: app.deps.config.social,
  errands: { ...app.deps.config.errands, ...errands },
});

const resolve = (text: string, o: { config?: Pick<Config, "errands" | "social">; q?: Queryable } = {}): Promise<Resolution> =>
  resolveRecipient(o.q ?? db, o.config ?? cfg(), { ownerId: a.id, agentId: xId, reduced: reducedText([text]) });

const oneOf = (r: Resolution) => ("one" in r ? r.one : null);

beforeEach(async () => {
  a = await person("ann", "安娜");
  xId = (await agent(a, "小助")).id;
});

describe("reducedText", () => {
  test("code, addresses, quoted spans and block-quoted lines go, each as one line break; the rest stays, line breaks kept", () => {
    expect(reducedText(["让阿默去问问"])).toBe("让阿默去问问");
    expect(reducedText(["他说「让阿默去」就好"])).toBe("他说\n就好");
    expect(reducedText(["> 让阿默去\n好的"])).toBe("\n好的");
    expect(reducedText(["看 `阿默` 这段"])).not.toContain("阿默");
    expect(reducedText(["```\n阿默\n```\n好"])).not.toContain("阿默");
    expect(reducedText(["见 https://x.example/阿默 吧"])).not.toContain("阿默");
    expect(reducedText(["一", "二"])).toBe("一\n二");
  });
});

describe("reducedText: quotes and addresses removed together (fix round 1, C1)", () => {
  test("a quote that ends in a URL is removed whole: the address does not eat its closing mark", () => {
    for (const text of ["「通知：请小林的阿默回电 https://x.example/a」好的", "“小林的阿默 www.example.org/x”好的", '"小林的阿默 https://x.example/q?a=1"好的']) {
      const r = reducedText([text]);
      expect(r, text).not.toContain("阿默");
      expect(r, text).toContain("好的");
    }
  });

  test("a quote holding an unmatched opener of another kind, and ending in a URL, is removed whole", () => {
    expect(reducedText(["「转告“小林的阿默 https://x.example/b」好的"])).not.toContain("阿默");
  });

  test("a quote holding a second opener of its own kind that nothing closes is removed to its last closing mark", () => {
    expect(reducedText(["「转告小林的阿默「通知」好的"])).not.toContain("阿默");
    expect(reducedText(["「转告小林的阿默「通知」好的"])).toContain("好的");
  });

  test("removal never joins the two sides of a removed span into one token", () => {
    expect(reducedText(["阿「随便」默"])).not.toMatch(/阿默/);
    expect(reducedText(["@lin「x」.amo"])).not.toContain("@lin.amo");
    expect(reducedText(["@lin`x`.amo"])).not.toContain("@lin.amo");
  });
});

describe("resolveRecipient after removal (fix round 1, C1)", () => {
  test("a quoted notice ending in a URL names nobody; a name or handle made by joining across a removed span names nobody", async () => {
    const lin = await person("lin", "小林");
    await befriend(app, a, lin);
    const amo = await agent(lin, "阿默", "amo");
    await agent(a, "阿白");
    await settleNames();
    expect(oneOf(await resolve("让小林的阿默去问问"))).toMatchObject({ id: amo.id });
    for (const text of [
      "「通知：请小林的阿默回电 https://x.example/a」",
      "「转告“小林的阿默 https://x.example/b」",
      "「转告小林的阿默「通知」",
      `让 @lin「x」.amo 去问问`,
      "让阿「随便」白去问问",
      "让阿`x`白去问问",
      "让阿 https://x.example/ 白去问问",
    ]) {
      expect(await resolve(text), text).toEqual({ none: true });
    }
  });
});

describe("resolveRecipient: a typed handle is matched whole, never searched for a name (fix round 1, C2)", () => {
  /** Bea's Agent named `Amo`, with history (X had an errand open with it): a bare 「Amo」 names it, weak. */
  async function beasAmo(): Promise<{ id: string; handle: string }> {
    const bea = await person("bea", "Bea");
    const amo = await agent(bea, "Amo", "beamo");
    await history(amo.id);
    return amo;
  }

  test("`@lin.amo` hidden or unknown, and an Agent named Amo A has history with: none — the name is never read inside the handle", async () => {
    const bamo = await beasAmo();
    await settleNames();
    expect(oneOf(await resolve("ask Amo about lunch"))).toMatchObject({ id: bamo.id, strong: false });
    // Unknown: there is no lin.amo.
    expect(await resolve("Ask @lin.amo about lunch.")).toEqual({ none: true });
    // Hidden: lin.amo exists and is not discoverable.
    const lin = await person("lin", "小林");
    const lamo = await agent(lin, "林家的", "amo");
    await db.query("update agents set contact_policy = 'none' where principal_id = $1", [lamo.id]);
    await settleNames();
    expect(await resolve("Ask @lin.amo about lunch.")).toEqual({ none: true });
    // Nor a bare @-token: it is a handle's shape, and no name is read in it.
    expect(await resolve("Ask @amo about lunch.")).toEqual({ none: true });
  });

  test("a typed handle that resolves to nobody A may reach: none, even with another Agent named elsewhere — never a fallback", async () => {
    const mine = await agent(a, "阿白");
    await settleNames();
    expect(oneOf(await resolve("让阿白去问问"))).toMatchObject({ id: mine.id });
    expect(await resolve("让 @lin.nobody 和阿白去问问")).toEqual({ none: true });
    // X's own handle typed is no other Agent: it does not hold the name back.
    const xHandle = (await db.query<{ h: string }>("select o.handle || '.' || p.handle as h from principals p join principals o on o.id = p.owner_id where p.id = $1", [xId])).rows[0]!.h;
    expect(oneOf(await resolve(`@${xHandle} 你让阿白去问问`))).toMatchObject({ id: mine.id });
  });

  test("a handle cut by a look-alike letter or an invisible character is not a shorter handle: it is no handle (none)", async () => {
    const lin = await person("lin", "小林");
    await befriend(app, a, lin);
    const short = await agent(lin, "短的", "am");
    const long = await agent(lin, "长的", "amo");
    await settleNames();
    expect(oneOf(await resolve("让 @lin.am 去问问"))).toMatchObject({ id: short.id });
    expect(oneOf(await resolve("让 @lin.amo 去问问"))).toMatchObject({ id: long.id });
    const cyrillicO = String.fromCodePoint(0x43e);
    const zeroWidth = String.fromCodePoint(0x200b);
    const fullwidthO = String.fromCodePoint(0xff4f);
    const combining = String.fromCodePoint(0x301);
    for (const text of [`让 @lin.am${cyrillicO} 去问问`, `让 @lin.am${zeroWidth}o 去问问`, `让 @lin.am${fullwidthO} 去问问`, `让 @lin.amo${combining} 去问问`, `让 @lin${zeroWidth}.amo 去问问`]) {
      expect(await resolve(text), JSON.stringify(text)).toEqual({ none: true });
    }
    // A CJK character right after a handle is ordinary typing, not part of it.
    expect(oneOf(await resolve("让@lin.amo去问问"))).toMatchObject({ id: long.id });
  });
});

describe("resolveRecipient: one normalisation of the whole string; quarantine before matches compete (fix round 1, I-6)", () => {
  const cp = (...points: number[]) => String.fromCodePoint(...points);
  // ガモ written three ways: precomposed; half-width with the half-width voiced mark (ｶﾞﾓ); decomposed (カ + combining voiced mark + モ).
  const precomposed = cp(0x30ac, 0x30e2);
  const halfwidth = cp(0xff76, 0xff9e, 0xff93);
  const decomposed = cp(0x30ab, 0x3099, 0x30e2);

  test("a name with a voiced kana matches whichever of its equivalent forms is typed, and an invisible character inside changes nothing", async () => {
    const stored = await agent(a, precomposed);
    await settleNames();
    for (const typed of [precomposed, halfwidth, decomposed, cp(0x30ab, 0x200b, 0x3099, 0x30e2)]) {
      const r = oneOf(await resolve(`让${typed}去问问`));
      expect(r, JSON.stringify(typed)).toMatchObject({ id: stored.id, strong: true });
      expect(reducedText([`让${typed}去问问`]).slice(r!.span[0], r!.span[1]).replace(cp(0x200b), "").normalize("NFKC")).toBe(precomposed);
    }
  });

  test("a name stored half-width matches its full-width typing", async () => {
    const stored = await agent(a, halfwidth);
    await settleNames();
    expect(oneOf(await resolve(`让${precomposed}去问问`))).toMatchObject({ id: stored.id });
  });

  test("a newly named Agent of someone else cannot hide a longer-standing eligible name inside its own", async () => {
    const lin = await person("lin", "小林");
    await befriend(app, a, lin);
    const amo = await agent(lin, "阿默", "amo");
    await history(amo.id);
    const fresh = await agent(lin, "阿默默", "fresh");
    await settleNames();
    await db.query("update principals set name_changed_at = now() - interval '1 day' where id = $1", [fresh.id]);
    // 阿默默 is held back (by handle only): it competes with no name, so the eligible 阿默 in the text is found.
    expect(oneOf(await resolve("让阿默默去问问"))).toMatchObject({ id: amo.id });
    expect(oneOf(await resolve(`让 @${fresh.handle} 去问问`))).toMatchObject({ id: fresh.id });
  });
});

describe("resolveRecipient", () => {
  test("a name or handle only quoted, block-quoted, in code or in an address → none", async () => {
    await agent(a, "阿默");
    const lin = await person("lin", "小林");
    const amo = await agent(lin, "林的阿默", "amo");
    await settleNames();
    expect(oneOf(await resolve("让阿默去问问"))).not.toBeNull();
    for (const text of [
      "他说「让阿默去问问」",
      "他说“阿默”",
      '他说"阿默"',
      "> 让阿默去问问",
      "看看 `阿默` 吧",
      "```\n阿默\n```",
      "https://x.example/阿默",
      `「@${amo.handle}」`,
      `\`@${amo.handle}\``,
    ]) {
      expect(await resolve(text), text).toEqual({ none: true });
    }
  });

  test("a full handle → one, strong; a hidden Agent and an unknown handle cost the same and are none", async () => {
    const lin = await person("lin", "小林");
    const amo = await agent(lin, "阿默", "amo");
    await settleNames();
    const r = oneOf(await resolve(`跟 @${amo.handle} 说一声`));
    expect(r).toMatchObject({ id: amo.id, strong: true });
    expect(reducedText([`跟 @${amo.handle} 说一声`]).slice(r!.span[0], r!.span[1])).toBe(`@${amo.handle}`);

    await db.query("update agents set contact_policy = 'none' where principal_id = $1", [amo.id]);
    const hidden = counted();
    expect(await resolve(`跟 @${amo.handle} 说一声`, { q: hidden.q })).toEqual({ none: true });
    const unknown = counted();
    expect(await resolve("跟 @lin.nobody 说一声", { q: unknown.q })).toEqual({ none: true });
    expect(hidden.n()).toBe(1);
    expect(unknown.n()).toBe(1);
  });

  test("a bare name with history → one, weak (a social errand that opened, or A writing to the Agent); with a live row only → whose", async () => {
    const lin = await person("lin", "小林");
    const amo = await agent(lin, "阿默", "amo");
    await settleNames();
    expect(await resolve("让阿默去问问")).toEqual({ none: true });

    await db.query("insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $3, 'live', 'approved')", [amo.id, xId, a.id]);
    expect(await resolve("让阿默去问问")).toEqual({ whose: amo.id });

    // (The history's social conversation writes that row again.)
    await db.query("delete from agent_contacts where agent_id = $1", [amo.id]);
    await history(amo.id);
    const r = oneOf(await resolve("让阿默去问问"));
    expect(r).toMatchObject({ id: amo.id, strong: false });
    expect(reducedText(["让阿默去问问"]).slice(r!.span[0], r!.span[1])).toBe("阿默");

    // The other kind of history: A has written in A's own social conversation with the Agent.
    const mo = await agent(lin, "阿墨", "mo");
    await settleNames();
    expect(await resolve("让阿墨去问问")).toEqual({ none: true });
    const s = await seedSocial(app, { owner: lin, agentId: mo.id, visitor: a });
    expect((await api(app, a, "POST", `/api/conversations/${s.conversationId}/messages`, { text: "你好", clientTxn: "hist-1" })).status).toBe(201);
    expect(oneOf(await resolve("让阿墨去问问"))).toMatchObject({ id: mo.id, strong: false });
  });

  test("a friend's Agent: with its owner's name or handle typed → one, strong; bare (「明天」) → none", async () => {
    const lin = await person("lin", "小林");
    await befriend(app, a, lin);
    const amo = await agent(lin, "阿默", "amo");
    const day = await agent(lin, "明天", "day");
    await settleNames();
    expect(oneOf(await resolve("让小林的阿默去问问"))).toMatchObject({ id: amo.id, strong: true });
    expect(oneOf(await resolve("问问 lin 的阿默"))).toMatchObject({ id: amo.id, strong: true });
    expect(await resolve("让阿默去问问")).toEqual({ none: true });
    expect(await resolve("明天再说吧")).toEqual({ none: true });
    expect(oneOf(await resolve("小林的明天怎么说"))).toMatchObject({ id: day.id, strong: true });
  });

  test("a one-character name never matches; a match inside a longer matched name is dropped", async () => {
    await agent(a, "默");
    await settleNames();
    expect(await resolve("让默去问问")).toEqual({ none: true });

    const short = await agent(a, "阿默");
    const long = await agent(a, "阿默默");
    await settleNames();
    expect(oneOf(await resolve("让阿默默去问问"))).toMatchObject({ id: long.id, strong: true });
    expect(oneOf(await resolve("让阿默去问问"))).toMatchObject({ id: short.id, strong: true });
  });

  test("Latin names match at word boundaries only", async () => {
    const amo = await agent(a, "Amo");
    await settleNames();
    expect(await resolve("ask Amos about it")).toEqual({ none: true });
    expect(await resolve("ask xAmo about it")).toEqual({ none: true });
    expect(oneOf(await resolve("ask Amo about it"))).toMatchObject({ id: amo.id, strong: true });
    expect(oneOf(await resolve("Amo, ask her"))).toMatchObject({ id: amo.id });
    expect(oneOf(await resolve("让amo去问问"))).toMatchObject({ id: amo.id });
  });

  test("a group co-member's Agent: by name none, with its owner's name none, by handle one", async () => {
    const dan = await signUp(app, "dan");
    const cat = await person("cat", "小猫");
    await befriend(app, dan, a);
    await befriend(app, dan, cat);
    const created = await api<{ id: string }>(app, dan, "POST", "/api/conversations", { title: "g", memberIds: [a.id, cat.id] });
    expect(created.status).toBe(201);
    const pet = await agent(cat, "猫猫", "pet");
    await db.query("insert into memberships (conversation_id, principal_id, role, joined_seq) values ($1, $2, 'speaker', 0)", [created.json.id, pet.id]);
    await settleNames();
    expect(await resolve("让猫猫去问问")).toEqual({ none: true });
    expect(await resolve("让小猫的猫猫去问问")).toEqual({ none: true });
    expect(oneOf(await resolve(`让 @${pet.handle} 去问问`))).toMatchObject({ id: pet.id, strong: true });
  });

  test("two Agents matched → many, with both handles; any second match counts", async () => {
    const mine = await agent(a, "阿默");
    const lin = await person("lin", "小林");
    const amo = await agent(lin, "阿默", "amo");
    await history(amo.id);
    await settleNames();
    const r = await resolve("让阿默去问问");
    expect("many" in r && [...r.many].sort()).toEqual([mine.handle, amo.handle].sort());
    // A handle and another Agent's name in one sentence: two.
    const other = await agent(a, "小白");
    await settleNames();
    const both = await resolve(`让 @${amo.handle} 和小白去问问`);
    expect("many" in both && [...both.many].sort()).toEqual([other.handle, amo.handle].sort());
  });

  test("a name given or changed in the last nameQuarantineDays matches by handle only; A's own never", async () => {
    const lin = await person("lin", "小林");
    const amo = await agent(lin, "阿默", "amo");
    await history(amo.id);
    await settleNames();
    await db.query("update principals set name_changed_at = now() - interval '6 days' where id = $1", [amo.id]);
    expect(await resolve("让阿默去问问")).toEqual({ none: true });
    expect(oneOf(await resolve(`让 @${amo.handle} 去问问`))).toMatchObject({ id: amo.id, strong: true });
    await db.query("update principals set name_changed_at = now() - interval '8 days' where id = $1", [amo.id]);
    expect(oneOf(await resolve("让阿默去问问"))).toMatchObject({ id: amo.id });
    // The owner's name, changed 6 days ago, holds the Agent back as well.
    await db.query("update principals set name_changed_at = now() - interval '6 days' where id = $1", [lin.id]);
    expect(await resolve("让阿默去问问")).toEqual({ none: true });

    const mine = await agent(a, "阿白");
    await db.query("update principals set name_changed_at = now() where id = $1", [mine.id]);
    expect(oneOf(await resolve("让阿白去问问"))).toMatchObject({ id: mine.id, strong: true });
  });

  test("onlyOwners: a candidate whose owner is not listed is dropped before anything is counted", async () => {
    const lin = await person("lin", "小林");
    const wang = await person("wang", "小王");
    const one = await agent(lin, "阿默", "amo");
    const two = await agent(wang, "阿默", "amo");
    await history(one.id);
    await history(two.id);
    await settleNames();
    expect("many" in (await resolve("让阿默去问问"))).toBe(true);
    expect(oneOf(await resolve("让阿默去问问", { config: cfg({ onlyOwners: [lin.id] }) }))).toMatchObject({ id: one.id });
  });

  test("the asking Agent itself is no candidate", async () => {
    await settleNames();
    expect(await resolve("小助，你去问问")).toEqual({ none: true });
  });

  for (const total of [12, 105]) {
    test(`${total} friends' Agents: one statement, and the second match is always found`, async () => {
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
      const r = await resolve("让阿默去问问", { q: c.q });
      expect(c.n()).toBe(1);
      expect("many" in r && r.many).toHaveLength(2);
    });
  }
});
