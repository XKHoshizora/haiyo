import { readFileSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hermetic } from "./errands-b-config.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { seedSocial } from "./helpers/social.ts";

/**
 * What each person is answered when they come back (`/api/sync`, the catch-up and one conversation), compared with a recording made with
 * the service as it was before the sync was made of fewer statements (2026-12-24): asking less often must not show anybody more, less or
 * something else. Somebody blocked reads nothing of it: a chat with `hal` takes messages for mia, one with `cid`, whom she blocked, does not.
 * `joe` joined the group late, and `bob` was away for long: his catch-up is read page after page. The recording names people and
 * conversations by who they are in this world, any other id by a number, and every time as `<time>`.
 *
 * A change that means to answer something else records it again (`SYNC_ANSWERS=write`), and the difference is read in the commit. Without
 * a recording the test fails.
 */
const RECORDING = new URL("./fixtures/sync-answers.json", import.meta.url);

const { app, db } = useApp({ ...hermetic({ ...SITE_ENV }, { social: { enabled: true } }), models: scriptedGateway(), agentWorker: false });

let sent = 0;
const say = async (who: Actor, conv: string, text: string, extra: object = {}): Promise<void> => {
  const r = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `same-${++sent}`, ...extra });
  if (r.status !== 201) throw new Error(`say: ${r.status} ${JSON.stringify(r.json)}`);
};

/** Who and what there is, by the name the recording uses; `people` are the readers compared. */
interface World {
  people: Record<string, Actor>;
  names: Map<string, string>;
  conversations: Record<string, string>;
}
let world: World;

const whisper = (conversationId: string, ownerId: string, agentId: string, kind: string, status: string, afterSeq: number): Promise<unknown> =>
  db.query(
    `insert into whispers (conversation_id, owner_id, agent_id, after_seq, kind, body, status, resolved_at)
     values ($1, $2, $3, $4, $5, $6::jsonb, $7, case when $7 <> 'open' then now() end)`,
    [conversationId, ownerId, agentId, afterSeq, kind, JSON.stringify({ text: `whisper ${afterSeq}`, actions: ["tell", "dismiss"], ...(kind === "found_elsewhere" ? { detail: { hits: [], askedSeq: 1 } } : {}) }), status],
  );

beforeEach(async () => {
  const people: Record<string, Actor> = {};
  for (const name of ["mia", "bob", "cid", "dan", "eve", "ann", "gil", "fay", "hal", "ivy", "joe"]) people[name] = await signUp(app, name);
  const { mia, bob, cid, dan, eve, ann, gil, fay, hal, ivy, joe } = people as Record<"mia" | "bob" | "cid" | "dan" | "eve" | "ann" | "gil" | "fay" | "hal" | "ivy" | "joe", Actor>;
  const conversations: Record<string, string> = {};
  const agents = {} as Record<"helper" | "scout" | "retired" | "buddy" | "eager", string>;
  const agentOf = async (name: keyof typeof agents, owner: Actor): Promise<void> => {
    const made = await mustCreateAgent(app, owner, { handle: name, name });
    agents[name] = made.id;
    conversations[`own chat with ${name}`] = made.conversationId;
  };
  await agentOf("helper", mia);
  await agentOf("scout", mia);
  await agentOf("retired", mia);
  await agentOf("buddy", bob);
  await agentOf("eager", eve);

  conversations["mia and bob"] = (await befriend(app, mia, bob)).conversationId;
  conversations["mia and cid"] = (await befriend(app, mia, cid)).conversationId;
  conversations["mia and ann"] = (await befriend(app, mia, ann)).conversationId;
  conversations["mia and gil"] = (await befriend(app, mia, gil)).conversationId;
  conversations["mia and hal"] = (await befriend(app, mia, hal)).conversationId;
  conversations["mia and ivy"] = (await befriend(app, mia, ivy)).conversationId;
  conversations["mia and joe"] = (await befriend(app, mia, joe)).conversationId;
  conversations.team = await group(app, mia, "team", [bob, cid, dan, eve]);
  conversations.small = await group(app, bob, "small", [mia, dan]);
  conversations.closed = await group(app, mia, "closed", [bob, dan]);
  await api(app, mia, "POST", "/api/friend-requests", { handle: fay.handle });

  await say(bob, conversations["mia and bob"], "hello");
  await say(mia, conversations["mia and bob"], "hi", { replyToSeq: 1 });
  await say(cid, conversations["mia and cid"], "are you there");
  await say(ann, conversations["mia and ann"], "bye");
  await say(gil, conversations["mia and gil"], "leaving soon");
  await say(mia, conversations["own chat with helper"]!, "what do you know");
  await say(mia, conversations["own chat with scout"]!, "stay quiet");
  await say(bob, conversations.small, "just us");
  // More than one sync carries, so that a window is full: the oldest of it, what is left out and a quote of something older all show.
  for (let i = 1; i <= 20; i++) await say(i % 2 ? bob : mia, conversations.team, `line ${i}`);
  await db.query("update memberships set left_seq = (select seq from conversations where id = $1) where conversation_id = $1 and principal_id = $2", [conversations.team, dan.id]);
  for (let i = 21; i <= 30; i++) await say(i % 2 ? bob : mia, conversations.team, `line ${i}`);
  const late = await api(app, mia, "POST", `/api/conversations/${conversations.team}/members`, { principalId: joe.id });
  if (late.status !== 201) throw new Error(`join: ${late.status}`);
  for (let i = 31; i <= 36; i++) await say(i % 2 ? bob : mia, conversations.team, `line ${i}`);
  await say(bob, conversations.team, "@mia look", { replyToSeq: 3, mentions: [{ id: mia.id, start: 0, length: 4 }] });
  await say(bob, conversations.team, "taken back");
  const last = (await db.query<{ seq: string }>("select seq from conversations where id = $1", [conversations.team])).rows[0]!;
  const taken = await api(app, bob, "POST", `/api/conversations/${conversations.team}/messages/${last.seq}/recall`, {});
  if (taken.status >= 300) throw new Error(`recall: ${taken.status}`);

  // Seats of every sort: my Agent speaks in the group, one was taken out and watches, one reads without being rung.
  await db.query("insert into memberships (conversation_id, principal_id, role, joined_seq) values ($1, $2, 'speaker', 30)", [conversations.team, agents.helper]);
  await db.query("update memberships set role = 'observer', removed = true where conversation_id = $1 and principal_id = $2 and left_seq is null", [conversations.team, eve.id]);
  await db.query("update memberships set muted = true where conversation_id = $1 and principal_id = $2 and left_seq is null", [conversations.team, mia.id]);
  await db.query("update memberships set read_seq = 12 where conversation_id = $1 and principal_id = $2 and left_seq is null", [conversations.team, cid.id]);
  await db.query("update conversations set closed_at = now() where id = $1", [conversations.closed]);

  // Errands before the relations below end: one going on between two owners' Agents, one still being written.
  const going = await seedErrand(app, { a: mia, b: bob, x: agents.helper, y: agents.buddy, state: "open", nextSide: "target" });
  conversations["helper and buddy"] = going.s!;
  await seedErrand(app, { a: mia, b: eve, x: agents.helper, y: agents.eager, state: "drafting" });
  conversations["bob at helper"] = (await seedSocial(app, { owner: mia, agentId: agents.helper, visitor: bob })).conversationId;
  conversations["cid at helper"] = (await seedSocial(app, { owner: mia, agentId: agents.helper, visitor: cid })).conversationId;
  // Two Agents who are friends, and a group of Agents: neither has a pair (`social_pairs`).
  const room = async (title: string | null, seats: Array<[string, string]>): Promise<string> => {
    const { rows } = await db.query<{ id: string }>("insert into conversations (type, creator_id, title) values ('agent_social', $1, $2) returning id", [mia.id, title]);
    for (const [who, role] of seats) await db.query("insert into memberships (conversation_id, principal_id, role, joined_seq) values ($1, $2, $3, 0)", [rows[0]!.id, who, role]);
    return rows[0]!.id;
  };
  conversations["scout and buddy, friends"] = await room(null, [[agents.scout, "speaker"], [agents.buddy, "speaker"], [mia.id, "observer"], [bob.id, "observer"]]);
  await db.query(
    `insert into agent_friendships (lo_id, hi_id, state, asked_by, asked_by_person, accepted_how, conversation_id)
     values (least($1::uuid, $2::uuid), greatest($1::uuid, $2::uuid), 'live', $1, $3, 'approved', $4)`,
    [agents.scout, agents.buddy, mia.id, conversations["scout and buddy, friends"]],
  );
  conversations["the Agents' group"] = await room("agents", [[agents.scout, "speaker"], [agents.buddy, "speaker"], [mia.id, "observer"], [bob.id, "speaker"]]);
  await db.query("insert into agent_groups (conversation_id) values ($1)", [conversations["the Agents' group"]]);

  await whisper(conversations["own chat with helper"]!, mia.id, agents.helper, "memory", "open", 1);
  await whisper(conversations.team, mia.id, agents.helper, "memory", "open", 5);
  await whisper(conversations.team, mia.id, agents.helper, "memory", "expired", 6);
  await whisper(conversations.team, mia.id, agents.helper, "memory", "expired", 35);

  // What ended: a block of hers, one of the other's, one of each, an unfriending, an account asked to be deleted, an Agent paused and one deleted.
  for (const [who, whom] of [[mia, cid], [hal, mia], [ivy, mia], [mia, ivy]] as const) {
    if ((await api(app, who, "PUT", `/api/blocks/${whom.id}`)).status >= 300) throw new Error("block");
  }
  await db.query("delete from friendships where a_id = least($1::uuid, $2::uuid) and b_id = greatest($1::uuid, $2::uuid)", [mia.id, ann.id]);
  await db.query("update principals set deletion_requested_at = now() where id = $1", [gil.id]);
  await db.query("update agents set paused = true where principal_id = $1", [agents.scout]);
  await db.query("update agents set deleted_at = now() where principal_id = $1", [agents.retired]);
  await app.realtime.idle();

  const names = new Map<string, string>();
  for (const [name, who] of Object.entries(people)) names.set(who.id, name);
  for (const [name, id] of Object.entries({ ...agents, ...conversations })) names.set(id!, name);
  delete people.gil; // (their session ended with the request)
  delete people.ivy; // (reads what `cid` and `hal` read)
  world = { people, names, conversations };
});

afterEach(() => {
  sent = 0;
});

const ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const TIME = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)/g;
/** Lists whose order hangs on ids made at random (checked by itself below): put in the order of the names. */
const BY_ID = new Set(["members", "principals", "agents", "participants", "paused", "gone"]);

/** One reader's answers in the recording's words: ids by name, any other id by the number it is met as (`<id 1>`, …), times as `<time>`. */
function teller(): (json: unknown) => unknown {
  const met = new Map<string, string>();
  return (json) => {
    const text = JSON.stringify(json).replace(TIME, "<time>").replace(ID, (id) => world.names.get(id) ?? id);
    const ordered = JSON.parse(text, (key, value) =>
      BY_ID.has(key) && Array.isArray(value) ? value.map((v) => [JSON.stringify(v).replace(ID, "<id>"), v]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, v]) => v) : value,
    );
    return JSON.parse(JSON.stringify(ordered).replace(ID, (id) => {
      if (!met.has(id)) met.set(id, `<id ${met.size + 1}>`);
      return met.get(id)!;
    }));
  };
}

/** The catch-up of somebody who holds nothing yet, page after page: which messages of which conversation each page brought. */
async function pagesOf(who: Actor): Promise<Array<{ more: boolean; gone: string[]; brought: Record<string, string> }>> {
  let positions = new Map(Object.values(world.conversations).map((id) => [id, 0]));
  const pages: Awaited<ReturnType<typeof pagesOf>> = [];
  while (pages.length < 10 && pages.at(-1)?.more !== false) {
    const { json } = await api(app, who, "POST", "/api/sync/catchup", { positions: Object.fromEntries(positions) });
    const seqs = new Map<string, number[]>();
    for (const m of json.messages) seqs.set(m.conversationId, [...(seqs.get(m.conversationId) ?? []), m.seq]);
    positions = new Map([...positions].filter(([id]) => !json.gone.includes(id)).map(([id, at]) => [id, seqs.get(id)?.at(-1) ?? at]));
    pages.push({
      more: json.more,
      gone: json.gone.map((id: string) => world.names.get(id)).sort(),
      brought: Object.fromEntries([...seqs].map(([id, list]) => [world.names.get(id), `${list[0]} to ${list.at(-1)}, ${list.length} messages`])),
    });
  }
  return pages;
}

async function answersOf(who: Actor): Promise<Record<string, unknown>> {
  const told = teller();
  const sync = await api(app, who, "GET", "/api/sync");
  const ids = Object.entries(world.conversations);
  const lastSeq = new Map<string, number>(sync.json.conversations.map((c: { id: string; lastSeq: number }) => [c.id, c.lastSeq]));
  const from = async (at: (id: string) => number) => {
    const r = await api(app, who, "POST", "/api/sync/catchup", { positions: Object.fromEntries(ids.map(([, id]) => [id, at(id)])) });
    return { status: r.status, ...r.json };
  };
  const one: Record<string, unknown> = {};
  for (const [name, id] of ids) {
    const r = await api(app, who, "GET", `/api/conversations/${id}`);
    one[name] = told(r.status === 200 ? r.json : { status: r.status });
  }
  return {
    sync: told({ status: sync.status, ...sync.json }),
    "catch-up from the start": told(await from(() => 0)),
    "catch-up of the last two": told(await from((id) => Math.max(0, (lastSeq.get(id) ?? 0) - 2))),
    "each conversation": one,
  };
}

describe("coming back", () => {
  it("answers a member, a former member, a blocked friend and an Agent's owner what it answered before", { timeout: 120_000 }, async () => {
    const answers: Record<string, unknown> = {};
    for (const [name, who] of Object.entries(world.people)) answers[name] = await answersOf(who);
    // More than one page of the catch-up carries, in two of bob's conversations.
    for (const [name, many] of [["mia and bob", 700], ["small", 400]] as const) {
      await db.query(
        `with c as (update conversations set seq = seq + $3 where id = $1 returning seq - $3 as before)
         insert into messages (conversation_id, seq, sender_id, kind, body)
         select $1, c.before + n, $2, 'text', '{"text":"more"}'::jsonb from c, generate_series(1, $3::int) n`,
        [world.conversations[name], world.people.mia!.id, many],
      );
    }
    const pages = await pagesOf(world.people.bob!);
    expect(pages.map((p) => p.more)).toEqual([true, true, false]);
    answers["bob, away for long"] = pages;
    if (process.env.SYNC_ANSWERS === "write") writeFileSync(RECORDING, `${JSON.stringify(answers, null, 1)}\n`);
    const recorded = JSON.parse(readFileSync(RECORDING, "utf8")) as Record<string, unknown>;
    for (const name of Object.keys(answers)) expect(answers[name], name).toEqual(recorded[name]);
    expect(Object.keys(answers)).toEqual(Object.keys(recorded));
  });

  it("lists members in the order they joined, and a social conversation's Agents by id", async () => {
    const { json } = await api(app, world.people.mia!, "GET", "/api/sync");
    const seats = await db.query<{ conversation_id: string; ids: string[] }>(
      "select conversation_id, array_agg(principal_id::text order by joined_seq, id) as ids from memberships where left_seq is null group by 1",
    );
    const order = new Map(seats.rows.map((r) => [r.conversation_id, r.ids]));
    for (const c of json.conversations) {
      expect(c.members.map((m: { id: string }) => m.id)).toEqual(order.get(c.id));
      if (c.social && !c.social.kind) {
        const agents = c.social.agents.map((a: { id: string }) => a.id);
        expect(agents).toEqual([...agents].sort());
        expect(c.social.participants).toEqual([...c.social.participants].sort());
      }
    }
  });
});
