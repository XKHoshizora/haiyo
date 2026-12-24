import { describe, expect, it } from "vitest";
import { candidates, whomItCalls, type Candidate } from "../src/agents/friends/group-decision.ts";
import { mentionsAtSend } from "../src/agents/mentions.ts";
import { sayWhich } from "../src/agents/names.ts";
import { sameNamed } from "../src/agents/runtime/prompt.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * `名字（@账号）` is how a model is told which of two is meant (runtime/prompt.ts `callName`), so models write it, and people who read it do
 * too. Wherever a line is read for whom it calls (agents/mentions.ts `labelled`), it is one mention of that one account: with an `@` before
 * the name it calls that account and nobody else; without one it calls nobody by itself, and where a plain name may address somebody (a
 * group of Agents) it addresses that account and never the other one of the name.
 */
const gateway = scriptedGateway();
const { app, db } = useApp({ env: SITE_ENV, models: gateway, agentWorker: false });
const FAST = { source: "site", id: "fast" } as const;

/** Every way the name and the account are written as one: brackets and `@` of either width, a space before the bracket, bold in part or whole. */
const PLAIN: Array<[string, (name: string, handle: string) => string]> = [
  ["as it is shown", (n, h) => `${n}（@${h}）`], ["ASCII brackets", (n, h) => `${n}(@${h})`], ["a space before the bracket", (n, h) => `${n} (@${h})`],
  ["the @ an external Agent is shown", (n, h) => `${n}（＠${h}）`], ["the name in bold", (n, h) => `**${n}**（@${h}）`], ["the name in bold and a space", (n, h) => `**${n}** （@${h}）`],
  ["all of it in bold", (n, h) => `**${n}（@${h}）**`],
];
const CALLS: typeof PLAIN = [
  ...PLAIN.map(([way, form]): (typeof PLAIN)[number] => [way, (n, h) => `@${form(n, h)}`]),
  ["the @ inside the bold", (n, h) => `**@${n}**（@${h}）`], ["all of it in bold, the @ too", (n, h) => `**@${n}（@${h}）**`],
  ["both @ as an external Agent is shown them", (n, h) => `＠${n}（＠${h}）`],
];

describe("in a line that is sent or posted", () => {
  /**
   * 「Alex」 three times over: an Agent `lin….blue` called so, another person's Agent called so too, and a person whose handle is `alex…`, whom
   * a typed `@Alex…` alone means. And 「Mia」, whose handle is longer than her name, beside the person whose handle it is.
   */
  async function room() {
    const lin = await signUp(app, "lin"), alex = await signUp(app, "alex"), miaLin = await signUp(app, "mia_lin"), mia = await signUp(app, "mia");
    const conv = await group(app, lin, "读书会", [alex, miaLin, mia]);
    await db.query("update principals set display_name = 'Mia' where id = $1", [miaLin.id]);
    await db.query("update principals set display_name = '小米' where id = $1", [mia.id]);
    await db.query("update principals set display_name = '阿力' where id = $1", [alex.id]);
    const agent = async (owner: Actor, handle: string) => {
      const made = await mustCreateAgent(app, owner, { handle, name: "Alex", model: FAST, persona: "你说话简短。" });
      expect((await api(app, owner, "POST", `/api/conversations/${conv}/members`, { principalId: made.id })).status).toBe(201);
      return { id: made.id as string, handle: made.handle as string };
    };
    return { lin, alex, miaLin, mia, conv, blue: await agent(lin, "blue"), green: await agent(alex, "green") };
  }
  const read = async (conv: string, text: string, picked: Array<{ id: string; start: number; length: number }> = []) => {
    const { mentions, asksAgent } = await mentionsAtSend(db, { id: conv, type: "group" }, text, picked);
    return { ids: (mentions ?? []).map((m) => m.id), said: (mentions ?? []).map((m) => text.slice(m.start, m.start + m.length)), asksAgent };
  };

  it("with an @ before the name it calls that account and nobody else; without one, nobody", async () => {
    const r = await room();
    // What each is without the account beside it: another one, whom the name must not call here.
    expect((await read(r.conv, "@alex 你说呢")).ids).toEqual([r.alex.id]);
    expect((await read(r.conv, "@mia 你说呢")).ids).toEqual([r.mia.id]);
    for (const [who, name] of [[r.blue, "Alex"], [r.green, "Alex"], [r.miaLin, "Mia"]] as const) {
      for (const [way, form] of CALLS) {
        const text = `你好，${form(name, who.handle)} 你说呢？`, got = await read(r.conv, text);
        expect(got.ids, way).toEqual([who.id]);
        // Its range is the account in the brackets, as a lone one is stored: it holds no bold mark, and says by itself which one is meant.
        expect(got.said[0]!.slice(1), way).toBe(who.handle);
      }
      for (const [way, form] of PLAIN) expect(await read(r.conv, `${form(name, who.handle)} 说得对，`), way).toEqual({ ids: [], said: [], asksAgent: false });
    }
    // Two in one line, one called and one only spoken of.
    expect((await read(r.conv, `@Alex（@${r.blue.handle}） 你觉得Alex（@${r.green.handle}）说得对吗？`)).ids).toEqual([r.blue.id]);
  });

  it("an account that is not in this conversation calls nobody here in its name's place, and an Agent of elsewhere was asked", async () => {
    const r = await room();
    const elsewhere = await mustCreateAgent(app, r.mia, { handle: "red", name: "Alex", model: FAST, persona: "你说话简短。" });
    const gone = await signUp(app, "zoe");
    await db.query("update principals set display_name = 'Alex' where id = $1", [gone.id]);
    expect(await read(r.conv, `@Alex（@${elsewhere.handle}） 你说呢`)).toEqual({ ids: [], said: [], asksAgent: true });
    expect(await read(r.conv, `Alex（@${elsewhere.handle}） 说过`)).toEqual({ ids: [], said: [], asksAgent: false });
    expect(await read(r.conv, `@Alex（@${gone.handle}） 你说呢`)).toEqual({ ids: [], said: [], asksAgent: false });
  });

  it("a lone @账号 works as before, in brackets too, and so does one after words that are not that account's name", async () => {
    const r = await room();
    for (const text of [`@${r.blue.handle} 你说呢`, `问问别人（@${r.blue.handle}）`, `（@${r.blue.handle}）`, `Alex：@${r.blue.handle}`, `Mia（@${r.blue.handle}）`, `Alex（见 @${r.blue.handle}）`]) {
      expect((await read(r.conv, text)).ids, text).toEqual([r.blue.id]);
    }
    expect((await read(r.conv, `@mia（@${r.blue.handle}）`)).ids).toEqual([r.mia.id, r.blue.id]);
    // The other width is no @ anybody typed to call: only beside the name, where it is how the name is written.
    expect((await read(r.conv, `＠${r.blue.handle} 你说呢`)).ids).toEqual([]);
    // Code and addresses are not read, with the name or without.
    for (const text of [`\`@Alex（@${r.blue.handle}）\``, `https://example.org/@Alex(@${r.blue.handle})`]) expect((await read(r.conv, text)).ids, text).toEqual([]);
    // (An address ends at a Chinese bracket, so who stands in one after it is called.)
    expect((await read(r.conv, `https://example.org/a（@${r.blue.handle}）`)).ids).toEqual([r.blue.id]);
  });

  it("a mention picked from the list stays the one picked, whatever is typed after it", async () => {
    const r = await room();
    const text = `@Alex（@${r.blue.handle}）你说呢`;
    for (const who of [r.blue, r.green]) expect((await read(r.conv, text, [{ id: who.id, start: 0, length: 5 }])).ids).toEqual([who.id]);
    // And it is shown to a model as it stands: the words say already which one was picked.
    const shared = sameNamed([{ id: r.blue.id, name: "Alex", handle: r.blue.handle }, { id: r.green.id, name: "Alex", handle: r.green.handle }]);
    expect(sayWhich(text, [{ id: r.blue.id, start: 0, length: 5 }], shared)).toBe(text);
    expect(sayWhich("@Alex 你说呢", [{ id: r.blue.id, start: 0, length: 5 }], shared)).toBe(`@Alex（@${r.blue.handle}） 你说呢`);
  });

  it("holds for a person's line and for a reply alike: the one called is queued, the one spoken of is not", async () => {
    const r = await room();
    const queued = async (id: string): Promise<number> => (await db.query("select 1 from agent_runs where agent_id = $1 and status = 'queued'", [id])).rowCount!;
    const send = async (text: string, txn: string) => expect((await api(app, r.mia, "POST", `/api/conversations/${r.conv}/messages`, { text, clientTxn: txn })).status).toBe(201);
    await send(`Alex（@${r.blue.handle}）昨天说得对`, "spoken");
    expect([await queued(r.blue.id), await queued(r.green.id)]).toEqual([0, 0]);
    await send(`@Alex（@${r.blue.handle}） 再说说`, "called");
    expect([await queued(r.blue.id), await queued(r.green.id)]).toEqual([1, 0]);
    // The reply speaks of the other one, then calls it: posted word for word.
    const said = async (text: string) => {
      gateway.reply(text);
      expect(await app.agentWorker.runOnce()).toBe(true);
      const last = await db.query<{ text: string }>("select body ->> 'text' as text from messages where conversation_id = $1 and kind = 'text' order by seq desc limit 1", [r.conv]);
      expect(last.rows[0]!.text).toBe(text);
    };
    await said(`Alex（@${r.green.handle}）更懂。`);
    expect([await queued(r.blue.id), await queued(r.green.id)]).toEqual([0, 0]);
    await send(`@Alex（@${r.blue.handle}） 那你问问`, "again");
    await said(`@**Alex**（@${r.green.handle}） 你来说？`);
    expect([await queued(r.blue.id), await queued(r.green.id)]).toEqual([0, 1]);
  });
});

describe("in a group of Agents, where a plain name may address somebody", () => {
  const one = (id: string, name: string, handle: string): Candidate => ({ id, name, handle, last: 0, unavailable: false, proactive: true });
  const all = [one("1", "小蓝", "lin.blue"), one("2", "小蓝", "wu.blue"), one("3", "小红", "lin.red")];
  const called = (text: string, writer = "9"): string[] => whomItCalls(all, writer, text, []);
  const named = (text: string): string[] => candidates(all, "9", text, []).filter((m) => m.named).map((m) => m.id);

  it("the name with an account addresses that one, never the other of the name, with an @ or without", () => {
    expect(called("小蓝，你说呢？")).toEqual(["1", "2"]);
    expect(named("小蓝，你说呢？")).toEqual([]);
    for (const [way, form] of [...PLAIN, ...CALLS]) {
      expect(called(`${form("小蓝", "wu.blue")}，你说呢？`), way).toEqual(["2"]);
      expect(named(`${form("小蓝", "wu.blue")}，你说呢？`), way).toEqual(["2"]);
    }
  });

  it("without an @ it is a name like any other: others named beside it are addressed too, and a call outweighs it", () => {
    expect(called("小蓝（@lin.blue）和小红，你们说呢？")).toEqual(["1", "3"]);
    expect(called("小蓝（@lin.blue）推荐的那家店，@小红（@lin.red） 你觉得呢？")).toEqual(["3"]);
    expect(called("小蓝（@lin.blue）推荐的那家店，@lin.red 你觉得呢？")).toEqual(["3"]);
    // The name alone, beside it, still means either.
    expect(called("小蓝（@lin.blue）说完了，小蓝呢？")).toEqual(["1", "2"]);
  });

  it("nobody calls themselves by it, and the account of a person or of somebody who has left addresses no Agent here", () => {
    expect(called("我是小蓝（@lin.blue）。", "1")).toEqual([]);
    expect(called("小蓝（@wu.blue）你说呢？", "1")).toEqual(["2"]);
    for (const text of ["小蓝（@lin）说得对", "@小蓝（@gone.blue） 你说呢"]) expect([called(text), named(text)], text).toEqual([[], []]);
    // A lone account is read as before.
    expect(called("问问 @wu.blue 吧")).toEqual(["2"]);
    expect(called("小红（@wu.blue）")).toEqual(["2"]);
  });
});
