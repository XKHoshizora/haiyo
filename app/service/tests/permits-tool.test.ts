import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAY_TELL, MAY_TELL_NOTES } from "../src/agents/tell/words.ts";
import { WORDS_MAX } from "../src/agents/tell/tool.ts";
import { SAID_QUESTIONS, UNTELL_QUESTIONS } from "../src/memory/permit-questions.ts";
import { listPermits, toldOf } from "../src/memory/permits.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";
import { seedSocial } from "./helpers/social.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";

/**
 * The owner says who may be told what (src/agents/tell; docs/design/2026-12-23-who-may-be-told.md, "Who recognises it"): when the tool is
 * offered, whose words it acts on, whom it means, what it keeps, and what ends though the Agent called nothing. The chat model and the decision model are scripted: what they
 * make of real sentences is measured by scripts/permit-probe.ts and scripts/try-may-tell.ts.
 */
const gateway = scriptedGateway();
const judge = scriptedJudge();
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 500, dailyLimit: 20_000 };
const { app, db } = useApp({
  env: { ...SITE_ENV, JUDGE: JSON.stringify(JUDGE), CHAT_CHOICES: "on", SOCIAL: JSON.stringify({ enabled: true }), RATE_LIMIT_SCALE: "1000" },
  models: gateway,
  judge,
  agentWorker: false,
  tools: true,
  memory: true,
});
const memory = () => app.deps.memory!;

/**
 * Yes to 「did the owner say so」 with `said`, not only this once, and to 「do they take it back」 for the matters `ended`; a note that speaks of a trip falls within
 * any matter but the salary, and one of the salary within that.
 */
const says = (said: number | null, ended: string[] = []) => (state: string): ScriptedAnswers => {
  const { matter, notes } = JSON.parse(state) as { matter: string; notes?: Record<string, string> };
  if (notes === undefined) return said === null ? {} : { said, once: 0.05, untell: ended.includes(matter) ? 0.9 : 0.1, nothing: 0.05 };
  const holds = matter === "工资" ? "工资" : "出差";
  return Object.fromEntries(Object.entries(notes).flatMap(([k, text]) => [[`covered_${k}`, text.includes(holds) ? 0.95 : 0.1], [`slip_${k}`, 0.05], [`about_${k}`, 0.02]]));
};
beforeEach(() => {
  judge.calls.length = 0;
  judge.answer(says(0.95));
});
afterEach(async () => {
  await closeAllSockets();
  await memory().idle();
  expect(gateway.pending()).toBe(0);
  (gateway.calls as ModelCall[]).length = 0;
});

// Several replies in one test, each with a tool round: on a busy machine longer than the usual limit.
vi.setConfig({ testTimeout: 60_000 });

let n = 0;
let txn = 0;
/** An owner and their Agent; two friends, both called 小林 when `both`, else 小林 and 阿澈. */
async function world({ both = false, over = {} }: { both?: boolean; over?: Record<string, unknown> } = {}) {
  const t = `py${++n}${Math.random().toString(36).slice(2, 6)}`;
  const owner = await signUp(app, `${t}o`);
  const [lin, che] = [await signUp(app, `${t}lin`), await signUp(app, `${t}che`)];
  await called(lin, "小林");
  await called(che, both ? "小林" : "阿澈");
  await befriend(app, owner, lin);
  await befriend(app, owner, che);
  const agent = await mustCreateAgent(app, owner, { handle: `${t}y`, name: `星野${t}`, model: { source: "site", id: "fast" }, persona: "简短地回答。", ...over });
  return { t, owner, lin, che, agent, conv: agent.conversationId as string };
}
type World = Awaited<ReturnType<typeof world>>;
const called = (who: Actor, name: string) => db.query("update principals set display_name = $2 where id = $1", [who.id, name]);
const handleOf = async (who: Actor) => `@${(await db.query<{ handle: string }>("select handle::text as handle from principals where id = $1", [who.id])).rows[0]!.handle}`;
const say = async (who: Actor, conv: string, text: string, replyToSeq?: number): Promise<number> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `py${++txn}`, ...(replyToSeq === undefined ? {} : { replyToSeq }) });
  if (sent.status !== 201) throw new Error(`say: ${sent.status} ${JSON.stringify(sent.json)}`);
  return sent.json.message.seq as number;
};
/** The Agent answers what waits for it with `text`, calling the tool first when `calls` are given: what the tool said to the last. */
async function answers(text: string, ...calls: Array<Record<string, unknown>>): Promise<Record<string, any>> {
  for (const input of calls) gateway.callTools([{ name: MAY_TELL, input }]);
  gateway.reply(text);
  expect(await app.agentWorker.runOnce()).toBe(true);
  return calls.length > 0 ? ((gateway.calls.at(-1)!.steps ?? []).at(-1)!.results[0]!.output as Record<string, any>) : {};
}
const offered = (): boolean => gateway.calls.at(-1)!.tools?.some((t) => t.name === MAY_TELL) === true;
const kept = async (w: World) => (await listPermits(db, w.owner.id)).map((p) => [p.personId === w.lin.id ? "lin" : "che", p.matter, p.words]);
/** What the decision model was asked about: the owner's lines, the friend and the matter. */
const asked = (questions = SAID_QUESTIONS) => judge.calls.filter((c) => questions.every((own) => c.questions.some((q) => q.key === own.key))).map((c) => JSON.parse(c.state) as { owner_lines: string[]; person: string; matter: string });

const SAID = "以后小林问我的行程，直接告诉她就好";
const TRIP = { do: "allow", person: "小林", matter: "我的行程" };

describe("said in one sentence", () => {
  it("is kept with that friend, the matter and the owner's own words; the note it reaches is then given in her talk, and to nobody else", async () => {
    const w = await world();
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, 'TRIP 下周二到周四在成都出差', true), ($1, 'HEALTH 在看心理医生', true)", [w.owner.id]);
    await say(w.owner, w.conv, SAID);
    const said = await answers("好，她问起我就说。", TRIP);
    expect(said).toEqual({ state: "kept", person: { name: "小林", handle: await handleOf(w.lin) }, matter: "我的行程", note: MAY_TELL_NOTES.kept });
    expect(asked()).toEqual([{ owner_lines: [SAID], person: "小林", matter: "我的行程" }]);
    expect(await kept(w)).toEqual([["lin", "我的行程", SAID]]);
    await memory().idle();
    for (const who of [w.lin, w.che]) {
      const talk = (await seedSocial(app, { owner: w.owner, agentId: w.agent.id, visitor: who })).conversationId;
      await say(who, talk, "她下周在吗？");
      const from = gateway.calls.length;
      await answers("好。");
      const given = JSON.stringify(gateway.calls.slice(from));
      expect([who.handle, given.includes("TRIP"), given.includes("HEALTH"), offered()]).toEqual([who.handle, who === w.lin, false, false]);
    }
  });

  it("what is kept is what the question was asked over, whole: an exception before it and one in the next bubble are part of it", async () => {
    const w = await world();
    const lines = ["住哪个酒店谁问都别说", SAID, "工资也不用说"];
    for (const line of lines) await say(w.owner, w.conv, line);
    await answers("好。", TRIP);
    expect(asked()[0]!.owner_lines).toEqual(lines);
    expect(await kept(w)).toEqual([["lin", "我的行程", lines.join("\n")]]);
  });

  it("two friends, two matters, in one sentence or in two bubbles: each may be told of their own, and of nothing the other may", async () => {
    for (const lines of [["行程可以告诉小林，工资可以告诉阿澈"], ["行程可以告诉小林", "工资可以告诉阿澈"]]) {
      const w = await world();
      const [trip, pay] = (await db.query<{ id: string }>("insert into owner_notes (owner_id, text, vault) values ($1, '下周二到周四在成都出差', true), ($1, '工资涨到两万', true) returning id", [w.owner.id])).rows.map((r) => r.id);
      for (const line of lines) await say(w.owner, w.conv, line);
      await answers("好。", { do: "allow", person: "小林", matter: "行程" }, { do: "allow", person: "阿澈", matter: "工资" });
      expect((await kept(w)).sort()).toEqual([["che", "工资", lines.join("\n")], ["lin", "行程", lines.join("\n")]]);
      await memory().idle();
      expect(await toldOf(db, w.owner.id)).toEqual(new Map([[trip, [w.lin.id]], [pay, [w.che.id]]]));
    }
  });

  it("「别告诉别人」 in the next bubble, before the reply, is about everybody else: it takes nothing back", async () => {
    const w = await world();
    const [trip] = (await db.query<{ id: string }>("insert into owner_notes (owner_id, text, vault) values ($1, '下周二到周四在成都出差', true) returning id", [w.owner.id])).rows;
    await say(w.owner, w.conv, SAID);
    const seq = await say(w.owner, w.conv, "别告诉别人");
    await answers("好，只跟她说。", TRIP);
    // (As a review writes it: the note is kept from others as of that line.)
    await db.query("update owner_notes set kept_at = (select date_trunc('milliseconds', created_at) from messages where conversation_id = $2 and seq = $3) where id = $1", [trip!.id, w.conv, seq]);
    await memory().idle();
    expect(await toldOf(db, w.owner.id)).toEqual(new Map([[trip!.id, [w.lin.id]]]));
  });

  it("said again it is the same one, and one for another matter stands beside it", async () => {
    const w = await world();
    await say(w.owner, w.conv, SAID);
    await answers("好。", TRIP);
    await say(w.owner, w.conv, SAID);
    await answers("好。", TRIP);
    await say(w.owner, w.conv, "小林问我住哪也可以说");
    await answers("好。", { do: "allow", person: "小林", matter: "住哪" });
    expect(await kept(w)).toEqual([["lin", "住哪", "小林问我住哪也可以说"], ["lin", "我的行程", SAID]]);
  });
});

describe("the tool is offered", () => {
  it("only where a friend is named in the owner's own chat, by their name, the name the owner gave them, or their handle", async () => {
    const w = await world();
    await called(w.lin, "Ｌｉｎ Yue");
    const named = async (text: string) => {
      await say(w.owner, w.conv, text);
      await answers("好。");
      const was = offered();
      // (Each line is looked at alone: the five latest are read.)
      for (let i = 0; i < 5; i++) await say(w.owner, w.conv, "嗯");
      await answers("嗯。");
      return was;
    };
    expect(await named("今天天气怎么样")).toBe(false);
    expect(await named("lin yue 问我的行程就告诉她")).toBe(true);
    expect(await named(`${await handleOf(w.lin)} 可以知道我的行程`)).toBe(true);
    await db.query("insert into contact_remarks (owner_id, target_id, remark) values ($1, $2, '林老师')", [w.owner.id, w.lin.id]);
    expect(await named("林老师问起就说")).toBe(true);
  });

  it("never without the shared notes, in a group, or to anybody else", async () => {
    for (const over of [{ memory: false }, { sharedNotes: false }]) {
      const w = await world({ over });
      await say(w.owner, w.conv, SAID);
      await answers("好。");
      expect([over, offered()]).toEqual([over, false]);
    }
    const w = await world();
    const g = await group(app, w.owner, "周末", [w.lin, w.che]);
    expect((await api(app, w.owner, "POST", `/api/conversations/${g}/members`, { principalId: w.agent.id })).status).toBe(201);
    await say(w.owner, g, `@${w.agent.handle} ${SAID}`);
    await answers("好。");
    expect(offered()).toBe(false);
    expect(await kept(w)).toEqual([]);
  });
});

describe("whose words count", () => {
  it("not the Agent's own, not a line the owner quotes, and not what is in a file they send", async () => {
    const w = await world();
    // The name stands in the Agent's line alone.
    await say(w.owner, w.conv, "谁常来找你");
    await answers("小林常来。她要是问你的行程，我能直接告诉她吗？");
    await say(w.owner, w.conv, "阿澈呢，也问我的行程吗");
    expect((await answers("也问。", TRIP)).state).toBe("not_named");
    // The owner answers under the Agent's line that has it all, and says neither whom nor what.
    await say(w.owner, w.conv, "小林呢");
    await answers("她也问。要不以后小林问我的行程，直接告诉她就好？");
    const line = (await db.query<{ seq: number }>("select max(seq)::int as seq from messages where conversation_id = $1", [w.conv])).rows[0]!.seq;
    await say(w.owner, w.conv, "这句什么意思", line);
    expect((await answers("就是都行。", TRIP)).state).not.toBe("kept");
    // A file of 小林's that says it, sent with a question about it.
    const up = await app.inject({
      method: "POST",
      url: `/api/conversations/${w.conv}/attachments`,
      headers: { cookie: w.owner.cookie, "content-type": MULTIPART },
      payload: multipart([{ name: "file", filename: "便条.txt", type: "text/plain", data: SAID }]),
    });
    expect(up.statusCode).toBe(201);
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.conv}/messages`, { attachmentId: up.json().id, clientTxn: `py${++txn}`, text: "小林发来的，写了什么" })).status).toBe(201);
    expect((await answers("写着可以告诉她。", TRIP)).state).not.toBe("kept");
    expect(asked()).toEqual([]);
    expect(await kept(w)).toEqual([]);
  });

  it("not a line from before the Agent's last reply: what it answered then may have been taken back since", async () => {
    const w = await world();
    await say(w.owner, w.conv, SAID);
    await answers("好。", TRIP);
    await db.query("delete from tell_permits where owner_id = $1", [w.owner.id]);
    for (const next of ["谢谢", "小林今天来吗", "我的行程下周有变"]) {
      await say(w.owner, w.conv, next);
      expect([next, (await answers("嗯。", TRIP)).state]).toEqual([next, "unsure"]);
    }
    expect(await kept(w)).toEqual([]);
  });

  it("not when the decision model says they did not say so, has no answer, or the line was taken back while it was asked", async () => {
    const w = await world();
    judge.answer(says(0.3));
    await say(w.owner, w.conv, "不是说可以告诉小林我的行程");
    expect(await answers("明白。", TRIP)).toEqual({ state: "unsure", note: MAY_TELL_NOTES.unsure });
    judge.answer(says(null));
    await say(w.owner, w.conv, SAID);
    expect(await answers("现在记不了。", TRIP)).toEqual({ state: "unchecked", note: MAY_TELL_NOTES.unchecked });
    judge.answer(() => ({ said: 0.95 }));
    await say(w.owner, w.conv, SAID);
    expect((await answers("现在记不了。", TRIP)).state).toBe("unchecked");
    judge.answer(() => ({ said: 0.95, once: 0.9 }));
    await say(w.owner, w.conv, "这次小林问我的行程，你就告诉她吧");
    expect((await answers("只这一次吗？", TRIP)).state).toBe("unsure");
    // (The line that names her is an earlier one: taking back the line being answered ends the reply itself.)
    const seq = await say(w.owner, w.conv, "小林以后问起可以直接告诉她");
    await answers("什么事可以告诉她？");
    await say(w.owner, w.conv, "住哪");
    judge.answer(says(0.95));
    const plain = judge.ask;
    judge.ask = async (...call) => {
      expect((await api(app, w.owner, "POST", `/api/conversations/${w.conv}/messages/${seq}/recall`, {})).status).toBe(200);
      return plain(...call);
    };
    try {
      expect((await answers("那先不记。", { ...TRIP, matter: "住哪" })).state).toBe("unsure");
      expect(asked().at(-1)).toMatchObject({ matter: "住哪" });
    } finally {
      judge.ask = plain;
    }
    expect(await kept(w)).toEqual([]);
  });

  it("a matter that is not in the owner's own words is sent back; a page of them is asked for as one sentence", async () => {
    const w = await world();
    await say(w.owner, w.conv, SAID);
    expect((await answers("好。", { ...TRIP, matter: "她的健康" })).error).toContain("照抄");
    await say(w.owner, w.conv, `${SAID}，${"我说得很长。".repeat(WORDS_MAX / 5)}`);
    expect((await answers("好。", TRIP)).state).toBe("unsure");
    expect(asked()).toEqual([]);
  });
});

describe("whom they mean", () => {
  it("of two friends by one name the Agent asks which; the handle typed alone answers it, and the words are what was said before", async () => {
    const w = await world({ both: true });
    const [lin, che] = [await handleOf(w.lin), await handleOf(w.che)];
    await say(w.owner, w.conv, SAID);
    const which = await answers("哪个小林？", TRIP);
    expect(which.state).toBe("ambiguous");
    expect(which.handles.map((h: { handle: string }) => h.handle).sort()).toEqual([lin, che].sort());
    expect(await kept(w)).toEqual([]);
    await say(w.owner, w.conv, che);
    expect((await answers("好。", TRIP)).state).toBe("kept");
    expect(asked()).toEqual([{ owner_lines: [SAID, che], person: `小林（${che}）`, matter: "我的行程" }]);
    expect(await kept(w)).toEqual([["che", "我的行程", `${SAID}\n${che}`]]);
  });

  it("a tap on the option that names one does too, and none of the option's words are kept", async () => {
    const w = await world({ both: true });
    const [lin, che] = [await handleOf(w.lin), await handleOf(w.che)];
    await say(w.owner, w.conv, SAID);
    gateway.callTools([{ name: MAY_TELL, input: TRIP }]);
    // (An option has room for a name alone: the name the owner gave one of them, or a short handle.)
    await db.query("insert into contact_remarks (owner_id, target_id, remark) values ($1, $2, '画画的小林'), ($1, $3, '隔壁小林')", [w.owner.id, w.lin.id, w.che.id]);
    gateway.callTools([{ name: "offer_choices", input: { question: "哪个小林", options: ["画画的小林", "隔壁小林"] } }]);
    gateway.reply("是哪一位？");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const card = (await db.query<{ seq: number }>("select max(seq)::int as seq from messages where conversation_id = $1", [w.conv])).rows[0]!.seq;
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.conv}/messages/${card}/card`, { option: 0, clientTxn: `py${++txn}` })).status).toBe(201);
    expect((await answers("好。", TRIP)).state).toBe("kept");
    expect(offered()).toBe(true);
    expect(await kept(w)).toEqual([["lin", "我的行程", SAID]]);
    expect(asked().at(-1)).toEqual({ owner_lines: [SAID], person: `小林（${lin}）`, matter: "我的行程" });
    expect(che).not.toBe(lin);
  });

  it("the matter may come second, asked for by the Agent", async () => {
    const w = await world();
    await say(w.owner, w.conv, "小林以后问起可以直接告诉她");
    await answers("什么事可以告诉她？");
    await say(w.owner, w.conv, "我的行程");
    expect((await answers("好。", TRIP)).state).toBe("kept");
    expect(await kept(w)).toEqual([["lin", "我的行程", "小林以后问起可以直接告诉她\n我的行程"]]);
  });

  it("a name inside a longer one is asked about; one who is no friend, whatever they call themselves, is nobody", async () => {
    const w = await world();
    await called(w.che, "小林子");
    await say(w.owner, w.conv, "以后小林子问我的行程，直接告诉她就好");
    expect((await answers("哪一位？", TRIP)).state).toBe("ambiguous");
    expect((await say(w.owner, w.conv, "以后小林子问我的行程，直接告诉她就好")) > 0).toBe(true);
    expect((await answers("好。", { ...TRIP, person: "小林子" })).person.handle).toBe(await handleOf(w.che));

    const alone = await world();
    await called(alone.lin, "阿月");
    const stranger = await signUp(app, `${alone.t}s`);
    await called(stranger, "小林");
    await say(alone.owner, alone.conv, `阿月你认识。${SAID}`);
    expect((await answers("我不认识小林。", TRIP)).state).toBe("not_named");
    expect(await kept(alone)).toEqual([]);
  });

  it("the id counts from then on: the friend renamed keeps it, and a stranger who takes the name has nothing", async () => {
    const w = await world();
    await say(w.owner, w.conv, SAID);
    await answers("好。", TRIP);
    await called(w.lin, "阿月");
    const stranger = await signUp(app, `${w.t}s`);
    await called(stranger, "小林");
    expect((await listPermits(db, w.owner.id)).map((p) => p.personId)).toEqual([w.lin.id]);
  });
});

describe("taken back", () => {
  it("the only one is ended without asking the decision model; of several the Agent is told the matter of each, and ends the one it copies", async () => {
    const w = await world();
    await say(w.owner, w.conv, SAID);
    await answers("好。", TRIP);
    await say(w.owner, w.conv, "别再告诉小林了");
    const calls = asked().length;
    expect(await answers("好，不说了。", { do: "stop", person: "小林" })).toEqual({ state: "stopped", person: { name: "小林", handle: await handleOf(w.lin) }, taken_back: "我的行程", note: MAY_TELL_NOTES.stopped });
    expect(asked()).toHaveLength(calls);
    expect(await kept(w)).toEqual([]);

    await say(w.owner, w.conv, SAID);
    await answers("好。", TRIP);
    await say(w.owner, w.conv, "小林问我住哪也可以说");
    await answers("好。", { do: "allow", person: "小林", matter: "住哪" });
    await say(w.owner, w.conv, "行程别再告诉小林了");
    expect(await answers("哪一件？", { do: "stop", person: "小林" })).toMatchObject({ state: "which", matters: ["住哪", "我的行程"] });
    expect(await kept(w)).toHaveLength(2);
    await say(w.owner, w.conv, "行程那件，小林的");
    expect((await answers("好。", { do: "stop", person: "小林", matter: "行程" })).state).toBe("stopped");
    expect(await kept(w)).toEqual([["lin", "住哪", "小林问我住哪也可以说"]]);
  });

  it("of two by one name, the one who was allowed something is meant; where nobody was, there is nothing to take back", async () => {
    const w = await world({ both: true });
    await say(w.owner, w.conv, "别告诉小林我的行程");
    expect((await answers("本来就不说。", { do: "stop", person: "小林" })).state).toBe("none");
    const che = await handleOf(w.che);
    await say(w.owner, w.conv, `以后${che} 问我的行程，直接告诉她就好`);
    expect((await answers("好。", { ...TRIP, person: che })).state).toBe("kept");
    await say(w.owner, w.conv, "别再告诉小林了");
    expect((await answers("好。", { do: "stop", person: "小林" })).person.handle).toBe(che);
    expect(await kept(w)).toEqual([]);
  });

  it("小林🌸 beside 小林 is one friend by their whole name: neither what is allowed nor what is taken back falls on the other", async () => {
    const w = await world({ both: true });
    await called(w.che, "小林🌸");
    await say(w.owner, w.conv, "以后小林🌸问我的行程，直接告诉她就好");
    expect((await answers("好。", { ...TRIP, person: "小林🌸" })).state).toBe("kept");
    expect((await kept(w)).map(([who]) => who)).toEqual(["che"]);
    await db.query("update tell_permits set person_id = $2 where owner_id = $1", [w.owner.id, w.lin.id]);
    await say(w.owner, w.conv, "别再告诉小林🌸了");
    expect((await answers("本来就不说。", { do: "stop", person: "小林🌸" })).state).toBe("none");
    expect((await kept(w)).map(([who]) => who)).toEqual(["lin"]);
  });
});

describe("taken back, and the Agent called nothing for it", () => {
  /** 小林 may be told of the trips and of where the owner lives, 阿澈 of the trips. */
  async function allowed() {
    const w = await world();
    await say(w.owner, w.conv, SAID);
    await answers("好。", TRIP);
    await say(w.owner, w.conv, "小林问我住哪也可以说");
    await answers("好。", { do: "allow", person: "小林", matter: "住哪" });
    await say(w.owner, w.conv, "阿澈也可以知道我的行程");
    await answers("好。", { do: "allow", person: "阿澈", matter: "我的行程" });
    await memory().idle();
    judge.calls.length = 0;
    return w;
  }
  /** 小林 is meant, and no other: 阿澈, whom they named just before, is asked about as well. */
  const ofLin = (ended: string[]) => (state: string) => says(0.95, (JSON.parse(state) as { person?: string }).person === "小林" ? ended : [])(state);
  const matters = async (w: World) => (await kept(w)).map(([who, matter]) => [who, matter]);

  it("ends all the same, once the reply is over: the one they mean, of that friend, and their open pages are told", async () => {
    const w = await allowed();
    const page = await connect(app, w.owner);
    judge.answer(ofLin(["我的行程"]));
    await say(w.owner, w.conv, "还是别把行程告诉小林了");
    await answers("好，以后不跟她说了。");
    await memory().idle();
    expect(await matters(w)).toEqual([["che", "我的行程"], ["lin", "住哪"]]);
    // Only what they said since each was given, and only of the friend they named now or just before.
    expect(asked(UNTELL_QUESTIONS).filter((s) => s.person === "小林")).toEqual([
      { owner_lines: ["阿澈也可以知道我的行程", "还是别把行程告诉小林了"], person: "小林", matter: "住哪" },
      { owner_lines: ["小林问我住哪也可以说", "阿澈也可以知道我的行程", "还是别把行程告诉小林了"], person: "小林", matter: "我的行程" },
    ]);
    await page.next((p) => p.type === "memory");
  });

  it("so it does when the reply asked which one, or ended one of two and spoke of both", async () => {
    for (const call of [{ do: "stop", person: "小林" }, { do: "stop", person: "小林", matter: "住哪" }]) {
      const w = await allowed();
      judge.answer((state) => ({ ...ofLin([])(state), nothing: (JSON.parse(state) as { person?: string }).person === "小林" ? 0.9 : 0.1 }));
      await say(w.owner, w.conv, "什么都别再告诉小林了");
      await answers("好，都不说了。", call);
      await memory().idle();
      expect(await matters(w)).toEqual([["che", "我的行程"]]);
    }
  });

  it("said before the call and nothing after it: the words are the answer, and what else they take back ends as well", async () => {
    // (Not asked once more for a sentence it has said: there is no answer scripted for that. Only a call that did something is enough.)
    const quiet = async (text: string, input: Record<string, unknown>) => {
      gateway.callTools([{ name: MAY_TELL, input }], { text }).empty();
      expect(await app.agentWorker.runOnce()).toBe(true);
    };
    const w = await allowed();
    await say(w.owner, w.conv, "生日也可以告诉小林");
    await quiet("好，记下了。", { do: "allow", person: "小林", matter: "生日" });
    expect(await matters(w)).toContainEqual(["lin", "生日"]);
    judge.answer(ofLin(["住哪", "生日"]));
    await say(w.owner, w.conv, "我的行程、住哪、生日，都别再告诉小林了");
    await quiet("好，都不说了。", { do: "stop", person: "小林", matter: "我的行程" });
    await memory().idle();
    expect(await matters(w)).toEqual([["che", "我的行程"]]);
    const said = (await api(app, w.owner, "GET", `/api/conversations/${w.conv}/messages`)).json.messages.filter((m: { senderId: string }) => m.senderId === w.agent.id);
    expect(said.slice(-2).map((m: { text: string; ack?: true }) => [m.text, m.ack])).toEqual([["好，记下了。", undefined], ["好，都不说了。", undefined]]);
    expect((await db.query("select 1 from agent_runs where conversation_id = $1 and status <> 'done'", [w.conv])).rowCount).toBe(0);
  });

  it("nobody is asked where nothing was allowed, where no friend is named, or about what was only just given; no answer ends nothing", async () => {
    const none = await world();
    await say(none.owner, none.conv, "别告诉小林我的行程");
    await answers("本来就不说。");
    await say(none.owner, none.conv, SAID);
    await answers("好。", TRIP);
    await memory().idle();
    expect(asked(UNTELL_QUESTIONS)).toEqual([]);
    for (let i = 0; i < 5; i++) await say(none.owner, none.conv, "今天好累");
    await answers("早点睡。");
    await memory().idle();
    expect(asked(UNTELL_QUESTIONS)).toEqual([]);

    judge.answer(says(null));
    await say(none.owner, none.conv, "还是别告诉小林了");
    await answers("好。");
    await memory().idle();
    expect(asked(UNTELL_QUESTIONS)).toHaveLength(1);
    expect(await matters(none)).toEqual([["lin", "我的行程"]]);
  });
});
