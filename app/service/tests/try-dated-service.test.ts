import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { siteDateTime } from "../src/agents/tools/clock.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";

// scripts/try-dated.mjs puts the request of a reply in a chat of several days together itself, out of the service's own functions. What it
// measures is worth something only while that is what the service sends.
interface Talk { id: string; place: "own" | "group"; talk: Array<[number, string, string]> }
const bench = await import(new URL("../scripts/try-dated.mjs", import.meta.url).href);
const talk = (id: string) => (bench.loadTalks("tuning") as Talk[]).find((t) => t.id === id)!;
const gateway = scriptedGateway();
const { app, db } = useApp({ env: SITE_ENV, models: gateway, agentWorker: false, tools: true });

const ZONE = "Asia/Shanghai";
let n = 0;
const person = async (name: string): Promise<Actor> => {
  const who = await signUp(app, `datedbench${++n}`);
  await db.query("update principals set display_name = $2 where id = $1", [who.id, name]);
  await db.query("insert into accounts (principal_id, time_zone) values ($1, $2) on conflict (principal_id) do update set time_zone = excluded.time_zone", [who.id, ZONE]);
  return who;
};

/** The talk as it was held, each line on its day: what the model is sent for the answer to the last. */
async function held(t: Talk): Promise<unknown> {
  const owner = await person("阿青");
  const people = new Map([["阿青", owner]]);
  for (const [, who] of t.talk) if (who !== "小满" && !people.has(who)) people.set(who, await person(who));
  const agent = await mustCreateAgent(app, owner, { handle: `datedbench${++n}q`, name: "小满", model: { source: "site", id: "fast" }, persona: "简短。" });
  let chat = agent.conversationId as string;
  if (t.place === "own") expect((await api(app, owner, "POST", `/api/conversations/${chat}/topic`, {})).status).toBeLessThan(300);
  else {
    chat = await group(app, owner, "周末小队", [...people.values()].filter((p) => p !== owner));
    expect((await api(app, owner, "POST", `/api/conversations/${chat}/members`, { principalId: agent.id })).status).toBe(201);
  }
  const noon = new Date(`${siteDateTime(new Date(), ZONE).date}T12:00:00+08:00`).getTime();
  for (const [i, [ago, who, text]] of t.talk.entries()) {
    if (who === "小满") {
      gateway.reply(text);
      expect(await app.agentWorker.runOnce()).toBe(true);
    } else {
      const called = text.startsWith("@小满 ") ? { mentions: [{ id: agent.id, start: 0, length: 3 }] } : {};
      expect((await api(app, people.get(who)!, "POST", `/api/conversations/${chat}/messages`, { text, clientTxn: randomUUID(), ...called })).status).toBe(201);
    }
    if (ago > 0) await db.query("update messages set created_at = $2 where conversation_id = $1 and seq = (select max(seq) from messages where conversation_id = $1)", [chat, new Date(noon - ago * 86_400_000 + i * 60_000)]);
  }
  gateway.reply("好。");
  expect(await app.agentWorker.runOnce()).toBe(true);
  const call = gateway.calls.at(-1)!;
  const mark = /暗记 ([a-z0-9]{6}) /.exec(call.system)?.[1];
  return JSON.parse(JSON.stringify(call.messages).replaceAll(mark ?? "\0", "MARK!!"));
}

it.each(["report-zh", "trip-zh"])("%s: the service sends what the bench sends, its lines and all", async (id) => {
  const t = talk(id);
  const sent = await held(t);
  const { messages, mark } = bench.turnOf(t, "dated");
  expect(sent).toEqual(JSON.parse(JSON.stringify(messages).replaceAll(mark ?? "\0", "MARK!!")));
  expect(JSON.stringify(sent).match(/系统记录，以下是/g)).toHaveLength(3);
  // Without them it is the same talk, and nothing else is gone.
  expect(JSON.stringify(bench.turnOf(t, "undated").messages)).toBe(JSON.stringify(messages).replace(/\{"type":"text","text":"[^"]*（系统记录，以下是[^"]*"\},/g, ""));
});
