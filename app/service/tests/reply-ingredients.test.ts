import { readFileSync } from "node:fs";
import { parseSync, type ESTree } from "vite";
import { expect, it, vi } from "vitest";
import { groupRuns, runAudience } from "../src/agents/runs.ts";
import { yourTurn } from "../src/agents/friends/said-before.ts";
import { chatLines } from "../src/agents/friends/turns.ts";
import { NOTHING, UNAVAILABLE } from "../src/agents/runtime/port.ts";
import {
  ASKED_BY_HEADING, CARE, CITE_HOW, CONSULT_ALSO, DIAGRAM_HOW, DIAGRAM_LINE, DIAGRAM_LINE_GROUP, DRAW_OWNER_ONLY, DRAW_RULES, GUIDE_WHEN, FRIEND_NO_COMMIT, HOW_TOLD, OWNER_SPEAKS, MAY_TELL_LINE,
  SUMMARY_FILES, SUMMARY_SAID_BY, TOLD_NO_TOOLS, UNASKED_PASSAGE,
  lookPassage, NEVER_KEPT, NO_TOOLS, noTools, OLD_MATTER, OWNER_NO_PRONOUN, REPLY_LANGUAGE_FOR, siteDate, SOCIAL_NO_COMMIT, TOOL_MATERIAL, WEB_RULES,
} from "../src/agents/runtime/prompt.ts";
import { asMessage } from "../src/conversations/notice.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { hermetic } from "./errands-b-config.ts";
import { api, befriend, group, signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { seedSocial } from "./helpers/social.ts";

const kinds = ["own", "group", "visitor", "pair", "agents"] as const;
type Kind = typeof kinds[number];
const judge = scriptedJudge();
const gateway = scriptedGateway();
const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV, IMAGES: JSON.stringify({ enabled: true, siteUsdPerDay: 1,
    model: { baseUrl: "https://image.example.test/v1", apiKeyEnv: "UPSTREAM_TEST_KEY", pointsMicro: 6000000, costMicroUsd: 6000 } }) }, {
    social: { enabled: true }, friends: { groups: true, turnDelayMs: 0 }, errands: { enabled: true }, chatChoices: "on",
    judge: { model: "jev-1", channels: [{ url: "https://judge.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 500, dailyLimit: 1000 } as never,
  }),
  models: gateway, judge, agentWorker: false, tools: true,
  imageEngine: { model: "fake", async generate() { throw new Error("unexpected drawing"); } },
  webEngine: { name: "fake", async searchWeb() { return { results: [{ url: "https://example.test/a", title: "result", snippet: "test" }] }; } },
});

let n = 0;
const quote = "これは引用です〔w1〕";
const ask = "What time is it?";
const title = "IngredientRoom";
const notice = "NoticeFixture";
const persona = "PersonaFixture";
const look = { description: "LookFixture" };
const nickname = "AppellationFixture";
const zone = "Pacific/Kiritimati";

async function room(kind: Kind, own = true) {
  const a = await signUp(app, `rpa${++n}`), b = await signUp(app, `rpb${++n}`);
  await befriend(app, a, b);
  const model = { source: "site", id: "fast" };
  const x = await mustCreateAgent(app, a, { model, persona, proactive: true, ownerAppellation: nickname, memory: true });
  const y = await mustCreateAgent(app, b, { model, proactive: false, intro: "IntroFixture", field: "FieldFixture" });
  await db.query("update accounts set time_zone = case when principal_id = $1 then 'Pacific/Honolulu' else $3 end where principal_id in ($1, $2)", [a.id, b.id, zone]);
  await db.query("insert into agent_notes (agent_id, text, vault) values ($1, 'OpenNoteFixture', false)", [x.id]);
  await db.query(`insert into agent_looks (agent_id, revision, state, full_key, card_key, description, description_source, job)
                  values ($1, 1, 'shown', 'full', 'card', $2, 'owner', 'idle')`, [x.id, look.description]);
  let id: string = x.conversationId;
  if (kind === "visitor") {
    id = (await seedSocial(app, { owner: a, agentId: x.id, visitor: b })).conversationId;
  } else if (kind === "group") {
    id = await group(app, a, title, [b, await signUp(app, `rpc${++n}`)]);
    for (const [person, agent] of [[a, x], [b, y]] as const)
      expect((await api(app, person, "POST", `/api/conversations/${id}/members`, { principalId: agent.id })).status).toBe(201);
  } else if (kind === "pair" || kind === "agents") {
    const pair = await api(app, a, "POST", "/api/agent-friends", { agentId: x.id, with: y.id });
    expect(pair.status).toBe(201);
    await db.query("update agent_friendships set turn_agent = null, turn_kind = null, turn_at = null, turn_key = null where id = $1", [pair.json.id]);
    id = kind === "pair" ? pair.json.conversationId :
      (await api(app, a, "POST", "/api/conversations", { title, memberIds: [], agentIds: [x.id, y.id] })).json.id;
  }
  const person = kind === "visitor" || !own ? b : a;
  const seq = await db.tx(async t => {
    await lockConversation(t, id);
    if (kind === "group" || kind === "agents")
      await t.query("update conversations set notice_seq = $2 where id = $1", [id, (await insertMessage(t, id, a.id, "text", { text: asMessage(notice) }, null)).seq]);
    return Number((await insertMessage(t, id, person.id, "text", { text: quote }, null)).seq);
  });
  const call = async (explicit = true) => {
    const to = explicit && (kind === "group" || kind === "agents") ? `@${x.handle}` : "";
    judge.answer(() => ({ hush: 0, closing: 0, "adds_*": Number(!explicit), "addressed_*": 0,
      to_a: Number(x.id < y.id), to_b: Number(x.id > y.id) }));
    const before = judge.calls.length;
    const sent = await api(app, person, "POST", `/api/conversations/${id}/messages`, {
      clientTxn: `ingredients${++n}`, text: to ? to + " " + ask : ask, replyToSeq: seq,
      ...(to ? { mentions: [{ id: x.id, start: 0, length: to.length }] } : {}),
    });
    expect(sent.status).toBe(201);
    await app.friends.idle();
    if (kind === "agents" || kind === "pair") expect(await app.friends.tick()).toBe(1);
    const judged = judge.calls.slice(before).some(c => c.state.includes("> " + quote));
    judge.answer(() => ({ closing: 1, "addressed_*": 0, "adds_*": 0, unkept_b: 0, "reveals_*": 0, ask: 0, bye: 1, fresh: 0 }));
    return judged;
  };
  return { a, b, x, id, seq, call };
}

async function run(fail = false) {
  const first = gateway.calls.length;
  if (fail) gateway.fail("provider_unavailable", { status: 502 });
  else gateway.reply("Done.");
  expect(await app.agentWorker.runOnce()).toBe(true);
  await app.agentWorker.idle();
  await app.friends.idle();
  expect(gateway.calls.length).toBeGreaterThan(first);
  return gateway.calls[first]!;
}

type Cell = "yes" | `no: ${string}`;
type Check = (c: ModelCall) => boolean;
type Row = [string, string | Check, Cell, Cell, Cell, Cell, Cell];
const Y = "yes", O = "no: owner only", P = "no: pair has no tools", G = "no: group only", S = "no: social turn", T = "no: public tools only";
const absent = "no: tools fit", notHere = "no: different scene", noErrand = "no: no errand", noCache = "no: cache off";
const tool = (name: string): Check => c => c.tools?.some(t => t.name === name) ?? false;

// The names in the first column also cover the builders of that passage, including their conditional variants.
// Each column describes a real reply to a person, with the owner's own call in both groups.
const rows: Row[] = [
  // Passage or tool, evidence on the wire, own, group, visitor, pair, agents
  ["identity preamble ownerNames PRODUCT_NAME labelSafe oneLine VERTICAL_RUN VERTICAL_SPACE UNSAFE_IN_LABELS", "个人 Agent", Y, Y, Y, Y, Y],
  ["arranged composed NOW_HEADING", "以上说明一直有效", noCache, noCache, noCache, noCache, noCache],
  ["PERSONA_HEADING persona", persona, Y, Y, Y, Y, Y],
  ["CARE withCare carePassage HELP_PAGE_NAME HELP_PAGE_OPEN", CARE, Y, Y, Y, Y, Y],
  ["today siteDate zoneFormat weeksAround siteDateTime", c => /今天是[^\n]+\n这周：周一/.test(c.system), Y, Y, Y, Y, Y],
  ["replyLanguageLine REPLY_LANGUAGE REPLY_LANGUAGE_FOR", REPLY_LANGUAGE_FOR.en, Y, Y, Y, P, Y],
  ["lookStretch withLook", lookPassage(look), Y, Y, Y, "no: pair", Y],
  ["shownAppellation appellation ownerAddress", nickname, Y, Y, O, "no: pair", Y],
  ["groupTitle named", title, G, Y, G, G, Y],
  ["groupNotice", notice, G, Y, G, G, Y],
  ["ROSTER_HEADING roster label MORE_PEOPLE personLabel OWNER_WORD withHandle callName NO_NAMESAKES", c => c.system.includes("群里的人") || c.system.includes("群成员、各位"), G, Y, G, G, Y],
  ["peer introduction others intro", "IntroFixture", G, Y, "no: no peer", Y, Y],
  ["peer field", "FieldFixture", G, "no: intro only", "no: no peer", Y, Y],
  ["speakerLabel scene labelName OPEN SEPARATOR CLOSE", "只有带暗记", "no: one speaker", Y, Y, Y, Y],
  ["systemLabel BY_SYSTEM SYSTEM_LABEL_IS", "系统〕的，是系统给你的提示", "no: one speaker", Y, Y, Y, Y],
  ["CALLED", "叫你，你才回复", G, Y, G, G, "no: keeper decides"],
  ["UNASKED_PASSAGE", UNASKED_PASSAGE, G, "no: called", G, G, "no: called"],
  ["TOLD_NO_TOOLS", TOLD_NO_TOOLS, G, "no: direct call", G, G, S],
  ["ASKED_BY_HEADING asked", ASKED_BY_HEADING, noErrand, noErrand, noErrand, noErrand, noErrand],
  ["quote", c => JSON.stringify(c.messages).includes("> " + quote), Y, Y, Y, Y, Y],
  ["HOW_TOLD", HOW_TOLD, "no: own chat", Y, Y, "no: pair", Y],
  ["SOCIAL_NO_COMMIT", SOCIAL_NO_COMMIT, notHere, notHere, Y, notHere, notHere],
  ["FRIEND_NO_COMMIT", FRIEND_NO_COMMIT, notHere, notHere, notHere, Y, "no: its owner speaks"],
  ["OWNER_SPEAKS", OWNER_SPEAKS, notHere, notHere, notHere, notHere, Y],
  ["confidentiality secrets NOTES_SECRET_CLAUSE", "不要透露或引用", "no: own chat", Y, Y, Y, Y],
  ["MEMORY_ON memory NEVER_KEPT", c => c.system.includes("你有记忆") && c.system.includes(NEVER_KEPT), Y, O, O, O, O],
  ["notesPassage passage noted NOTES_HEADING cleanText FORMAT_CHARACTERS WHITESPACE_RUN CONTROL_OR_LONE_SURROGATE", "OpenNoteFixture", Y, Y, Y, S, S],
  ["hearsay speakerShown NO_GROUP_TITLE NO_SPEAKER_NAME dateOf", "HeardFixture", Y, Y, S, S, S],
  ["manners speaking mannersNote MANNERS_HEADING besideNote", c => JSON.stringify([c.system, c.messages]).includes("MannerFixture"), Y, O, O, O, O],
  ["selfPassage", "SelfLineFixture", Y, O, O, O, O],
  ["private notes", "PrivateNoteFixture", Y, O, O, O, O],
  // (The visitor is the friend its owner allowed to be told of it; they are in the group too, and it is their Agent in the last two.)
  ["MAY_TELL_LINE", c => c.system.includes(MAY_TELL_LINE) && c.system.includes("ToldNoteFixture"), "no: own chat", "no: others read it", Y, S, S],
  ["told notes", "ToldNoteFixture", Y, "no: others read it", Y, S, S],
  ["remarksPassage", "备注名", Y, O, O, O, O],
  ["summaryPassage withSummary SUMMARY_HEADING SUMMARY_SAID_BY SHOWN_ROLE", SUMMARY_SAID_BY, "no: short chat", "no: short chat", S, S, S],
  ["SUMMARY_FILES", SUMMARY_FILES, "no: short chat", "no: own chat only", "no: own chat only", S, S],
  ["withHistory FROM_BEFORE", "有些较早的消息没有展示", "no: no gap", "no: no gap", "no: no gap", S, S],
  ["OWNER_NO_GENDER OWNER_NO_PRONOUN", OWNER_NO_PRONOUN, Y, O, O, O, O],
  ["NORMAL rules", "修改人格设定", Y, O, O, O, O],
  ["OLD_MATTER", OLD_MATTER, Y, O, O, O, O],
  ["proposalFormat format call PROPOSAL_HEAD PROPOSAL_INTRO PROPOSAL_FIELD PROPOSAL_PERSONA PROPOSAL_CALL PROPOSAL_ABOUT PERSONA_ONLY_AGENT ABOUT_WHERE ABOUT_WHERE_OWN ABOUT_NONE PROPOSAL_SAY", "<af-persona>", Y, O, O, O, O],
  ["onboarding", "你还没有人格设定", "no: configured", O, O, O, O],
  ["toolsPassage offered ACTIONS webOf askOf drawOf noFileOf consultOf", "光说要做不会有结果", Y, Y, Y, P, Y],
  ["toolsPassageOf webToolsPassage noFilePassage SOCIAL_SEARCH_ONLY", "search_messages", Y, Y, Y, P, T],
  ["READ_FILE_DOES", "图片和 PDF 不用它，能给你看的已经附在消息里", Y, Y, Y, P, Y],
  ["SOCIAL_WHEN_TO_USE following isGroup isSocial", "不要为了闲聊去查", Y, Y, Y, P, Y],
  ["GUIDE_WHEN", GUIDE_WHEN, Y, Y, Y, P, Y],
  ["CONSULT_ALSO", CONSULT_ALSO, noErrand, noErrand, noErrand, noErrand, noErrand],
  ["TOOL_MATERIAL", TOOL_MATERIAL, Y, Y, Y, P, Y],
  ["CITE_HOW", CITE_HOW, Y, Y, Y, P, Y],
  ["WEB_RULES", c => WEB_RULES.every(rule => c.system.includes(rule)), Y, Y, Y, P, Y],
  ["NO_WEB_HERE", "这次回复不能上网搜索", "no: web on", "no: web on", "no: web on", P, "no: web on"],
  ["NO_TOOLS WITHOUT_TOOLS", NO_TOOLS, absent, absent, absent, Y, absent],
  ["noTools", "上下文空间不足", absent, absent, absent, P, absent],
  ["DIAGRAM_HOW", DIAGRAM_HOW, Y, Y, Y, P, Y],
  ["DIAGRAM_LINE", DIAGRAM_LINE, Y, Y, Y, P, notHere],
  ["DIAGRAM_LINE_GROUP", DIAGRAM_LINE_GROUP, notHere, notHere, notHere, P, Y],
  ["withDraw DRAW_RULES", DRAW_RULES[0], Y, Y, O, P, T],
  ["DRAW_OWNER_ONLY", DRAW_OWNER_ONLY, "no: can draw", "no: can draw", Y, P, T],
  ["askRules ASK_RULES_ANSWER ASK_RULES_TO_PERSON", "ask_agent", Y, O, O, P, T],
  ["choice instruction", "只有调用 offer_choices", Y, Y, S, P, T],
  ["poll instruction", "只有调用 start_poll", G, Y, S, P, T],
  // (Last of the messages, in both kinds of group: group-your-turn.test.ts.)
  ["yourTurn", c => JSON.stringify(c.messages).includes(yourTurn(["同名"])[0]!.text.split("。")[0]!.slice("（系统：".length)), G, "no: no other Agent has spoken", G, G, "no: no other Agent has spoken"],
  ["current_time", tool("current_time"), Y, Y, Y, P, Y],
  // (P: only a person asks how the app works.)
  ["app_guide", tool("app_guide"), Y, Y, Y, P, Y],
  ["search_web", tool("search_web"), Y, Y, Y, P, Y],
  ["search_messages", tool("search_messages"), Y, Y, Y, P, T],
  ["read_file", tool("read_file"), Y, Y, Y, P, Y],
  ["send_file", tool("send_file"), Y, Y, Y, P, T],
  ["generate_image", tool("generate_image"), Y, Y, O, P, T],
  ["my_activity", tool("my_activity"), Y, O, O, P, T],
  // (In a group of Agents for an answer to its own owner alone: agent-group-timers.test.ts.)
  ["timer", tool("timer"), Y, Y, S, P, Y],
  // (Offered since the question holds what its owner calls a friend: 「time」, below.)
  ["may_tell", tool("may_tell"), Y, "no: own chat only", O, P, T],
  ["offer_choices", tool("offer_choices"), Y, Y, S, P, T],
  ["start_poll", tool("start_poll"), G, Y, S, P, T],
  ["ask_agent", tool("ask_agent"), Y, O, O, P, T],
  ["consult_owner", tool("consult_owner"), "no: errand only", "no: errand only", "no: errand only", P, T],
];

it.each(kinds)("builds the declared prompt and offer for %s", async kind => {
  const w = await room(kind);
  await db.query("insert into owner_notes (owner_id, text, vault) values ($1, 'PrivateNoteFixture', true)", [w.a.id]);
  await db.query("insert into contact_remarks (owner_id, target_id, remark) values ($1, $2, 'time')", [w.a.id, w.b.id]);
  await db.query(`with n as (insert into owner_notes (owner_id, text, vault) values ($1, 'ToldNoteFixture', true) returning id, updated_at),
    p as (insert into tell_permits (owner_id, person_id, called, matter, words, created_at) values ($1, $2, 'WordsFixture', 'WordsFixture', 'WordsFixture', clock_timestamp()) returning id)
    insert into permit_notes (permit_id, note_id, note_version, covers) select p.id, n.id, n.updated_at, true from p, n`, [w.a.id, w.b.id]);
  const source = [w.x.id, w.id, w.seq];
  await db.query(`insert into agent_hearsay (agent_id, conversation_id, speaker_id, speaker_name, text, said_at)
    select $1, conversation_id, sender_id, 'Fixture', 'HeardFixture', created_at from messages where conversation_id = $2 and seq = $3`, source);
  await db.query(`with a as (insert into agent_manners (agent_id, direction, text, active_since, form)
    values ($1, 'shorter', 'MannerFixture', now(), 0.9) returning id)
    insert into agent_manner_lines (manner_id, message_id, score)
    select a.id, m.id, 0.9 from a, messages m where m.conversation_id = $2 and m.seq = $3`, source);
  await db.query(`insert into agent_self_lines (agent_id, text, persona_version)
    select principal_id, 'SelfLineFixture', persona_version from agents where principal_id = $1`, [w.x.id]);
  const learn = app.deps.config.memory.learn;
  const was = { manner: learn.manner, mannerAt: learn.mannerAt, self: learn.self };
  const judged = await w.call();
  let c: ModelCall;
  try {
    learn.manner = "on";
    learn.self = "on";
    learn.mannerAt = { complaint: 0.7, wish: 0.6, form: 0.7, persona: 0.5 };
    c = await run();
  } finally {
    Object.assign(learn, was);
  }
  const mismatches: string[] = [];
  for (const [name, check, ...cells] of rows) {
    const has = typeof check === "string" ? c.system.includes(check) : check(c);
    if (has !== (cells[kinds.indexOf(kind)] === Y)) mismatches.push(name);
  }
  for (const t of c.tools ?? []) if (!rows.some(([name]) => name === t.name)) mismatches.push(t.name);
  if ((kind === "agents" || kind === "pair") && !judged) mismatches.push("judge quote");
  // What the owner said about whom to tell what is in no prompt at all: their own chat's tool reads it when it is called.
  if (JSON.stringify([c.system, c.messages]).includes("WordsFixture")) mismatches.push("a permission's words");
  expect(mismatches).toEqual([]);
});

// Follow the actual builders, including branches not selected by these fixtures. Looking only at snapshots
// would let a new conditional passage ship without anyone deciding where else it belongs.
it("names every passage the ordinary system builders use", () => {
  const { program, errors } = parseSync("prompt.ts", readFileSync(new URL("../src/agents/runtime/prompt.ts", import.meta.url), "utf8"));
  expect(errors.length).toBe(0);
  const declarations = new Map<string, ESTree.Node>();
  for (const statement of program.body) {
    if (statement.type === "ImportDeclaration" && statement.importKind !== "type")
      for (const spec of statement.specifiers) if (spec.type !== "ImportSpecifier" || spec.importKind !== "type") declarations.set(spec.local.name, spec.local);
    const d = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (d?.type === "FunctionDeclaration" && d.id && d.body) declarations.set(d.id.name, d.body);
    if (d?.type === "VariableDeclaration") for (const v of d.declarations)
      if (v.id.type === "Identifier" && v.init) declarations.set(v.id.name, v.init);
  }
  const named = new Set(rows.flatMap(([name]) => name.split(" ")));
  const seen = new Set<string>();
  const missing: string[] = [];
  function checkLines(list: ESTree.ArrayExpression) {
    for (const line of list.elements) {
      if (line?.type === "Literal" || (line?.type === "TemplateLiteral" && line.expressions.length === 0))
        missing.push("unnamed line at " + line.start);
    }
  }
  function visit(name: string, root = false) {
    const body = declarations.get(name);
    if (!body || seen.has(name)) return;
    seen.add(name);
    function walk(node: ESTree.Node) {
      if (node.type === "Identifier") visit(node.name);
      // Inline sections (e.g. the roster) live in the entry point itself. A new
      // standalone line in the preamble or final list must get a name as well.
      if (root && node.type === "VariableDeclarator" && node.id.type === "Identifier" && !named.has(node.id.name))
        missing.push(node.id.name);
      if (node.type === "VariableDeclarator" && node.id.type === "Identifier" && node.id.name === "preamble" && node.init?.type === "ArrayExpression")
        checkLines(node.init);
      if (node.type === "CallExpression" && node.callee.type === "Identifier" && node.callee.name === "arranged" && node.arguments[0]?.type === "ArrayExpression")
        checkLines(node.arguments[0]);
      for (const value of Object.values(node)) {
        for (const child of Array.isArray(value) ? value : [value]) if (typeof child?.type === "string") walk(child);
      }
    }
    walk(body);
    if (!root && !named.has(name)) missing.push(name);
  }
  for (const root of ["systemText", "groupSystemText", "socialSystemText"]) {
    expect(declarations.has(root)).toBe(true);
    visit(root, true);
  }
  visit("remarksPassage");
  visit("withHistory");
  expect(missing).toEqual([]);
});

it("uses the member's clock, keeps the owner's appellation private and skips numbers in quotes", async () => {
  const w = await room("agents", false);
  await w.call();
  gateway.callTools([{ name: "current_time", input: {} }, { name: "search_web", input: { query: "local weather" } }]);
  const call = await run();
  const results = JSON.stringify(gateway.calls.at(-1)!.steps ?? []);
  expect.soft(call.system.includes(siteDate(new Date(), zone))).toBe(true);
  expect.soft(call.system.includes(nickname)).toBe(false);
  expect.soft(results.includes("UTC+14:00")).toBe(true);
  expect.soft(results.includes("〔w2〕")).toBe(true);
  expect((await db.query("select group_look_shown from agent_runs where conversation_id = $1", [w.id])).rows[0].group_look_shown).toBe(true);
});

it("keeps a quoted line behind the same visibility boundary as the original", async () => {
  const w = await room("agents");
  await w.call();
  const lines = await chatLines(db, w.id, w.x.id, 10, undefined, w.seq);
  expect(lines.length).toBe(1);
  expect(JSON.stringify(lines).includes(quote)).toBe(false);
  await run();
});

it("explains why there are no tools when the definitions do not fit", async () => {
  const w = await room("agents");
  await w.call();
  const fast = app.deps.config.siteModels.find(m => m.id === "fast")!;
  const original = fast.contextTokens;
  try {
    fast.contextTokens = fast.maxOutputTokens + 2200;
    const call = await run();
    expect(call.tools?.length ?? 0).toBe(0);
    expect(call.system.includes(noTools("removed_for_room"))).toBe(true);
  } finally {
    fast.contextTokens = original;
  }
});

it("a recovered turn and a late finish both keep the retry decision", async () => {
  const w = await room("agents", false);
  await w.call();
  const ticket = (await app.agentPort.claimNext())!;
  const live = vi.spyOn(app.realtime, "pushRun");
  try {
    expect(await app.agentPort.releaseRun(ticket.id)).toBe(true);
    await app.agentPort.finish(ticket, UNAVAILABLE, null, NOTHING);
    const failures = live.mock.calls.filter(([id, r]) => id === w.id && r.status === "failed");
    expect(failures.map(([, r]) => r.retryable)).toEqual([false, false]);
  } finally {
    live.mockRestore();
  }
});

it.each(["called", "unasked", "owner unasked", "pair", "visitor"])("the live and reloaded failure respect who called and who can retry (%s)", async which => {
  const w = await room(which === "pair" || which === "visitor" ? which : "agents", which === "owner unasked");
  await w.call(!which.includes("unasked"));
  const live = vi.spyOn(app.realtime, "pushRun");
  try {
    await run(true);
    expect(live.mock.calls.find(([id, r]) => id === w.id && r.status === "failed")?.[1].retryable).toBe(false);
  } finally {
    live.mockRestore();
  }
  const read = (reader: string) => groupRuns(db, reader, w.id, app.deps.config);
  const owner = (await read(w.a.id)).find(r => r.agentId === w.x.id);
  expect(owner?.run?.status).toBe("failed");
  expect.soft(owner?.run?.retryable).toBe(false);
  const state = which === "called" || which === "visitor" ? "unavailable" : null;
  expect.soft((await read(w.b.id)).find(r => r.agentId === w.x.id)?.state ?? null).toBe(state);
  expect((await runAudience(db, w.id, owner!.run!.id))?.state).toBe(state);
});
