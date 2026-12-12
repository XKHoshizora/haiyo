import { randomUUID } from "node:crypto";
import http from "node:http";
import type net from "node:net";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ROLES } from "../src/admin/permissions.ts";
import { buildApp, imageEngineOf, webEngineOf } from "../src/app.ts";
import { sendMail } from "../src/auth/mailer.ts";
import { createJudge } from "../src/judge/client.ts";
import { modelsUsable, resolveModel } from "../src/models/resolve.ts";
import { sealKey, sealSiteKey } from "../src/providers/crypto.ts";
import { ProviderCallError, type ProbeTarget, type ProviderProbe } from "../src/providers/probe.ts";
import { NO_ANSWER_FLOOR, useApp } from "./helpers/harness.ts";
import { ADMIN_ENV, clearOperators, enrolledOwner, parsedLines, type Answer, type Owner } from "./helpers/operators.ts";

/**
 * 外部服务, service side (docs/design/2026-12-09-admin-external-services.md, with its revisions 2 and 3): the site's keys for outside
 * services kept in the back office, each for ONE use (a slot). `secret.set`, `secret.clear` and `secret.test` through the dispatcher,
 * the page's read (`GET /api/admin/secrets`), and every reader of such a key on a running app — a site model, a judgement channel, web
 * search, the picture engine, the mail — taking the key set for ITS use at its NEXT call, with no restart, and the deployment variable
 * again once it is cleared. Uses that read one variable share it only until one is given a key of its own. And where the typed value may be: in
 * the sealed row, and nowhere else.
 *
 * This file's configuration, by use (the ids are stable — revision 3b: a chat-model key's is its variable's name, a channel's its host):
 *   chat_models:EXTSVC_MODEL_KEY          models "fast" and "deep"   variable EXTSVC_MODEL_KEY   (set)
 *   chat_models:EXTSVC_SHARED_KEY         model "other"              variable EXTSVC_SHARED_KEY  (set)   — three uses read this one variable
 *   judge:judge.example.test              the main channel           variable EXTSVC_JUDGE_KEY   (empty: that the app starts at all is revision 2 §2)
 *   judge:judge-spare.example.test        the spare channel          variable EXTSVC_SHARED_KEY
 *   image                                 the picture engine         variable EXTSVC_SHARED_KEY
 *   web_search                            Exa                        variable WEB_SEARCH_API_KEY (empty)
 *   mail                                  Resend (a local stand-in)  variable RESEND_API_KEY     (set; the mail's own, fixed)
 */
const MODEL_KEY = "EXTSVC_MODEL_KEY";
const SHARED_KEY = "EXTSVC_SHARED_KEY";
const JUDGE_KEY = "EXTSVC_JUDGE_KEY";
const WEB_KEY = "WEB_SEARCH_API_KEY";

const C1 = `chat_models:${MODEL_KEY}`;
const C2 = `chat_models:${SHARED_KEY}`;
const J1 = "judge:judge.example.test";
const J2 = "judge:judge-spare.example.test";
const IMAGE = "image";
const WEB = "web_search";
const MAIL = "mail";

const FROM_VARIABLE = "sk-variable-MODEL-0000-Vv11";
const FROM_SHARED = "sk-variable-SHARED-0000-Ss22";
const FROM_MAIL = "re_variable-MAIL-0000-Rr33";
/** What the owner types: recognisable, so that it can be looked for everywhere afterwards. */
const TYPED = "sk-extsvc-TYPED-VALUE-q7Zm4T9x";

const SITE_MODEL = {
  id: "fast",
  label: "Fast",
  tier: "free",
  protocol: "openai_chat",
  baseUrl: "https://gateway.example.test/v1",
  apiKeyEnv: MODEL_KEY,
  model: "fast-1",
  inputMicroPerToken: 1,
  outputMicroPerToken: 3,
  maxOutputTokens: 2048,
  contextTokens: 32000,
  vision: false,
  pdf: false,
  reasoning: ["low", "high"],
};

/** What the provider probe was asked, and what it answers (default: the key is accepted). */
const probed: ProbeTarget[] = [];
let probeAnswer: (target: ProbeTarget) => void = () => {};
const providerProbe: ProviderProbe = {
  test: async (target) => {
    probed.push(target);
    probeAnswer(target);
  },
  listModels: async () => [],
};

/**
 * A local stand-in for the mail service (Resend): what each request was, and its key. A mail sent (`POST /emails`) is accepted; the
 * domain listing a key's test reads (`GET /domains`) answers `domains` (default: the list, as for a key with full access).
 */
const mailSeen: Array<{ method: string; path: string; key: string }> = [];
let domains: { status: number; body: unknown } = { status: 200, body: { object: "list", has_more: false, data: [] } };
const mailService = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    mailSeen.push({ method: req.method ?? "", path: req.url ?? "", key: String(req.headers.authorization ?? "").replace(/^Bearer /, "") });
    const answer = req.method === "GET" && req.url === "/domains" ? domains : req.method === "POST" && req.url === "/emails" ? { status: 200, body: { id: `prov-${mailSeen.length}` } } : { status: 404, body: {} };
    res.writeHead(answer.status, { "content-type": "application/json" });
    res.end(JSON.stringify(answer.body));
  });
});
await new Promise<void>((r) => mailService.listen(0, "127.0.0.1", r));
const mailUrl = `http://127.0.0.1:${(mailService.address() as net.AddressInfo).port}/emails`;
afterAll(() => new Promise<void>((r) => mailService.close(() => r())));

const lines: string[] = [];
const { app, db } = useApp({
  agentWorker: false,
  providerProbe,
  // (The sender's timer stays off: `app.mailSender.runOnce()` delivers. Its key's test reads the same stand-in, never Resend.)
  mail: { apiUrl: mailUrl },
  logStream: { write: (l: string) => void lines.push(l) },
  env: {
    ...ADMIN_ENV,
    SITE_MODELS: JSON.stringify([
      SITE_MODEL,
      { ...SITE_MODEL, id: "other", model: "other-1", baseUrl: "https://other-gateway.example.test/v1", apiKeyEnv: SHARED_KEY },
      { ...SITE_MODEL, id: "deep", model: "deep-1" },
    ]),
    JUDGE: JSON.stringify({
      model: "jev-1",
      channels: [
        { url: "https://judge.example.test/v1/systemone", apiKeyEnv: JUDGE_KEY },
        { url: "https://judge-spare.example.test/v1/systemone", apiKeyEnv: SHARED_KEY },
      ],
      timeoutMs: 2500,
      dailyLimit: 5000,
    }),
    IMAGES: JSON.stringify({ enabled: true, model: { baseUrl: "https://pictures.example.test/v1", apiKeyEnv: SHARED_KEY, pointsMicro: 6_000_000, costMicroUsd: 6000 }, siteUsdPerDay: 5 }),
    TOOLS: JSON.stringify({ web: { enabled: true } }),
    [MODEL_KEY]: FROM_VARIABLE,
    [SHARED_KEY]: FROM_SHARED,
    [JUDGE_KEY]: "",
    [WEB_KEY]: "",
    MAIL_MODE: "resend",
    MAIL_FROM: "Haiyo <no-reply@mail.example>",
    RESEND_API_KEY: FROM_MAIL,
  },
});

/** Where this test's log lines begin (the lines of the start stay before it). */
let mark = 0;
/** Every answer a test was given, to look through afterwards. */
let answers: Answer[] = [];

beforeEach(async () => {
  mark = lines.length;
  answers = [];
  probed.length = 0;
  probeAnswer = () => {};
  mailSeen.length = 0;
  domains = { status: 200, body: { object: "list", has_more: false, data: [] } };
  await clearOperators(db);
  // The clean-up between tests emptied `site_secrets` under the app: have it read again.
  await app.deps.siteKeys.reload();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const body = (input: Record<string, unknown>, over: Partial<{ operationId: string; reasonCategory: string; caseRef: string }> = {}) => ({
  operationId: randomUUID(),
  input,
  reasonCategory: "other",
  caseRef: "R-1209-1",
  ...over,
});
type Body = ReturnType<typeof body>;

/** The command alone, with no proof made for it. */
async function post(o: Owner, command: string, b: Body): Promise<Answer> {
  const answer = await o.b.call("POST", `/api/admin/commands/${command}`, b);
  answers.push(answer);
  return answer;
}
/** The dialog's way: a fresh password + code bound to this command, then the command. */
async function send(o: Owner, command: string, b: Body): Promise<Answer> {
  answers.push(await o.prove({ command, ...b }));
  return post(o, command, b);
}
const set = (o: Owner, slot: string, value: string) => send(o, "secret.set", body({ slot, value }));
const clear = (o: Owner, slot: string) => send(o, "secret.clear", body({ slot }));
const page = async (o: Owner): Promise<Answer> => {
  const answer = await o.b.call("GET", "/api/admin/secrets");
  answers.push(answer);
  return answer;
};
interface Listed {
  slot: string;
  purpose: string;
  ordinal: number;
  source: string;
  last4: string | null;
  updatedAt: string | null;
  sharedWith: string[];
}
/** The page's rows, by slot. */
const listed = async (o: Owner): Promise<Record<string, Listed>> => Object.fromEntries(((await page(o)).json.secrets as Listed[]).map((s) => [s.slot, s]));

const audit = async () =>
  (await db.query<{ command: string; outcome: string; role: string; target_ids: string[]; fields: Record<string, unknown> }>(
    "select command, outcome, role, target_ids, fields from admin_audit where actor <> 'maintenance' order by id",
  )).rows;
/** The table's rows: `name` is the slot. */
const stored = async () => (await db.query<{ name: string; sealed: Buffer; last4: string | null; audit_id: string }>("select name, sealed, last4, audit_id::text from site_secrets order by name")).rows;

/** Every row of `table`, as text. */
const everyRow = async (table: string): Promise<string> =>
  (await db.query<{ all: string }>(`select coalesce(string_agg(row_to_json(t)::text, ' '), '') as "all" from ${table} t`)).rows[0]!.all;

/** The key a site model's next call would carry, or null when it is not there to call. */
const modelKey = async (id = "fast"): Promise<string | null> =>
  (await resolveModel(db, app.deps.config, { model: { source: "site", id }, ownerId: randomUUID() }))?.call.apiKey ?? null;
const modelThere = async (id = "fast"): Promise<boolean> => (await modelsUsable(db, app.deps.config, randomUUID(), [{ source: "site", id }]))[0]!;

const quiet = { info: () => {}, warn: () => {} };

/** Stands in for the network: what each request was sent with; every one is answered 401 (only the key it carried matters here). */
function network(): Array<{ url: string; headers: Record<string, string> }> {
  const seen: Array<{ url: string; headers: Record<string, string> }> = [];
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    seen.push({ url: String(url), headers: { ...(init?.headers as Record<string, string> | undefined) } });
    return new Response("{}", { status: 401, headers: { "content-type": "application/json" } });
  });
  return seen;
}
/** One web search by the engine the app's configuration builds: the key it sent, or null when nothing was sent. */
async function searchKey(): Promise<string | null> {
  const seen = network();
  const engine = webEngineOf(app.deps.config, quiet, { keyless: true });
  expect(engine).not.toBeNull();
  await engine!.searchWeb("kites", { signal: new AbortController().signal });
  vi.unstubAllGlobals();
  return seen.length === 0 ? null : (seen[0]!.headers["x-api-key"] ?? "");
}
/** One picture by the engine the app's configuration builds: the key it sent, or null when nothing was sent. */
async function pictureKey(): Promise<string | null> {
  const seen = network();
  const engine = imageEngineOf(app.deps.config, quiet, { keyless: true });
  expect(engine).not.toBeNull();
  const out = await engine!.generate("a red kite", { timeoutMs: 5000, signal: new AbortController().signal, safetyId: "abc123" });
  vi.unstubAllGlobals();
  expect(out).toMatchObject({ kind: "failed", reason: "account" });
  return seen.length === 0 ? null : (seen[0]!.headers.authorization ?? "").replace(/^Bearer /, "");
}

/** A local judgement endpoint answering `status` (200: one answer): what each request carried as its key. */
let servers: http.Server[] = [];
const sockets = new Set<net.Socket>();
async function judgeStub(status: number): Promise<{ url: string; keys: string[] }> {
  const keys: string[] = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      keys.push(String(req.headers.authorization ?? "").replace(/^Bearer /, ""));
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(status === 200 ? { answers: { ok: { noul: 0.9 } } } : {}));
    });
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  return { url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/v1/systemone`, keys };
}
afterEach(async () => {
  for (const s of sockets) s.destroy();
  await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
  servers = [];
});
/**
 * One question through the judgement client as the app builds its own (`keys`: the app's lookup), its two channels pointed at two
 * local endpoints. The main one answers 503, so the spare is asked too: the key each channel sent, or null for a channel that sent
 * nothing (it has no key).
 *
 * A channel's slot is its HOST (revision 3b), and both stand-ins are on 127.0.0.1: the client asks for them as `judge:127.0.0.1` and
 * `judge:127.0.0.1:2`. So the lookup handed to it answers those two with the app's own channels' keys — the stand-ins ARE those hosts
 * here — and nothing else. (That the client asks with the id of each channel's own host: tests/site-keys.test.ts, `judgeSlots`.)
 */
async function judgeKeys(): Promise<[string | null, string | null]> {
  const main = await judgeStub(503);
  const spare = await judgeStub(200);
  const standIn: Record<string, string> = { "judge:127.0.0.1": J1, "judge:127.0.0.1:2": J2 };
  const judge = createJudge(
    { ...app.deps.config.judge!, channels: [{ url: main.url, apiKeyEnv: JUDGE_KEY }, { url: spare.url, apiKeyEnv: SHARED_KEY }] },
    { allowInsecureLocal: true, keys: { siteKey: (slot) => (Object.hasOwn(standIn, slot) ? app.deps.siteKeys.siteKey(standIn[slot]!) : null) } },
  );
  await judge.ask("state", [{ key: "ok", type: "noul", instructions: "Is this text the word ok?" }]).catch(() => {});
  return [main.keys[0] ?? null, spare.keys[0] ?? null];
}

describe("the start (revision 2 §2)", () => {
  it("an app with a use whose key is set nowhere starts, and says once which — by its slot and its variable's name", () => {
    // (This file's app is such a one: the main judgement channel's variable is empty, and it was built.)
    const missing = parsedLines(lines.slice(0, mark)).filter((l) => l.metric === "site_key_missing");
    expect(missing.map((l) => [l.purpose, l.slot, l.apiKeyEnv])).toEqual([["judge", J1, JUDGE_KEY]]);
  });
});

describe("with nothing stored: exactly as before the table", () => {
  it("each use's key is its deployment variable; what has no variable is not there to call or search with", async () => {
    expect(await stored()).toEqual([]);
    expect(await modelKey()).toBe(FROM_VARIABLE);
    expect(await modelKey("deep")).toBe(FROM_VARIABLE);
    expect(await modelKey("other")).toBe(FROM_SHARED);
    expect(await modelThere()).toBe(true);
    // The main channel has no key and is not asked; the spare's is the shared variable.
    expect(await judgeKeys()).toEqual([null, FROM_SHARED]);
    expect(await pictureKey()).toBe(FROM_SHARED);
    expect(await searchKey()).toBeNull();
    // The search is not offered to a reply; pictures are.
    expect(app.deps.webEngine).toBeNull();
    expect(app.deps.imageEngine).not.toBeNull();
    expect(app.deps.pictures).not.toBeNull();
  });

  it("the page is one row per use — slot, purpose, ordinal, source, and which other uses read the same variable — with no value and no field for a variable's name", async () => {
    const o = await enrolledOwner(app, db);
    const r = await page(o);
    expect(r.status).toBe(200);
    expect(r.json).toEqual({
      secrets: [
        { slot: C1, purpose: "chat_models", ordinal: 1, source: "variable", last4: null, updatedAt: null, sharedWith: [] },
        { slot: C2, purpose: "chat_models", ordinal: 2, source: "variable", last4: null, updatedAt: null, sharedWith: [J2, IMAGE] },
        { slot: J1, purpose: "judge", ordinal: 1, source: "none", last4: null, updatedAt: null, sharedWith: [] },
        { slot: J2, purpose: "judge", ordinal: 2, source: "variable", last4: null, updatedAt: null, sharedWith: [C2, IMAGE] },
        { slot: IMAGE, purpose: "image", ordinal: 1, source: "variable", last4: null, updatedAt: null, sharedWith: [C2, J2] },
        { slot: WEB, purpose: "web_search", ordinal: 1, source: "none", last4: null, updatedAt: null, sharedWith: [] },
        { slot: MAIL, purpose: "mail", ordinal: 1, source: "variable", last4: null, updatedAt: null, sharedWith: [] },
      ],
    });
    // (Exactly those fields, above: none names a variable. A chat-model slot's id contains its variable's name — it is the id, opaque to
    // the page; a channel's, web search's and the mail's variables appear nowhere. And never a value.)
    for (const hidden of [FROM_VARIABLE, FROM_SHARED, FROM_MAIL, JUDGE_KEY, WEB_KEY, "RESEND_API_KEY"]) expect([hidden, JSON.stringify(r.json).includes(hidden)]).toEqual([hidden, false]);
    // Reading the list leaves no audit row.
    expect(await audit()).toEqual([]);
  });
});

describe("secret.set, secret.clear: live for the next call of that use", () => {
  it("a key set for a use is carried by its next site-model call, judge call, web search and picture call, with no restart; cleared, the deployment variable answers again", async () => {
    const o = await enrolledOwner(app, db);
    const typed = { [C1]: "sk-typed-MODEL-1111-Mm01", [J1]: "sk-typed-JUDGE-2222-Jj02", [IMAGE]: "sk-typed-IMAGE-3333-Ii03", [WEB]: "sk-typed-WEBSEARCH-4444-Ww04" };

    for (const [slot, value] of Object.entries(typed)) {
      const r = await set(o, slot, value);
      expect([slot, r.status]).toEqual([slot, 200]);
      expect(r.json).toMatchObject({ replayed: false, receipt: { command: "secret.set", result: { slot, source: "table", last4: value.slice(-4), updatedAt: expect.any(String) } } });
      expect(Object.keys(r.json.receipt.result).sort()).toEqual(["last4", "slot", "source", "updatedAt"]);
    }
    // The very next call of each reader carries its use's stored key — the same app, nothing restarted.
    expect(await modelKey()).toBe(typed[C1]);
    expect(await modelKey("deep")).toBe(typed[C1]);
    expect(await judgeKeys()).toEqual([typed[J1], FROM_SHARED]);
    expect(await searchKey()).toBe(typed[WEB]);
    expect(await pictureKey()).toBe(typed[IMAGE]);
    // A use that was given none goes on as it was.
    expect(await modelKey("other")).toBe(FROM_SHARED);
    // And what had no key is offered to replies from now on.
    expect(app.deps.webEngine).not.toBeNull();

    const rows = await listed(o);
    for (const [slot, value] of Object.entries(typed)) {
      expect(rows[slot]).toMatchObject({ source: "table", last4: value.slice(-4), sharedWith: [] });
      expect(Number.isNaN(Date.parse(rows[slot]!.updatedAt!))).toBe(false);
    }
    expect((await stored()).map((r) => r.name)).toEqual([C1, IMAGE, J1, WEB]);

    // Set again: the newer value, at once.
    expect((await set(o, C1, "sk-typed-MODEL-5555-Mm05")).status).toBe(200);
    expect(await modelKey()).toBe("sk-typed-MODEL-5555-Mm05");
    expect(await stored()).toHaveLength(4);

    // Cleared: the deployment variable the use's configuration names again where it is set, nothing where it is not.
    const cleared = await clear(o, C1);
    expect(cleared.json).toMatchObject({ receipt: { command: "secret.clear", result: { slot: C1, wasSet: true, source: "variable", last4: null, updatedAt: null } } });
    expect(Object.keys(cleared.json.receipt.result).sort()).toEqual(["last4", "slot", "source", "updatedAt", "wasSet"]);
    expect(await modelKey()).toBe(FROM_VARIABLE);
    expect((await clear(o, IMAGE)).json).toMatchObject({ receipt: { result: { slot: IMAGE, wasSet: true, source: "variable" } } });
    for (const slot of [J1, WEB]) expect((await clear(o, slot)).json).toMatchObject({ receipt: { result: { slot, wasSet: true, source: "none" } } });
    expect(await judgeKeys()).toEqual([null, FROM_SHARED]);
    expect(await searchKey()).toBeNull();
    expect(await pictureKey()).toBe(FROM_SHARED);
    expect(app.deps.webEngine).toBeNull();
    expect(await stored()).toEqual([]);
    // Clearing what is not stored is said so, and changes nothing.
    expect((await clear(o, C1)).json).toMatchObject({ receipt: { result: { wasSet: false, source: "variable" } } });
    expect(await modelKey()).toBe(FROM_VARIABLE);

    // Each is an audit row naming the use — its slot, never more.
    const written = await audit();
    expect(written.map((r) => [r.command, r.outcome])).toEqual([...Array(5).fill(["secret.set", "ok"]), ...Array(5).fill(["secret.clear", "ok"])]);
    expect(written[0]).toMatchObject({ role: "owner", target_ids: [], fields: { slot: C1 } });
    expect(written.at(-1)).toMatchObject({ fields: { slot: C1, wasSet: false } });
  });

  it("three uses share one variable: a key stored on 画图 changes the picture engine's calls only — the chat model and the spare judgement channel still use the variable; cleared, it is the shared variable again; `sharedWith` says so before and after", async () => {
    const o = await enrolledOwner(app, db);
    const shared = async () => {
      const rows = await listed(o);
      return [C2, J2, IMAGE].map((slot) => [slot, rows[slot]!.source, rows[slot]!.sharedWith]);
    };
    const calls = async () => ({ other: await modelKey("other"), spare: (await judgeKeys())[1], picture: await pictureKey() });

    expect(await shared()).toEqual([[C2, "variable", [J2, IMAGE]], [J2, "variable", [C2, IMAGE]], [IMAGE, "variable", [C2, J2]]]);
    expect(await calls()).toEqual({ other: FROM_SHARED, spare: FROM_SHARED, picture: FROM_SHARED });

    expect((await set(o, IMAGE, TYPED)).status).toBe(200);
    expect(await calls()).toEqual({ other: FROM_SHARED, spare: FROM_SHARED, picture: TYPED });
    expect(await shared()).toEqual([[C2, "variable", [J2]], [J2, "variable", [C2]], [IMAGE, "table", []]]);
    // One row, the picture engine's: no other use was written.
    expect((await stored()).map((r) => [r.name, r.last4])).toEqual([[IMAGE, "4T9x"]]);

    expect((await clear(o, IMAGE)).json).toMatchObject({ receipt: { result: { slot: IMAGE, wasSet: true, source: "variable" } } });
    expect(await calls()).toEqual({ other: FROM_SHARED, spare: FROM_SHARED, picture: FROM_SHARED });
    expect(await shared()).toEqual([[C2, "variable", [J2, IMAGE]], [J2, "variable", [C2, IMAGE]], [IMAGE, "variable", [C2, J2]]]);
  });

  it("the judgement model's two channels may hold different keys: each is called with its own, and clearing one leaves the other", async () => {
    const o = await enrolledOwner(app, db);
    const main = "sk-typed-JUDGE-main-AAAA-Ja01";
    const spare = "sk-typed-JUDGE-spare-BBBB-Jb02";
    expect((await set(o, J1, main)).status).toBe(200);
    expect((await set(o, J2, spare)).status).toBe(200);
    expect(await judgeKeys()).toEqual([main, spare]);
    const rows = await listed(o);
    expect([rows[J1]!.last4, rows[J2]!.last4, rows[J2]!.sharedWith]).toEqual(["Ja01", "Jb02", []]);
    // The uses that shared the spare's variable still have it — and now share it without the spare.
    expect([await modelKey("other"), await pictureKey()]).toEqual([FROM_SHARED, FROM_SHARED]);
    expect(rows[IMAGE]!.sharedWith).toEqual([C2]);

    expect((await clear(o, J2)).status).toBe(200);
    expect(await judgeKeys()).toEqual([main, FROM_SHARED]);
    expect((await clear(o, J1)).json).toMatchObject({ receipt: { result: { source: "none" } } });
    expect(await judgeKeys()).toEqual([null, FROM_SHARED]);
  });

  it("a use whose variable is empty is there once its key is stored, and gone again once it is cleared — and the uses beside it on that variable stay without", async () => {
    const o = await enrolledOwner(app, db);
    const before = process.env[SHARED_KEY];
    process.env[SHARED_KEY] = "";
    try {
      expect([await modelThere("other"), await modelKey("other"), app.deps.pictures]).toEqual([false, null, null]);
      expect((await listed(o))[IMAGE]).toMatchObject({ source: "none", sharedWith: [] });
      expect((await set(o, IMAGE, TYPED)).status).toBe(200);
      expect(app.deps.pictures).not.toBeNull();
      expect(await pictureKey()).toBe(TYPED);
      expect(await modelThere("other")).toBe(false);
      expect((await clear(o, IMAGE)).json).toMatchObject({ receipt: { result: { wasSet: true, source: "none" } } });
      expect(app.deps.pictures).toBeNull();
      // A chat model's the same way.
      expect((await set(o, C2, TYPED)).status).toBe(200);
      expect([await modelThere("other"), await modelKey("other")]).toEqual([true, TYPED]);
      expect((await clear(o, C2)).status).toBe(200);
      expect(await modelThere("other")).toBe(false);
    } finally {
      process.env[SHARED_KEY] = before;
    }
  });

  it("the white space around a pasted key is dropped; a key of under 12 characters shows none of itself", async () => {
    const o = await enrolledOwner(app, db);
    expect((await set(o, C1, `  ${TYPED}\n`)).json).toMatchObject({ receipt: { result: { last4: "4T9x" } } });
    expect(await modelKey()).toBe(TYPED);
    expect((await set(o, J1, "shortkey-01")).json).toMatchObject({ receipt: { result: { source: "table", last4: null } } });
    expect((await stored()).find((r) => r.name === J1)).toMatchObject({ last4: null });
  });
});

describe("the typed value is in the sealed row and nowhere else", () => {
  it("no log line, audit row, operation row, security-log row, receipt or error holds it — set, set again with the same operation id, tested, refused, cleared", async () => {
    const o = await enrolledOwner(app, db);
    const first = body({ slot: C1, value: TYPED });
    expect((await send(o, "secret.set", first)).status).toBe(200);
    // The same operation, sent again (a lost answer): its stored receipt.
    expect((await post(o, "secret.set", first)).json).toMatchObject({ replayed: true, receipt: { result: { slot: C1, last4: "4T9x" } } });
    expect((await post(o, "secret.test", body({ slot: C1 }))).status).toBe(200);
    // Refusals that carry the value in their input: no proof; a slot the configuration does not have; a variable's name where the slot
    // goes; a value the schema refuses; an unknown field.
    expect((await post(o, "secret.set", body({ slot: C1, value: TYPED }))).json).toMatchObject({ error: "proof_required" });
    expect((await set(o, "image_edit", TYPED)).json).toMatchObject({ error: "secret_slot_refused" });
    expect((await set(o, "chat_models:EXTSVC_UNUSED_KEY", TYPED)).json).toMatchObject({ error: "secret_slot_refused" });
    expect((await set(o, "AUTH_SECRET", TYPED)).json).toMatchObject({ error: "invalid_input" });
    expect((await set(o, C1, `${TYPED} with spaces`)).json).toMatchObject({ error: "invalid_input" });
    expect((await send(o, "secret.set", body({ slot: C1, value: TYPED, note: TYPED }))).json).toMatchObject({ error: "invalid_input" });
    expect((await send(o, "secret.set", body({ name: MODEL_KEY, value: TYPED }))).json).toMatchObject({ error: "invalid_input" });
    expect((await send(o, "secret.clear", body({ slot: C1, value: TYPED }))).json).toMatchObject({ error: "invalid_input" });
    await db.query("update operators set role = 'support' where id = $1", [o.operatorId]);
    expect((await post(o, "secret.set", body({ slot: C1, value: TYPED }))).json).toMatchObject({ error: "forbidden" });
    await db.query("update operators set role = 'owner' where id = $1", [o.operatorId]);
    await page(o);
    expect(await modelKey()).toBe(TYPED);

    // In hex and base64 too, as a bytea or a hash's input might be printed.
    const forms = [TYPED, Buffer.from(TYPED, "utf8").toString("hex"), Buffer.from(TYPED, "utf8").toString("base64")];
    const logged = lines.slice(mark).join("\n");
    expect(logged).toContain("secret.set");
    const kept = {
      log: logged,
      answers: JSON.stringify(answers),
      audit: await everyRow("admin_audit"),
      operations: await everyRow("admin_operations"),
      security: await everyRow("security_log"),
      // (Where a factor proof's hash is kept: it covers the slot alone too.)
      sessions: await everyRow("operator_sessions"),
    };
    expect(kept.audit).toContain(C1);
    expect(kept.operations).toContain("secret.set");
    for (const [where, text] of Object.entries(kept)) for (const form of forms) expect([where, text.includes(form)]).toEqual([where, false]);
    // Nor does any answer hold a deployment variable's value, or name a variable that is no part of a slot's id.
    for (const hidden of [FROM_VARIABLE, FROM_SHARED, FROM_MAIL, JUDGE_KEY, WEB_KEY, "RESEND_API_KEY"]) expect([hidden, kept.answers.includes(hidden)]).toEqual([hidden, false]);
    // No log line holds a sealed value either.
    const [row] = await stored();
    expect(row).toMatchObject({ name: C1, last4: "4T9x" });
    expect(row!.sealed.includes(Buffer.from(TYPED, "utf8"))).toBe(false);
    for (const form of [row!.sealed.toString("hex"), row!.sealed.toString("base64")]) expect(logged.includes(form) || kept.answers.includes(form) || kept.audit.includes(form) || kept.operations.includes(form)).toBe(false);

    expect((await clear(o, C1)).status).toBe(200);
    expect(await everyRow("site_secrets")).toBe("");
    for (const form of forms) expect(lines.slice(mark).join("\n").includes(form) || JSON.stringify(answers).includes(form)).toBe(false);
  });

  it("the operation's fingerprint covers the slot alone: the same operation id with another value is the same operation — its receipt, and nothing stored anew", async () => {
    const o = await enrolledOwner(app, db);
    const first = body({ slot: C1, value: TYPED });
    expect((await send(o, "secret.set", first)).json).toMatchObject({ replayed: false });
    const again = await post(o, "secret.set", { ...first, input: { slot: C1, value: "sk-another-VALUE-0000-Aa99" } });
    expect(again.json).toMatchObject({ replayed: true, receipt: { result: { last4: "4T9x" } } });
    expect(await modelKey()).toBe(TYPED);
    // Another slot under that id is another operation: refused.
    expect((await send(o, "secret.set", { ...first, input: { slot: J1, value: TYPED } })).json).toMatchObject({ error: "operation_mismatch" });
    expect((await stored()).map((r) => r.name)).toEqual([C1]);
  });
});

describe("what is refused", () => {
  // Two fresh proofs for every refused slot. One long sequence made all of those password checks and database
  // round trips share a single test timeout. Give each missing slot a share of the malformed inputs as well,
  // so every case still checks both refusal codes, their audit rows and the absence of writes or vendor calls.
  // Slots by their shape, but not this configuration's: no engine that takes pictures; a variable no site model names (a service
  // secret's among them — the id's shape says nothing of that; the configuration never has it); a host no channel is on, and a second
  // channel on the main one's host.
  const missing = ["image_edit", "chat_models:EXTSVC_UNUSED_KEY", "chat_models:AUTH_SECRET", "judge:elsewhere.example.test", `${J1}:2`];
  it.each(missing.map((_, i) => i))("a slot the running configuration does not have and malformed inputs are refused without storing anything (case %i)", async (part) => {
    const o = await enrolledOwner(app, db);
    const absent = missing[part]!;
    expect([part, (await set(o, absent, TYPED)).json]).toMatchObject([part, { error: "secret_slot_refused", message: expect.stringContaining("外部服务") }]);
    expect([part, (await clear(o, absent)).json.error]).toEqual([part, "secret_slot_refused"]);
    expect([part, (await post(o, "secret.test", body({ slot: absent }))).json.error]).toEqual([part, "secret_slot_refused"]);
    // No slot at all: a variable's bare name, an id of revision 3's by position, an id of over 64 characters, anything bent.
    const noSlot = ["", "AUTH_SECRET", "PROVIDER_KEY_SECRET", "DATABASE_URL", MODEL_KEY, SHARED_KEY, "chat_models", "chat_models:", "chat_models:1", `chat_models:${"K".repeat(53)}`, "image:1", "IMAGE", "judge:", "judge:Judge.example.test", `${J1} `, `${J1};${J2}`, `${J1}#2`, "x".repeat(65)];
    for (const [i, slot] of noSlot.entries()) {
      if (i % missing.length !== part) continue;
      expect([i, (await set(o, slot, TYPED)).json.error]).toEqual([i, "invalid_input"]);
      expect([i, (await clear(o, slot)).json.error]).toEqual([i, "invalid_input"]);
      expect([i, (await post(o, "secret.test", body({ slot }))).json.error]).toEqual([i, "invalid_input"]);
    }
    const values = ["", "short", "has a space in it", "x".repeat(1001), "line\nbreak-in-the-key"];
    for (const [i, value] of values.entries()) {
      if (i % missing.length !== part) continue;
      expect([i, (await set(o, C1, value)).json.error]).toEqual([i, "invalid_input"]);
    }
    expect(await stored()).toEqual([]);
    expect(await modelKey()).toBe(FROM_VARIABLE);
    expect(probed).toEqual([]);
    // Each refusal is a row with its code and nothing else.
    const rows = await audit();
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r).toMatchObject({ target_ids: [], fields: {} });
    expect(new Set(rows.map((r) => r.outcome))).toEqual(new Set(["secret_slot_refused", "invalid_input"]));
  });

  it("set and clear need a fresh proof made for that very command; test does not", async () => {
    const o = await enrolledOwner(app, db);
    expect((await post(o, "secret.set", body({ slot: C1, value: TYPED }))).json).toMatchObject({ error: "proof_required" });
    expect((await post(o, "secret.clear", body({ slot: C1 }))).json).toMatchObject({ error: "proof_required" });
    // A proof made for one use does not store on another.
    const asked = body({ slot: J1, value: TYPED });
    answers.push(await o.prove({ command: "secret.set", ...asked }));
    expect((await post(o, "secret.set", { ...asked, input: { slot: C1, value: TYPED } })).json).toMatchObject({ error: "proof_required" });
    expect(await stored()).toEqual([]);
    expect((await post(o, "secret.test", body({ slot: C1 }))).status).toBe(200);
  });

  it("every role but the owner: 403 forbidden for the three commands and the page, each command's refusal a row; nothing is stored", async () => {
    const o = await enrolledOwner(app, db);
    for (const role of ROLES.filter((r) => r !== "owner")) {
      await db.query("update operators set role = $2 where id = $1", [o.operatorId, role]);
      // (The permission is looked at before any proof: none is made here.)
      expect([role, (await post(o, "secret.set", body({ slot: C1, value: TYPED }))).status]).toEqual([role, 403]);
      expect([role, (await post(o, "secret.clear", body({ slot: C1 }))).status]).toEqual([role, 403]);
      expect([role, (await post(o, "secret.test", body({ slot: C1 }))).json]).toEqual([role, { error: "forbidden" }]);
      expect([role, (await page(o)).status]).toEqual([role, 403]);
    }
    await db.query("update operators set role = 'owner' where id = $1", [o.operatorId]);
    expect(await stored()).toEqual([]);
    const refused = await audit();
    expect(refused.map((r) => [r.role, r.command, r.outcome])).toEqual(
      ROLES.filter((r) => r !== "owner").flatMap((role) => ["secret.set", "secret.clear", "secret.test"].map((command) => [role, command, "forbidden"])),
    );
    for (const r of refused) expect(r).toMatchObject({ target_ids: [], fields: {} });
    expect(probed).toEqual([]);
    // Nobody signed in: no list either.
    expect((await app.inject({ method: "GET", url: "/api/admin/secrets", headers: { host: "admin.localhost:5174" } })).statusCode).toBe(401);
  });
});

describe("a stored value that does not open", () => {
  it("one moved from another use's row, one sealed for the variable's name or under another secret, and a person's sealed provider key: no key, 'unreadable' on the page, and the variable is not used in its place", async () => {
    const o = await enrolledOwner(app, db);
    expect((await set(o, J1, TYPED)).status).toBe(200);
    const judgeRow = (await stored())[0]!;
    const secret = app.deps.config.providerKeySecret;
    const person = { ownerId: randomUUID(), providerId: randomUUID() };
    const put = async (sealed: Buffer) => {
      await db.query(
        "insert into site_secrets (name, sealed, last4, audit_id) values ($1, $2, 'T9x4', $3) on conflict (name) do update set sealed = excluded.sealed",
        [C1, sealed, judgeRow.audit_id],
      );
      // (Written past the command: the app notices within its hold; the test has it read now.)
      await app.deps.siteKeys.reload();
    };
    const cases = [
      // The main judgement channel's sealed value, put in the chat model's row.
      judgeRow.sealed,
      // Sealed for the other chat-model slot, and for the variable's name (as before revision 3).
      sealSiteKey(TYPED, secret, C2),
      sealSiteKey(TYPED, secret, MODEL_KEY),
      sealSiteKey(TYPED, "another-provider-key-secret-000000000", C1),
      sealKey(TYPED, secret, person),
      Buffer.from("garbage"),
    ];
    for (const sealed of cases) {
      await put(sealed);
      expect(await modelKey()).toBeNull();
      expect(await modelThere()).toBe(false);
      const rows = await listed(o);
      expect(rows[C1]).toMatchObject({ source: "unreadable", last4: null, sharedWith: [] });
      // The row it was sealed for still opens.
      expect(rows[J1]).toMatchObject({ source: "table", last4: "4T9x" });
    }
    // Testing it says there is no key; nothing is called.
    expect((await post(o, "secret.test", body({ slot: C1 }))).json).toMatchObject({ receipt: { result: { slot: C1, source: "unreadable", outcome: "not_set" } } });
    expect(probed).toEqual([]);
    // Set again, or cleared, it is mended.
    expect((await set(o, C1, "sk-typed-MODEL-6666-Mm06")).status).toBe(200);
    expect(await modelKey()).toBe("sk-typed-MODEL-6666-Mm06");
    await put(judgeRow.sealed);
    expect((await clear(o, C1)).json).toMatchObject({ receipt: { result: { wasSet: true, source: "variable" } } });
    expect(await modelKey()).toBe(FROM_VARIABLE);
  });
});

describe("secret.test: one cheap call for ONE use, with its key as it is now", () => {
  it("says works, refused or unreachable for a chat-model key — once per gateway of its models, with the stored key before the variable — in one word, and stores nothing", async () => {
    const o = await enrolledOwner(app, db);
    const test = async () => (await post(o, "secret.test", body({ slot: C1 }))).json;

    expect(await test()).toMatchObject({ replayed: false, receipt: { command: "secret.test", result: { slot: C1, source: "variable", outcome: "works" } } });
    // Two models of this use share the gateway and the key: one call — and none to the other chat-model key's gateway.
    expect(probed).toEqual([{ protocol: "openai_chat", baseUrl: app.deps.config.siteModels[0]!.baseUrl, apiKey: FROM_VARIABLE }]);

    expect((await set(o, C1, TYPED)).status).toBe(200);
    probed.length = 0;
    probeAnswer = () => {
      throw new ProviderCallError("provider_rejected", 401);
    };
    expect(await test()).toMatchObject({ receipt: { result: { source: "table", outcome: "refused" } } });
    expect(probed.map((p) => p.apiKey)).toEqual([TYPED]);
    probeAnswer = () => {
      throw new ProviderCallError("provider_unavailable", 503);
    };
    expect(await test()).toMatchObject({ receipt: { result: { outcome: "unreachable" } } });
    probeAnswer = () => {
      throw new Error(`upstream said something about ${TYPED}`);
    };
    const failed = await test();
    expect(failed).toMatchObject({ receipt: { result: { outcome: "unreachable" } } });
    // The answer is one word: no list of checks, nothing an upstream said, never the key.
    expect(Object.keys(failed.receipt.result).sort()).toEqual(["outcome", "slot", "source"]);
    expect(JSON.stringify(answers)).not.toContain(TYPED);
    expect(lines.slice(mark).join("\n")).not.toContain(TYPED);

    // A test stores nothing: the row is the set's, and each test is an audit row with the slot.
    expect((await stored()).map((r) => r.name)).toEqual([C1]);
    expect((await audit()).filter((r) => r.command === "secret.test").map((r) => [r.outcome, r.fields])).toEqual(Array(4).fill(["ok", { slot: C1 }]));
  });

  it("checks that one use and no other: of three that share a variable each is tested at its own address, and a key stored on one is the one its test carries", async () => {
    const o = await enrolledOwner(app, db);
    const test = async (slot: string) => (await post(o, "secret.test", body({ slot }))).json.receipt.result;
    const other = app.deps.config.siteModels.find((m) => m.id === "other")!.baseUrl;
    const pictures = app.deps.config.images.model.baseUrl;

    expect(await test(IMAGE)).toEqual({ slot: IMAGE, source: "variable", outcome: "works" });
    expect(probed).toEqual([{ protocol: "openai_chat", baseUrl: pictures, apiKey: FROM_SHARED }]);
    probed.length = 0;
    expect(await test(C2)).toEqual({ slot: C2, source: "variable", outcome: "works" });
    expect(probed).toEqual([{ protocol: "openai_chat", baseUrl: other, apiKey: FROM_SHARED }]);

    // 画图 gets its own key, which its gateway refuses: that is the picture engine's outcome alone.
    expect((await set(o, IMAGE, "sk-typed-IMAGE-3333-Ii03")).status).toBe(200);
    probed.length = 0;
    probeAnswer = (target) => {
      if (target.apiKey !== FROM_SHARED) throw new ProviderCallError("provider_rejected", 401);
    };
    expect(await test(IMAGE)).toEqual({ slot: IMAGE, source: "table", outcome: "refused" });
    expect(await test(C2)).toEqual({ slot: C2, source: "variable", outcome: "works" });
    expect(probed).toEqual([
      { protocol: "openai_chat", baseUrl: pictures, apiKey: "sk-typed-IMAGE-3333-Ii03" },
      { protocol: "openai_chat", baseUrl: other, apiKey: FROM_SHARED },
    ]);
  });

  it("a use whose key is set nowhere is 'not_set' and nothing is called; Exa's search has no free call, so its key 'cannot_test'", async () => {
    const o = await enrolledOwner(app, db);
    const test = async (slot: string) => (await post(o, "secret.test", body({ slot }))).json.receipt.result;

    expect(await test(J1)).toEqual({ slot: J1, source: "none", outcome: "not_set" });
    expect(await test(WEB)).toEqual({ slot: WEB, source: "none", outcome: "not_set" });
    expect((await set(o, WEB, "sk-typed-WEBSEARCH-4444-Ww04")).status).toBe(200);
    expect(await test(WEB)).toEqual({ slot: WEB, source: "table", outcome: "cannot_test" });
    expect(probed).toEqual([]);
  });
});

describe("the mail (发邮件): its key kept in the back office like the others", () => {
  /** Queues one mail to be delivered (no cap in the way): its row's id. */
  const queued = async (): Promise<string> => {
    await sendMail(db, "verify_email", "reader@example.test", "Subject", "link https://app.example/verify?token=abc", { deliver: true, perAddressHour: 1000 });
    return (await db.query<{ id: string }>("select id::text from mail_outbox order by id desc limit 1")).rows[0]!.id;
  };
  const status = async (id: string) => (await db.query<{ status: string; attempts: number }>("select status, attempts from mail_outbox where id = $1", [id])).rows[0]!;
  /** One mail queued and what is due delivered by hand, as the sender's timer would: the keys the mail service was sent in that pass. */
  const deliver = async (): Promise<string[]> => {
    const before = mailSeen.length;
    await queued();
    await app.mailSender.runOnce();
    return [...new Set(mailSeen.slice(before).filter((r) => r.method === "POST").map((r) => r.key))];
  };
  const withoutVariable = async (run: () => Promise<void>): Promise<void> => {
    const before = process.env.RESEND_API_KEY;
    process.env.RESEND_API_KEY = "";
    try {
      await run();
    } finally {
      process.env.RESEND_API_KEY = before;
    }
  };

  it("a key set for the mail is carried by the next mail, with no restart; cleared, RESEND_API_KEY again; with neither, a mail waits and goes once a key is set", async () => {
    const o = await enrolledOwner(app, db);
    expect(await deliver()).toEqual([FROM_MAIL]);

    expect((await set(o, MAIL, TYPED)).json).toMatchObject({ receipt: { command: "secret.set", result: { slot: MAIL, source: "table", last4: "4T9x" } } });
    expect(await deliver()).toEqual([TYPED]);
    expect((await listed(o))[MAIL]).toMatchObject({ source: "table", last4: "4T9x", sharedWith: [] });
    expect((await clear(o, MAIL)).json).toMatchObject({ receipt: { result: { slot: MAIL, wasSet: true, source: "variable" } } });
    expect(await deliver()).toEqual([FROM_MAIL]);

    await withoutVariable(async () => {
      expect((await listed(o))[MAIL]).toMatchObject({ source: "none" });
      const waiting = await queued();
      expect(await deliver()).toEqual([]);
      // Not tried at all: it waits for a key (and still expires at its own time — tests/mail-send.test.ts).
      expect(await status(waiting)).toEqual({ status: "queued", attempts: 0 });
      expect((await set(o, MAIL, TYPED)).status).toBe(200);
      const before = mailSeen.length;
      await app.mailSender.runOnce();
      expect(await status(waiting)).toEqual({ status: "sent", attempts: 1 });
      expect(new Set(mailSeen.slice(before).map((r) => r.key))).toEqual(new Set([TYPED]));
      expect((await clear(o, MAIL)).json).toMatchObject({ receipt: { result: { wasSet: true, source: "none" } } });
    });

    // Each an audit row naming the slot; the typed key is in no log line, answer or audit row.
    expect((await audit()).map((r) => [r.command, r.fields])).toEqual([
      ["secret.set", { slot: MAIL }],
      ["secret.clear", { slot: MAIL, wasSet: true }],
      ["secret.set", { slot: MAIL }],
      ["secret.clear", { slot: MAIL, wasSet: true }],
    ]);
    for (const [where, text] of Object.entries({ log: lines.slice(mark).join("\n"), answers: JSON.stringify(answers), audit: await everyRow("admin_audit") })) {
      for (const hidden of [TYPED, FROM_MAIL]) expect([where, hidden, text.includes(hidden)]).toEqual([where, hidden, false]);
    }
  });

  it("secret.test reads the mail service's list of sending domains with that key — nothing is sent — and says works for a full key and for one that may only send, refused for one it does not know or that is not active, unreachable otherwise", async () => {
    const o = await enrolledOwner(app, db);
    const test = async () => (await post(o, "secret.test", body({ slot: MAIL }))).json.receipt.result;

    expect(await test()).toEqual({ slot: MAIL, source: "variable", outcome: "works" });
    expect(mailSeen).toEqual([{ method: "GET", path: "/domains", key: FROM_MAIL }]);

    expect((await set(o, MAIL, TYPED)).status).toBe(200);
    // (The answers Resend documents: https://resend.com/docs/api-reference/errors.)
    const cases: Array<[number, unknown, string]> = [
      [200, { object: "list", has_more: false, data: [] }, "works"],
      [401, { statusCode: 401, name: "restricted_api_key", message: "This API key is restricted to only send emails" }, "works"],
      [401, { statusCode: 401, name: "validation_error", message: "API key is invalid" }, "refused"],
      [400, { statusCode: 400, name: "validation_error", message: "API key is invalid" }, "refused"],
      [401, { statusCode: 401, name: "missing_api_key", message: "Missing API Key" }, "refused"],
      [403, { statusCode: 403, name: "restricted_api_key", message: "API key is not active" }, "refused"],
      [403, { statusCode: 403, name: "suspended_api_key", message: "This API key is suspended" }, "refused"],
      [401, "not an object", "refused"],
      [429, { statusCode: 429, name: "rate_limit_exceeded" }, "unreachable"],
      [500, { statusCode: 500, name: "application_error", message: `about ${TYPED}` }, "unreachable"],
    ];
    for (const [code, answer, outcome] of cases) {
      domains = { status: code, body: answer };
      expect([code, answer, await test()]).toEqual([code, answer, { slot: MAIL, source: "table", outcome }]);
    }
    // Every call was the listing, with the key stored for the mail: no mail was sent.
    expect(mailSeen.slice(1)).toEqual(cases.map(() => ({ method: "GET", path: "/domains", key: TYPED })));

    // No key anywhere: not_set, and nothing is called.
    expect((await clear(o, MAIL)).status).toBe(200);
    await withoutVariable(async () => {
      expect(await test()).toEqual({ slot: MAIL, source: "none", outcome: "not_set" });
    });
    expect(mailSeen).toHaveLength(cases.length + 1);
    expect(probed).toEqual([]);
    expect(JSON.stringify(answers)).not.toContain(TYPED);
    expect(lines.slice(mark).join("\n")).not.toContain(TYPED);
  });

  it("an app whose mail key is set nowhere starts, and says so once — by its slot and its variable's name, never a value", async () => {
    const said: string[] = [];
    await withoutVariable(async () => {
      const other = await buildApp(
        { config: app.deps.config, db: app.deps.db },
        { answerFloor: NO_ANSWER_FLOOR, staleRunSweep: false, proactive: false, memory: false, agentWorker: false, logStream: { write: (l: string) => void said.push(l) }, mail: { apiUrl: mailUrl, sender: false } },
      );
      try {
        await other.ready();
      } finally {
        await other.close();
      }
    });
    const missing = parsedLines(said).filter((l) => l.metric === "site_key_missing");
    expect(missing.map((l) => [l.purpose, l.slot, l.apiKeyEnv])).toEqual([
      ["judge", J1, JUDGE_KEY],
      ["mail", MAIL, "RESEND_API_KEY"],
    ]);
    expect(said.join("\n")).not.toContain(FROM_MAIL);
  });
});
