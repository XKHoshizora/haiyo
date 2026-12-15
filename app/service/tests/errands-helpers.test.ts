import { createHash } from "node:crypto";
import { beforeEach, describe, expect, test } from "vitest";
import { calledLastMinute, lockAccounts } from "../src/agents/runs.ts";
import type { calledLastMinute as CalledLastMinute, lockAccounts as LockAccounts } from "../src/agents/runs.ts";
import { lockAgents, lockAgentsOf } from "../src/agents/store.ts";
import type { Activity } from "../src/agents/runtime/port.ts";
import { loadConfig } from "../src/config.ts";
import { renderNotice } from "../src/conversations/system.ts";
import { seedDemo } from "../src/demo.ts";
import { withoutLinksAndCalls, withoutQuoted } from "../src/errands/text.ts";
import type { LineCode } from "../src/errands/types.ts";
import { attachmentsSql, CONTEXT_ONLY_KEYS, notReport, type SystemEvent } from "../src/messages/model.ts";
import { searchRows, type SearchRowsOptions } from "../src/messages/search.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent } from "./helpers/agents.ts";
import { seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { seedSocial, seedSocialAgents } from "./helpers/social.ts";

/** Errands Step 0, Task 0.3: the shared helpers (text, search options, the notices, the Agents' locks, `name_changed_at`). */
const { app, db } = useApp({ agentWorker: false });

describe("withoutQuoted", () => {
  test("each of the four pairs goes with its marks; nested pairs with the outermost; an opening mark nothing closes removes nothing", () => {
    expect(withoutQuoted("说「不要」了")).toBe("说了");
    expect(withoutQuoted("说『不要』了")).toBe("说了");
    expect(withoutQuoted("说“不要”了")).toBe("说了");
    expect(withoutQuoted('说"不要"了')).toBe("说了");
    expect(withoutQuoted("「a『b』c」")).toBe("");
    expect(withoutQuoted("x「a『b』c」y")).toBe("xy");
    expect(withoutQuoted("说“好")).toBe("说“好");
    expect(withoutQuoted('"a" b "c"')).toBe(" b ");
    // Fix round 1 (M1): an unclosed mark of another kind inside a closed pair is text; the outer pair still goes.
    expect(withoutQuoted("甲「他说“好」乙")).toBe("甲乙");
    expect(withoutQuoted('甲「a"b」乙')).toBe("甲乙");
    expect(withoutQuoted("甲『x「y』乙")).toBe("甲乙");
    // Same-kind nesting is counted; an inner pair of another kind goes with the outer one.
    expect(withoutQuoted("「a「b」c」d")).toBe("d");
    expect(withoutQuoted("“a「b」c”d")).toBe("d");
    // Other marks stay.
    expect(withoutQuoted("‘单引号’ 《书名》 (括号)")).toBe("‘单引号’ 《书名》 (括号)");
  });

  test("a block-quoted line goes, one inside a fenced code block stays, a > inside a line stays; line breaks are kept", () => {
    expect(withoutQuoted("第一行\n> 引用\n第三行")).toBe("第一行\n第三行");
    expect(withoutQuoted("  > 缩进的引用\n留下")).toBe("留下");
    expect(withoutQuoted("前\n \t> 缩进的引用\n留下")).toBe("前\n留下");
    // Fix round 1 (M2): only a FENCED code block keeps a `>` line; indented four columns or more, it is still a quote and goes.
    expect(withoutQuoted("\t> 引用\n留下")).toBe("留下");
    expect(withoutQuoted("前\n\n    > 引用\n留下")).toBe("前\n\n留下");
    expect(withoutQuoted("~~~\n> 代码里的\n~~~\n> 引用")).toBe("~~~\n> 代码里的\n~~~\n");
    expect(withoutQuoted("- ```\n  > 列表里的代码\n  ```")).toBe("- ```\n  > 列表里的代码\n  ```");
    expect(withoutQuoted("```\n> 代码里的\n```")).toBe("```\n> 代码里的\n```");
    expect(withoutQuoted("a > b")).toBe("a > b");
    expect(withoutQuoted("一\n\n二")).toBe("一\n\n二");
    expect(withoutQuoted("> 引用\n最后")).toBe("最后");
    expect(withoutQuoted("最前\n> 引用")).toBe("最前\n");
  });
});

describe("withoutLinksAndCalls", () => {
  test("neither the address nor the @ is left", () => {
    const out = withoutLinksAndCalls("看 https://x.example/p @mia");
    expect(out).not.toContain("x.example");
    expect(out).not.toContain("https");
    expect(out).not.toContain("@");
    expect(out).toContain("看");
  });
});

describe("notReport and CONTEXT_ONLY_KEYS", () => {
  test("as stated", () => {
    expect(notReport("m")).toBe("((m.body -> 'report') is distinct from 'true'::jsonb)");
    expect(CONTEXT_ONLY_KEYS).toEqual(["toolCalls", "material", "unkept"]);
  });

  test("Activity accepts ask", () => {
    const ask: Activity = "ask";
    expect(ask).toBe("ask");
  });
});

describe("searchRows' two options", () => {
  let a: Actor;
  let b: Actor;
  beforeEach(async () => {
    a = await signUp(app, "Alice");
    b = await signUp(app, "Bob");
  });
  const base = (conversationId: string): SearchRowsOptions => ({
    conversationIds: [conversationId],
    term: "钥匙",
    from: null,
    before: null,
    after: null,
    timeZone: "UTC",
    window: null,
    limit: 200,
  });

  test("without them the statement's text and parameters are what they were (recorded before the change)", async () => {
    let text = "";
    let params: unknown[] = [];
    const recording = { query: async (t: string, p: unknown[]) => ((text = t), (params = p), { rows: [] }) } as never;
    await searchRows(recording, "00000000-0000-4000-8000-000000000001", { ...base("00000000-0000-4000-8000-000000000002"), limit: 9 });
    // Several attachments in one message, step 0 (T1's S5 and S6; integrated by T4) rewords three parts of the statement — the kind
    // returned, every file's id and name (T0's attachmentsSql) in place of the one attachment, the names matched through 081's
    // message_file_names — each written out here exactly as it now reads and turned back into what it read before; anything else that
    // changes breaks the hash, which is the one recorded before errands.
    const rewordings: Array<[now: string, before: string]> = [
      ["m.sender_id, m.kind, m.body ->> 'text' as text,", "m.sender_id, m.body ->> 'text' as text,"],
      [
        // (IMG-17a, 2026-12-08: no longer only for a file message — an Agent's reply that carries a picture gives its file too.)
        `(select coalesce(jsonb_agg(jsonb_build_object('id', f ->> 'id', 'name', f ->> 'name') order by o), '[]'::jsonb)
               from jsonb_array_elements(${attachmentsSql("m")}) with ordinality as af (f, o)) as attachments,`,
        "case when m.kind = 'file' then m.body -> 'attachment' end as attachment,",
      ],
      ["or message_file_names(m.body) ilike $3", "or ((m.body -> 'attachment') ->> 'name') ilike $3"],
    ];
    for (const [now] of rewordings) expect([now.slice(0, 40), text.split(now).length - 1]).toEqual([now.slice(0, 40), 1]);
    const before = rewordings.reduce((t, [now, was]) => t.split(now).join(was), text);
    expect(createHash("sha256").update(before).digest("hex")).toBe("ebb9a993496678d846b98c4bfb0e9a113dfb70e872aa2a6084c3e833c2e2a7d6");
    expect(params).toHaveLength(15);
  });

  test("withoutReports leaves out a message whose body has report: true and keeps report: false; sentBy only that sender's", async () => {
    const agent = await mustCreateAgent(app, a);
    const own = agent.conversationId as string;
    // A's own conversation: A's messages, the Agent's, and two of the Agent's marked as reports (true, false); 12 and 105 in all.
    for (const total of [12, 105]) {
      await db.query("delete from messages where conversation_id = $1", [own]);
      const rows: Array<[number, string, Record<string, unknown>]> = [];
      for (let i = 1; i <= total; i++) {
        const body: Record<string, unknown> = { text: `钥匙 ${i}` };
        if (i === 3) body.report = true;
        if (i === 4) body.report = false;
        rows.push([i, i % 2 === 0 ? agent.id : a.id, body]);
      }
      for (const [seq, sender, body] of rows) {
        await db.query("insert into messages (conversation_id, seq, sender_id, kind, body) values ($1, $2, $3, 'text', $4)", [own, seq, sender, body]);
      }
      const seqs = async (o: Partial<SearchRowsOptions>) => (await searchRows(db, a.id, { ...base(own), ...o })).map((r) => Number(r.seq)).sort((x, y) => x - y);
      const all = await seqs({});
      expect(all).toHaveLength(total);
      expect(await seqs({ withoutReports: true })).toEqual(all.filter((s) => s !== 3));
      expect(await seqs({ sentBy: a.id })).toEqual(all.filter((s) => s % 2 === 1));
      expect(await seqs({ sentBy: agent.id as string, withoutReports: true })).toEqual(all.filter((s) => s % 2 === 0));
      expect(await seqs({ sentBy: b.id })).toEqual([]);
    }
  });
});

describe("renderNotice of the errands' four events", () => {
  const ROWS: Array<[LineCode, string]> = [
    ["done", "已办完"],
    ["withdrawn", "已撤回，没有发出。"],
    ["ended_self", "已结束。"],
    ["ended_other", "对方结束了这次对话。"],
    ["private", "没有发出：内容里有保险箱里的事。想让 小米 知道的话，再跟 小林 说一次，写明哪些可以说。"],
    ["expired", "等了 3 天没有新的回复，这次已结束。"],
    ["declined", "发不出去：现在不能和 小米 往来。"],
    ["needs_approval", "没有发出：已向 Bob 申请，同意后再让 小林 说一次。"],
    ["unavailable_other", "小米 现在回复不了，这次已结束。"],
    ["unavailable_self", "小林 现在没法继续，这次已结束。"],
    ["said", "小林 补充了一句"],
    ["asks_you", "小米 说要先问问你。"],
  ];

  test("each row of the plan's table with real names; an unknown code; a deleted target is 某人", async () => {
    const a = await signUp(app, "Alice");
    const b = await signUp(app, "Bob");
    const seeded = await seedErrand(app, { a, b, state: "open" });
    await db.query("update principals set display_name = case when id = $1 then '小林' else '小米' end where id = any(array[$1, $2]::uuid[])", [seeded.x, seeded.y]);
    const id = seeded.errand.id;
    const render = (e: SystemEvent) => renderNotice(db, seeded.own, e);
    expect(await render({ event: "errand", actorId: seeded.x, errandId: id })).toBe("托办：小林 去找 小米");
    expect(await render({ event: "errand_received", actorId: seeded.y, errandId: id })).toBe("Alice 的 小林 替 Alice 来找 小米 谈一件事");
    expect(await render({ event: "errand_vault", actorId: seeded.x, errandId: id, revision: 0 })).toBe("保险箱里有几条这次可能用得上");
    for (const [code, text] of ROWS) expect(await render({ event: "errand_line", actorId: seeded.x, errandId: id, code, n: 0 }), code).toBe(text);
    expect(await render({ event: "errand_line", actorId: seeded.x, errandId: id, code: "surprise" as LineCode, n: 0 })).toBe("托办有了新进展");
    // Fix round 2: only the table's own keys (an inherited `constructor` or `toString` is an unknown code).
    for (const code of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      expect(await render({ event: "errand_line", actorId: seeded.x, errandId: id, code: code as LineCode, n: 0 }), code).toBe("托办有了新进展");
    }
    await db.query("update agents set deleted_at = now() where principal_id = $1", [seeded.y]);
    expect(await render({ event: "errand", actorId: seeded.x, errandId: id })).toBe("托办：小林 去找 某人");
    expect(await render({ event: "errand_line", actorId: seeded.x, errandId: id, code: "unavailable_other", n: 0 })).toBe("某人 现在回复不了，这次已结束。");
    // An errand that is not there: every name 某人.
    expect(await render({ event: "errand", actorId: seeded.x, errandId: "00000000-0000-4000-8000-000000000000" })).toBe("托办：某人 去找 某人");
  });

  test("the expired sentence's 3 天 is the default lifetimeHours, 72 / 24", () => {
    const hours = loadConfig({ DATABASE_URL: "postgres://x/y", APP_ORIGIN: "http://localhost:5173", AUTH_SECRET: "x".repeat(32), PROVIDER_KEY_SECRET: "p".repeat(32) }).errands.lifetimeHours;
    expect(hours / 24).toBe(3);
    expect(ROWS.find(([c]) => c === "expired")![1]).toContain(`等了 ${hours / 24} 天`);
  });
});

describe("lockAgents and lockAgentsOf", () => {
  test("lockAgents([b, a]) on one connection and lockAgents([a, b]) on another: the second waits, both commit", async () => {
    const owner = await signUp(app, "Alice");
    const x = (await mustCreateAgent(app, owner)).id as string;
    const y = (await mustCreateAgent(app, owner)).id as string;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let firstHas!: () => void;
    const firstLocked = new Promise<void>((r) => (firstHas = r));
    const first = db.tx(async (t) => {
      await lockAgents(t, [y, x]);
      firstHas();
      await held;
    });
    await firstLocked;
    let secondDone = false;
    const second = db.tx(async (t) => {
      await lockAgents(t, [x, y]);
      secondDone = true;
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(secondDone).toBe(false);
    release();
    await first;
    await second;
    expect(secondDone).toBe(true);
    // An empty list does nothing.
    await db.tx((t) => lockAgents(t, []));
  });

  test("lockAgentsOf: two ids for an Agent↔Agent conversation (in id order), one for a person↔Agent one", async () => {
    const owner = await signUp(app, "Alice");
    const visitor = await signUp(app, "Bob");
    const x = (await mustCreateAgent(app, owner)).id as string;
    const y = (await mustCreateAgent(app, visitor)).id as string;
    const pair = await seedSocialAgents(app, { x, y });
    expect(await db.tx((t) => lockAgentsOf(t, pair.conversationId))).toEqual([x, y].sort());
    const person = await seedSocial(app, { owner, agentId: x, visitor });
    expect(await db.tx((t) => lockAgentsOf(t, person.conversationId))).toEqual([x]);
  });
});

describe("principals.name_changed_at at the three rename sites", () => {
  const changedAt = async (id: string) => (await db.query<{ at: Date }>("select name_changed_at as at from principals where id = $1", [id])).rows[0]!.at.getTime();
  const age = (id: string) => db.query("update principals set name_changed_at = now() - interval '30 days' where id = $1", [id]);

  test("a person's rename moves it; saving the same name leaves it", async () => {
    const a = await signUp(app, "Alice");
    await age(a.id);
    const old = await changedAt(a.id);
    expect((await api(app, a, "PATCH", "/api/me", { displayName: "Alice" })).status).toBe(200);
    expect(await changedAt(a.id)).toBe(old);
    expect((await api(app, a, "PATCH", "/api/me", { displayName: "艾丽斯" })).status).toBe(200);
    expect(await changedAt(a.id)).toBeGreaterThan(old + 29 * 86_400_000);
  });

  test("an Agent's rename moves it; saving the same name leaves it", async () => {
    const a = await signUp(app, "Alice");
    const agent = await mustCreateAgent(app, a, { name: "小林" });
    await age(agent.id);
    const old = await changedAt(agent.id);
    expect((await api(app, a, "PATCH", `/api/agents/${agent.id}`, { name: "小林" })).status).toBe(200);
    expect(await changedAt(agent.id)).toBe(old);
    expect((await api(app, a, "PATCH", `/api/agents/${agent.id}`, { name: "小米" })).status).toBe(200);
    expect(await changedAt(agent.id)).toBeGreaterThan(old + 29 * 86_400_000);
  });

  test("the demo's rewrite of its account's name moves it", async () => {
    const seed = (name: string) => seedDemo(app.deps.db, app.deps.config, app.auth, { email: "review@example.test", password: "pw-review-0000", name });
    await seed("Reviewer");
    const { rows } = await db.query<{ id: string }>("select id from principals where handle = 'app_review'");
    const id = rows[0]!.id;
    await age(id);
    const old = await changedAt(id);
    await seed("Reviewer Two");
    expect(await changedAt(id)).toBeGreaterThan(old + 29 * 86_400_000);
  });
});

describe("fix round 2: agents/runs.ts exports lockAccounts and calledLastMinute (A3 imports them)", () => {
  test("the signatures; a caller's count is 0, then 1 after one run on another's Agent in the others lane", async () => {
    const signatures: [typeof LockAccounts, typeof CalledLastMinute] = [lockAccounts, calledLastMinute];
    expect(signatures.map((f) => f.length)).toEqual([2, 2]);
    const a = await signUp(app, "Alice");
    const b = await signUp(app, "Bob");
    const y = (await mustCreateAgent(app, b)) as { id: string; conversationId: string };
    expect(await db.tx(async (t) => (await lockAccounts(t, [b.id, a.id, a.id]), calledLastMinute(t, a.id)))).toBe(0);
    await db.query(
      "insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane) values ('reply', 'queued', $1, $2, $3, $4, 'others')",
      [y.conversationId, y.id, b.id, a.id],
    );
    expect(await db.tx((t) => calledLastMinute(t, a.id))).toBe(1);
    expect(await db.tx((t) => calledLastMinute(t, b.id))).toBe(0);
  });
});
