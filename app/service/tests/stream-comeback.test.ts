import type { WebSocket } from "@fastify/websocket";
import { afterEach, describe, expect, it } from "vitest";
import { STREAM_CHARS } from "../../shared/stream.mjs";
import { failedEnd, isRunEnd, NOTHING, type RunTicket } from "../src/agents/runtime/port.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { closeAllSockets, connect, type Push } from "./helpers/ws.ts";

/**
 * A reply half written when its owner's page comes back (the net was gone, the phone put it away, a reload, a second tab): the socket that
 * comes is sent the run and what is written so far, in order with what follows, and nobody else is sent anything (`Hub.writing`). The port
 * is driven by hand; a socket here is attached to the hub as the socket route attaches one.
 */
const { app, db } = useApp({ env: { ...SITE_ENV, AGENTS: JSON.stringify({ autoRetryDelaysMs: [0] }) }, agentWorker: false });
afterEach(closeAllSockets);

const FAST = { source: "site", id: "fast" } as const;
const POSTED = { stopped: false, truncated: false };

let txn = 0;
const say = async (who: Actor, conv: string, text: string): Promise<number> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `sc${++txn}` });
  expect(sent.status).toBe(201);
  return sent.json.message.seq as number;
};

async function owned(name: string) {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短地回答。" });
  return { owner, agent, conv: agent.conversationId as string };
}

/** The owner asks, and the reply is claimed and begun: what it writes comes from the test. `first`: before that. */
async function begun<T = undefined>(name: string, first?: (owner: Actor) => Promise<T>) {
  const w = await owned(name);
  const before = (await first?.(w.owner)) as T;
  const asked = await say(w.owner, w.conv, "讲一个长故事");
  const run = (await app.agentPort.claimNext())!;
  expect(isRunEnd(await app.agentPort.begin(run))).toBe(false);
  return { ...w, before, asked, run };
}
const write = (run: RunTicket, ...deltas: Array<{ text?: string; reasoning?: string; reset?: true }>) => {
  for (const delta of deltas) app.agentPort.emit(run, delta);
};

/** A page of `who`'s that connects now: every frame it was sent once the hub has nothing left to deliver. */
async function page(who: Actor) {
  const frames: Push[] = [];
  const socket = { on: () => {}, readyState: 1, OPEN: 1, bufferedAmount: 0, send: (f: unknown) => void frames.push(JSON.parse(String(f)) as Push), close: () => {} };
  const sessionId = (await db.query<{ id: string }>('select s.id from "session" s join principals p on p.auth_user_id = s."userId" where p.id = $1', [who.id])).rows[0]!.id;
  const conn = app.realtime.attach(socket as unknown as WebSocket, { principalId: who.id, sessionId });
  await app.realtime.confirmSession(conn);
  await app.realtime.idle();
  return { frames, leave: () => app.realtime.drop(conn, 1000, "") };
}
/** What a page that applies these frames in order holds of the reply `runId`: words, thinking, and what its tool does. */
function shown(frames: readonly Push[], runId: string) {
  const held = { text: "", reasoning: "", activity: null as string | null, named: false };
  for (const f of frames) {
    if (f.type === "run" && f.run?.id === runId) Object.assign(held, { named: true, activity: f.activity ?? null });
    if (f.type !== "delta" || f.runId !== runId) continue;
    if (!held.named) continue;
    if (f.reset) Object.assign(held, { text: "", reasoning: "" });
    held.text += f.text ?? "";
    held.reasoning += f.reasoning ?? "";
  }
  return { text: held.text, reasoning: held.reasoning, activity: held.activity };
}
const ofReply = (frames: readonly Push[]) => frames.filter((f) => f.type === "run" || f.type === "delta");

describe("a page that comes back while a reply is written", () => {
  it("is sent the run, a reset and what is written so far, in order with the pieces that follow; a page that was there all along nothing twice", async () => {
    const { owner, conv, asked, run, before: there } = await begun("cora", (who) => connect(app, who));
    write(run, { reasoning: "先想想。" }, { text: "从前" }, { text: "有座山，" });
    await there.next((e) => e.type === "delta" && e.text === "有座山，");
    const before = there.events.length;

    const back = await connect(app, owner);
    await back.next((e) => e.type === "delta" && typeof e.text === "string");
    write(run, { text: "山里有座庙。" });
    await back.next((e) => e.type === "delta" && e.text === "山里有座庙。");

    expect(ofReply(back.events)).toEqual([
      { type: "run", conversationId: conv, run: { id: run.id, status: "running", retryable: false }, after: asked },
      { type: "delta", conversationId: conv, runId: run.id, reset: true },
      { type: "delta", conversationId: conv, runId: run.id, text: "从前有座山，", reasoning: "先想想。" },
      { type: "delta", conversationId: conv, runId: run.id, text: "山里有座庙。" },
    ]);
    await there.next((e) => e.type === "delta" && e.text === "山里有座庙。");
    expect(there.events.slice(before)).toEqual([{ type: "delta", conversationId: conv, runId: run.id, text: "山里有座庙。" }]);
  });

  it("what was written while nobody at all was connected is there", async () => {
    const { owner, run } = await begun("nora");
    write(run, { text: "没人在看，" }, { reasoning: "接着想。" }, { text: "也照写。" });
    const { frames } = await page(owner);
    expect(shown(frames, run.id)).toEqual({ text: "没人在看，也照写。", reasoning: "接着想。", activity: null });
  });

  it("two breaks, one right after the other: each page holds all of it", async () => {
    const { owner, run } = await begun("tessa");
    write(run, { text: "一" });
    const first = await page(owner);
    first.leave();
    write(run, { text: "二" });
    const second = await page(owner);
    write(run, { text: "三" });
    const third = await page(owner);
    expect(shown(first.frames, run.id).text).toBe("一");
    expect(shown(second.frames, run.id).text).toBe("一二三");
    expect(shown(third.frames, run.id).text).toBe("一二三");
  });

  it("words posted ahead of a tool are the message's: after them only what the tool does, then what is written on", async () => {
    const { owner, run } = await begun("anya");
    write(run, { text: "我先查一下。", reasoning: "要查。" });
    expect(await app.agentPort.acknowledge(run, { text: "我先查一下。", reasoning: "要查。" })).toBe("posted");
    app.agentPort.activity(run, "search");
    expect(shown((await page(owner)).frames, run.id)).toEqual({ text: "", reasoning: "", activity: "search" });
    app.agentPort.activity(run, null);
    write(run, { text: "查到了：" });
    expect(shown((await page(owner)).frames, run.id)).toEqual({ text: "查到了：", reasoning: "", activity: null });
  });

  it("a draft written anew has only its new words", async () => {
    const { owner, run } = await begun("rhea");
    write(run, { text: "写坏了", reasoning: "旧的" }, { reset: true }, { text: "重写" });
    expect(shown((await page(owner)).frames, run.id)).toEqual({ text: "重写", reasoning: "", activity: null });
  });

  it("of a very long answer no more is kept than the page needs to end where every page ends", async () => {
    const { owner, run } = await begun("lena");
    write(run, { text: "长".repeat(STREAM_CHARS - 1) }, { text: "尾巴很长" }, { text: "还有" }, { reasoning: "想".repeat(3 * STREAM_CHARS) });
    const held = shown((await page(owner)).frames, run.id);
    expect(held.text).toBe(`${"长".repeat(STREAM_CHARS - 1)}尾巴`);
    expect(held.reasoning).toHaveLength(STREAM_CHARS + 1);
  });
});

describe("nothing is sent again", () => {
  it("of a reply that is posted, nor of one that ended", async () => {
    const { owner, run } = await begun("paula");
    write(run, { text: "答完了。" });
    expect(await app.agentPort.post(run, { text: "答完了。", reasoning: "", ...POSTED })).toBe("posted");
    expect(ofReply((await page(owner)).frames)).toEqual([]);
    await app.agentPort.finish(run, { status: "done" }, null, NOTHING);
    expect(ofReply((await page(owner)).frames).filter((f) => f.type === "delta" || f.run.status === "running")).toEqual([]);

    const stopped = await begun("stina");
    write(stopped.run, { text: "说到一半" });
    await app.agentPort.finish(stopped.run, { status: "stopped" }, null, NOTHING);
    await app.realtime.idle();
    expect(ofReply((await page(stopped.owner)).frames)).toEqual([]);
  });

  it("of a reply its Agent's pause silenced", async () => {
    const { owner, agent, run } = await begun("pia");
    write(run, { text: "说到一半" });
    await app.realtime.idle();
    expect((await api(app, owner, "POST", `/api/agents/${agent.id}/pause`)).status).toBe(200);
    expect(ofReply((await page(owner)).frames)).toEqual([]);
  });

  it("of an attempt that failed, once the next one is queued or writes: of its end nobody is told", async () => {
    const { owner, run } = await begun("fay");
    await app.agentPort.finish(run, failedEnd("provider_unavailable", { kind: "upstream", code: "provider_unavailable", status: 503, progress: false }), null, NOTHING);
    await app.realtime.idle();
    expect(ofReply((await page(owner)).frames)).toEqual([]);
    const again = (await app.agentPort.claimNext())!;
    expect(again.id).not.toBe(run.id);
    await app.agentPort.begin(again);
    // The page is told that it is tried again (`again`), until its tool has done something: it has answered then.
    const told = async () => (await page(owner)).frames.filter((f) => f.type === "run").map((f) => [f.run.id === again.id, f.run.again]);
    expect(await told()).toEqual([[true, true]]);
    app.agentPort.activity(again, "search");
    app.agentPort.activity(again, null);
    await app.realtime.idle();
    expect(await told()).toEqual([[true, undefined]]);
    write(again, { text: "重新写" });
    const { frames } = await page(owner);
    expect(frames.some((f) => f.runId === run.id || f.run?.id === run.id)).toBe(false);
    expect(shown(frames, again.id).text).toBe("重新写");
  });

  it("to anybody but its owner; and of a reply in a group to nobody", async () => {
    const { owner, agent, run } = await begun("gwen");
    write(run, { text: "只给主人看" });
    const friend = await signUp(app, "hank");
    expect(ofReply((await page(friend)).frames)).toEqual([]);

    const g = await group(app, owner, "饭搭子", [friend, await signUp(app, "ines")]);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    await say(friend, g, `@${agent.handle} 在吗`);
    const there = await app.agentPort.claimNext();
    if (there) {
      await app.agentPort.begin(there);
      write(there, { text: "群里的话" });
    }
    await app.realtime.idle();
    for (const who of [owner, friend]) expect((await page(who)).frames.filter((f) => f.conversationId === g && (f.type === "delta" || f.type === "run"))).toEqual([]);
  });
});
