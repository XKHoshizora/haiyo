import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { NOTE } from "../src/agents/runtime/beside.ts";
import { fitNotes, MANNERS_HEADING, notesPassage, type PromptNotes } from "../src/agents/runtime/prompt.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { saying } from "./helpers/holding.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { SOCIAL_ON, seedSocial } from "./helpers/social.ts";
import { closeAllSockets } from "./helpers/ws.ts";

/**
 * What an Agent learned of how its owner likes to be spoken to (src/memory/manners.ts) can be read for no other room. The guarantee is the
 * shape of the code, not a condition somebody has to remember: the two tables have one file that names them, that file gives a model one
 * thing, and one place asks for it. These tests hold the code to that shape, and then look at what each room's reply was really sent.
 */
const SRC = fileURLToPath(new URL("../src/", import.meta.url));
/** Every source file's code, without its comments (what a comment tells of a table reads nothing). */
const sources = readdirSync(SRC, { recursive: true, withFileTypes: true })
  .filter((d) => d.isFile() && d.name.endsWith(".ts"))
  .map((d) => {
    const path = join(d.parentPath, d.name);
    const code = readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/\s\/\/ .*$/gm, "").replace(/^\s*--.*$/gm, "");
    return { file: relative(SRC, path).split(sep).join("/"), code };
  });
const naming = (what: RegExp): string[] => sources.filter((s) => what.test(s.code)).map((s) => s.file).sort();

/**
 * EVERY file that reads the notes themselves (the two tables, or a function that hands their rows out), and for whom. A file that is new
 * here reads notes for somebody: say for whom, and it still cannot meet a manner, since none of these but the last three knows of them.
 */
const READS_NOTES: Readonly<Record<string, string>> = {
  "agents/conversation.ts": "the owner's own reports and proposals, and what their notes rest on",
  "agents/port-impl.ts": "every reply: its place's notes (`loadNotes`), and what an errand's run lists",
  "agents/tools/image.ts": "a picture: the vault, to keep it out of a description",
  "errands/deliver.ts": "an errand: the notes it lists, at the version they were listed",
  "errands/guard.ts": "an errand: the vault, to keep it out of what is said",
  "errands/notes.ts": "an errand: which notes its Agent may use",
  "errands/opening.ts": "an errand: its opening",
  "errands/store.ts": "an errand: the notes it lists",
  "memory/about.ts": "the owner's 关于你",
  "memory/apply.ts": "a review's and a dream's changes",
  "memory/digest-read.ts": "the week's note",
  "memory/digest.ts": "the week's note",
  "memory/dream.ts": "a dream: one room of notes",
  "memory/coverage.ts": "nobody but the judgement model: the owner's vault, under what they allowed a friend to be told",
  "memory/learned.ts": "the owner's page",
  "memory/permits.ts": "which of the owner's notes a friend may be told, by their ids: no text",
  "memory/persona-aid.ts": "the persona's cards",
  "memory/pipeline.ts": "a review's changes",
  "memory/store.ts": "the reads themselves",
  "memory/used.ts": "用上了",
  "memory/waiting.ts": "nobody but the judgement model: a note that waits for its judgement, by itself",
  "memory/write.ts": "the reads and writes themselves",
  "messages/read.ts": "what a social reply could refer to, for its owner",
  "agents/external/chat.ts": "the owner's own desk session",
  "migrate.ts": "nobody: it only names the two tables, in what 172's Down drops",
  "accounts/erase.ts": "nobody: an erased account's notes are deleted by the erasure plan, which names their tables and reads no row",
  "words/plan.ts": "nobody: the list of what people write, by which its columns are locked, which names their tables and reads no row",
  // These three know of manners:
  "memory/passage.ts": "the passage of every reply: manners in the owner's own place alone",
  "memory/review.ts": "a review: manners in the owner's own conversation alone",
  "memory/routes.ts": "the owner's pages: their own manners, and whether a reply of their own chat fits",
};

describe("the shape of the code", () => {
  it("every file that reads notes is known, and only those that serve the owner's own place know of manners", () => {
    expect(naming(/\b(?:owner_notes|agent_notes)\b|\b(?:listOwnerNotes|listAgentNotes|listRoom|listRoomExact|listRoomVersioned|listRoomWith|readNote|notesFor|loadNotes|loadOwnRooms)\(/)).toEqual(Object.keys(READS_NOTES).sort());
    expect(naming(/from "(?:\.\.?\/)+(?:memory\/)?manners\.ts"/)).toEqual(["memory/passage.ts", "memory/pipeline.ts", "memory/review.ts", "memory/routes.ts"]);
  });

  it("one file names the two tables (and the migrations' own list); one thing of it is for a model, and one place puts that in a statement", () => {
    expect(naming(/agent_manner/)).toEqual(["accounts/erase.ts", "memory/manners.ts", "migrate.ts", "words/plan.ts"]);
    // (Two lists that every such table must be in name one of them once each, and read nothing of it: the erasure plan, by which its rows
    // are deleted, and the plan of what people write, by which its text is locked where it lies.)
    const lines = (file: string) => sources.find((s) => s.file === file)!.code.match(/.*agent_manner.*/g);
    expect(lines("accounts/erase.ts")).toEqual([expect.stringMatching(/^\s*\{ column: "agent_manners\.agent_id", act: "delete", /)]);
    expect(lines("words/plan.ts")).toEqual([expect.stringMatching(/^\s*\{ table: "agent_manners", columns: \["text"\], act: "whole", lock: "locked", /)]);
    expect(naming(/\bmannersSql\b/)).toEqual(["memory/manners.ts", "memory/passage.ts"]);
    expect(sources.find((s) => s.file === "memory/passage.ts")!.code.match(/mannersSql\(/g)).toHaveLength(1);
    // The rows with the owner's lines: the review that counts them, and the owner's own page (both through manners.ts itself).
    expect(naming(/\breadManners\b/)).toEqual(["memory/manners.ts", "memory/review.ts"]);
  });

  it("only a reply's own place and the owner's desk can ask for them, and only once the setting is on", () => {
    expect(naming(/\bmanners: config\.memory\.learn\.manner === "on"/)).toEqual(["agents/port-impl.ts", "memory/routes.ts"]);
    expect(naming(/loadOwnRooms\(q, agent, memory\.learn\.manner === "on" \? memory\.learn\.mannerAt : null\)/)).toEqual(["agents/external/chat.ts"]);
    expect(naming(/place: "(?:group|social)"[^}\n]*manners/)).toEqual([]);
  });

  it("were they handed to another place all the same, its passage does not say them", () => {
    const notes: PromptNotes = { owner: [], self: [{ text: "周四开会", updatedAt: new Date() }], hearsay: [], manners: ["回答短一点"] };
    expect(notesPassage(notes, "own", "UTC")).toContain(`{"own_notes":["周四开会"]}\n\n${NOTE}\n${MANNERS_HEADING}\n- "回答短一点"\n`);
    for (const place of ["group", "social"] as const) expect(notesPassage(notes, place, "UTC")).not.toMatch(/以前嫌过你的说法|回答短一点/);
    expect(notesPassage({ ...notes, manners: [] }, "own", "UTC")).toBe(notesPassage({ owner: notes.owner, self: notes.self, hearsay: [] }, "own", "UTC"));
  });

  it("the notes make room for them: over the passage's share every note is left out before one of them is, and what they take is counted", () => {
    const notes: PromptNotes = {
      owner: Array.from({ length: 20 }, (_, i) => ({ text: `第${i}件关于主人的事`.repeat(5), updatedAt: new Date(i) })),
      self: [],
      hearsay: [],
      manners: ["回答短一点，先说结论", "不要客套"],
    };
    const without = { ...notes, manners: [] };
    const room = 900;
    const kept = fitNotes(notes, "own", "UTC", "小周", room);
    expect([kept.fits, kept.notes.manners]).toEqual([false, notes.manners]);
    expect(kept.notes.owner.length).toBeLessThan(fitNotes(without, "own", "UTC", "小周", room).notes.owner.length);
    const tight = fitNotes(notes, "own", "UTC", "小周", 1);
    expect(tight.notes).toEqual({ owner: [], self: [], hearsay: [], manners: notes.manners });
  });
});

const gateway = scriptedGateway();
const { app, db } = useApp({
  env: { ...SITE_ENV, MEMORY: JSON.stringify({ learn: { manner: "on", mannerAt: { complaint: 0.7, wish: 0.6, form: 0.7, persona: 0.5 } } }) },
  models: gateway,
  agentWorker: false,
  memory: true,
  config: SOCIAL_ON,
});
afterEach(async () => {
  await closeAllSockets();
  expect(gateway.pending()).toBe(0);
});
let txn = 0;
const say = async (who: Actor, conv: string, text: string): Promise<void> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `mnp${++txn}` });
  if (sent.status !== 201) throw new Error(`say: ${sent.status} ${JSON.stringify(sent.json)}`);
};
/** What the Agent's reply to `text` was sent, whole. */
async function asked(who: Actor, conv: string, text: string): Promise<string> {
  await say(who, conv, text);
  const before = gateway.calls.length;
  gateway.reply("好的。");
  expect(await app.agentWorker.runOnce()).toBe(true);
  return JSON.stringify(gateway.calls.slice(before));
}

describe("what an owner said about whom to tell what", () => {
  it("is read by their own chat, the look at what they said there, their memory page and the question it is asked with, and by nothing else", () => {
    // (docs/design/2026-12-23-who-may-be-told.md: a table of its own, so that no place that reads notes meets it by accident.)
    expect(naming(/\btell_permits\b/)).toEqual(["accounts/erase.ts", "memory/coverage.ts", "memory/permits.ts", "migrate.ts", "words/plan.ts"]);
    expect(naming(/\blistPermits\b/)).toEqual(["agents/tell/tool.ts", "agents/tell/untell.ts", "memory/permits.ts", "memory/routes.ts"]);
    expect(naming(/\bunaskedOf\b/)).toEqual(["memory/coverage.ts", "memory/permits.ts"]);
  });
});

describe("what a reply pays for it", () => {
  it("not one statement: it comes with the read of the Agent's own notes, in its place", async () => {
    const owner = await signUp(app, "mnp_cost");
    const agent = (await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" }, persona: "简短地回答。" })) as { id: string; conversationId: string };
    // (What an Agent may mention once a week reads the notes too, after the reply: not what this counts.)
    const digest = app.deps.config.memory.learn.digest;
    app.deps.config.memory.learn.digest = "off";
    const original = pg.Client.prototype.query;
    const sent: string[][] = [];
    for (const manner of ["observe", "on"] as const) {
      app.deps.config.memory.learn.manner = manner;
      const texts: string[] = [];
      pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
        const q = args[0] as string | { text?: string };
        texts.push((typeof q === "string" ? q : (q.text ?? "")).replace(/\s+/g, " ").trim());
        return (original as (...a: unknown[]) => unknown).apply(this, args);
      } as typeof original;
      try {
        await asked(owner, agent.conversationId, "在吗");
        await app.realtime.idle();
      } finally {
        pg.Client.prototype.query = original;
      }
      sent.push(texts);
    }
    app.deps.config.memory.learn.digest = digest;
    const [observed, on] = sent as [string[], string[]];
    const reads = (texts: string[], of: string) => texts.filter((t) => t.startsWith("select") && t.includes(of));
    expect([reads(observed, "agent_manner").length, reads(observed, "from agent_notes").length]).toEqual([0, 1]);
    expect(reads(on, "agent_manner")).toEqual(reads(on, "from agent_notes"));
    expect(reads(on, "from agent_notes")).toHaveLength(1);
  });
});

describe("what each room's reply is really sent", () => {
  it("the owner's own conversation: the manner in force, never one still noticed; a group, the owner asking there too, and a visitor's conversation: nothing of it", async () => {
    const [owner, mia, ned] = [await signUp(app, "mnp_owner"), await signUp(app, "mnp_mia"), await signUp(app, "mnp_ned")];
    const agent = (await mustCreateAgent(app, owner, { handle: "mnp_bot", name: "小满", model: { source: "site", id: "fast" }, persona: "简短地回答。" })) as { id: string; handle: string; conversationId: string };
    // Each resting on a complaint of the owner's in their own conversation, at a score and a wording that count.
    await asked(owner, agent.conversationId, "别那么客气");
    const [complaint] = await saying(db, "别那么客气", "select id, body ->> 'text' as words from messages where conversation_id = $1", [agent.conversationId]);
    const put = (text: string, active: boolean) =>
      db.query(
        `with a as (insert into agent_manners (agent_id, direction, text, active_since, form) values ($1, 'tone', $2, ${active ? "now()" : "null"}, 0.9) returning id)
         insert into agent_manner_lines (manner_id, message_id, score) select a.id, $3::bigint, 0.9 from a`,
        [agent.id, text, complaint],
      );
    await put("MANNER-CANARY 说话直接些", true);
    await put("NOTICED-CANARY 活泼些", false);
    await db.query("insert into agent_notes (agent_id, text, vault) values ($1, 'OPEN-NOTE 周四开会', false)", [agent.id]);

    const own = await asked(owner, agent.conversationId, "在吗");
    expect([own.includes("MANNER-CANARY"), own.includes("NOTICED-CANARY"), own.includes("OPEN-NOTE")]).toEqual([true, false, true]);

    const g = await group(app, owner, "饭搭子", [mia, ned]);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    const social = await seedSocial(app, { owner, agentId: agent.id, visitor: mia });
    for (const [who, conv, text] of [[owner, g, `@${agent.handle} 在吗`], [mia, g, `@${agent.handle} 在吗`], [mia, social.conversationId, "在吗"]] as const) {
      const sent = await asked(who, conv, text);
      expect([conv === g ? "group" : "social", sent.includes("CANARY"), sent.includes(MANNERS_HEADING), sent.includes("OPEN-NOTE")]).toEqual([conv === g ? "group" : "social", false, false, true]);
    }
  });
});
