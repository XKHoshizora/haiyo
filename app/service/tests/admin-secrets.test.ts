import { randomUUID } from "node:crypto";
import http from "node:http";
import type net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ROLES } from "../src/admin/permissions.ts";
import { imageEngineOf, webEngineOf } from "../src/app.ts";
import { createJudge } from "../src/judge/client.ts";
import { modelsUsable, resolveModel } from "../src/models/resolve.ts";
import { sealKey, sealSiteKey } from "../src/providers/crypto.ts";
import { ProviderCallError, type ProbeTarget, type ProviderProbe } from "../src/providers/probe.ts";
import { useApp } from "./helpers/harness.ts";
import { ADMIN_ENV, clearOperators, enrolledOwner, parsedLines, type Answer, type Owner } from "./helpers/operators.ts";

/**
 * 外部服务, service side (docs/design/2026-12-09-admin-external-services.md, with its revision 2): the site's keys for outside
 * services kept in the back office. `secret.set`, `secret.clear` and `secret.test` through the dispatcher, the page's read
 * (`GET /api/admin/secrets`), and every reader of such a key on a running app — a site model, the judgement model, web search, the
 * picture engine — taking a key set there at its NEXT call, with no restart, and the deployment variable again once it is cleared.
 * And where the typed value may be: in the sealed row, and nowhere else.
 *
 * The app starts with a model's key in its variable and the judgement model's, the picture engine's and the web search's set NOWHERE:
 * that it starts at all is revision 2 §2 (a key's variable need not be set any more).
 */
const MODEL_KEY = "EXTSVC_MODEL_KEY";
const JUDGE_KEY = "EXTSVC_JUDGE_KEY";
const IMAGE_KEY = "EXTSVC_IMAGE_KEY";
const WEB_KEY = "WEB_SEARCH_API_KEY";
/** A name nothing in the configuration uses (its variable is set all the same). */
const UNUSED_KEY = "EXTSVC_UNUSED_KEY";

const FROM_VARIABLE = "sk-variable-MODEL-0000-Vv11";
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

/** What the provider probe was asked, and what it answers by address (default: the key is accepted). */
const probed: ProbeTarget[] = [];
let probeAnswer: (target: ProbeTarget) => void = () => {};
const providerProbe: ProviderProbe = {
  test: async (target) => {
    probed.push(target);
    probeAnswer(target);
  },
  listModels: async () => [],
};

const lines: string[] = [];
const { app, db } = useApp({
  agentWorker: false,
  providerProbe,
  logStream: { write: (l: string) => void lines.push(l) },
  env: {
    ...ADMIN_ENV,
    SITE_MODELS: JSON.stringify([SITE_MODEL, { ...SITE_MODEL, id: "deep", model: "deep-1" }]),
    JUDGE: JSON.stringify({ model: "jev-1", channels: [{ url: "https://judge.example.test/v1/systemone", apiKeyEnv: JUDGE_KEY }], timeoutMs: 2500, dailyLimit: 5000 }),
    IMAGES: JSON.stringify({ enabled: true, model: { baseUrl: "https://pictures.example.test/v1", apiKeyEnv: IMAGE_KEY, pointsMicro: 6_000_000, costMicroUsd: 6000 }, siteUsdPerDay: 5 }),
    TOOLS: JSON.stringify({ web: { enabled: true } }),
    [MODEL_KEY]: FROM_VARIABLE,
    [JUDGE_KEY]: "",
    [IMAGE_KEY]: "",
    [WEB_KEY]: "",
    [UNUSED_KEY]: "sk-variable-UNUSED-0000-Uu22",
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
const set = (o: Owner, name: string, value: string) => send(o, "secret.set", body({ name, value }));
const clear = (o: Owner, name: string) => send(o, "secret.clear", body({ name }));
const page = async (o: Owner): Promise<Answer> => {
  const answer = await o.b.call("GET", "/api/admin/secrets");
  answers.push(answer);
  return answer;
};

const audit = async () =>
  (await db.query<{ command: string; outcome: string; role: string; target_ids: string[]; fields: Record<string, unknown> }>(
    "select command, outcome, role, target_ids, fields from admin_audit where actor <> 'maintenance' order by id",
  )).rows;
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

/** A local judgement endpoint: what each request carried as its key. */
let servers: http.Server[] = [];
const sockets = new Set<net.Socket>();
async function judgeStub(): Promise<{ url: string; keys: string[] }> {
  const keys: string[] = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      keys.push(String(req.headers.authorization ?? "").replace(/^Bearer /, ""));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ answers: { ok: { noul: 0.9 } } }));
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
 * The judgement client as the app builds its own (`keys`: the app's lookup; the channel's name is the configuration's), pointed at the
 * local endpoint: one question, and the key the endpoint was sent — or why nothing was.
 */
async function judgeKey(stub: { url: string; keys: string[] }): Promise<string> {
  const judge = createJudge({ ...app.deps.config.judge!, channels: [{ url: stub.url, apiKeyEnv: JUDGE_KEY }] }, { allowInsecureLocal: true, keys: app.deps.siteKeys });
  const before = stub.keys.length;
  try {
    await judge.ask("state", [{ key: "ok", type: "noul", instructions: "Is this text the word ok?" }]);
  } catch (err) {
    return `failed: ${(err as { reason?: string }).reason ?? "?"}`;
  }
  return stub.keys[before] ?? "nothing sent";
}

describe("the start (revision 2 §2)", () => {
  it("an app whose outside keys are set nowhere starts, and says once which are missing — by name", () => {
    // (This file's app is such a one: the judgement model's variable is empty, and it was built.)
    const missing = parsedLines(lines.slice(0, mark)).filter((l) => l.metric === "site_key_missing");
    expect(missing.map((l) => [l.purpose, l.apiKeyEnv])).toEqual([["judge", JUDGE_KEY]]);
  });
});

describe("with nothing stored: exactly as before the table", () => {
  it("a model's key is its deployment variable; what has no variable is not there to call, search or draw with", async () => {
    const stub = await judgeStub();
    expect(await stored()).toEqual([]);
    expect(await modelKey()).toBe(FROM_VARIABLE);
    expect(await modelKey("deep")).toBe(FROM_VARIABLE);
    expect(await modelThere()).toBe(true);
    expect(await judgeKey(stub)).toBe("failed: key_unset");
    expect(await searchKey()).toBeNull();
    expect(await pictureKey()).toBeNull();
    // Nor is either offered to a reply.
    expect(app.deps.webEngine).toBeNull();
    expect(app.deps.imageEngine).toBeNull();
    expect(app.deps.pictures).toBeNull();
  });

  it("the page lists what the configuration names — purpose, name, source — and no value", async () => {
    const o = await enrolledOwner(app, db);
    const r = await page(o);
    expect(r.status).toBe(200);
    expect(r.json).toEqual({
      secrets: [
        { purpose: "chat_models", name: MODEL_KEY, source: "variable", last4: null, updatedAt: null },
        { purpose: "judge", name: JUDGE_KEY, source: "none", last4: null, updatedAt: null },
        { purpose: "image", name: IMAGE_KEY, source: "none", last4: null, updatedAt: null },
        { purpose: "web_search", name: WEB_KEY, source: "none", last4: null, updatedAt: null },
      ],
    });
    expect(JSON.stringify(r.json)).not.toContain(FROM_VARIABLE);
    // Reading the list leaves no audit row.
    expect(await audit()).toEqual([]);
  });
});

describe("secret.set, secret.clear: live for the next call", () => {
  it("a key set in the back office is used by the next site-model call, judge call, web search and picture call, with no restart; cleared, the deployment variable answers again", async () => {
    const o = await enrolledOwner(app, db);
    const stub = await judgeStub();
    const typed = { [MODEL_KEY]: "sk-typed-MODEL-1111-Mm01", [JUDGE_KEY]: "sk-typed-JUDGE-2222-Jj02", [IMAGE_KEY]: "sk-typed-IMAGE-3333-Ii03", [WEB_KEY]: "sk-typed-WEBSEARCH-4444-Ww04" };

    for (const [name, value] of Object.entries(typed)) {
      const r = await set(o, name, value);
      expect([name, r.status]).toEqual([name, 200]);
      expect(r.json).toMatchObject({ replayed: false, receipt: { command: "secret.set", result: { name, source: "table", last4: value.slice(-4), updatedAt: expect.any(String) } } });
      expect(Object.keys(r.json.receipt.result).sort()).toEqual(["last4", "name", "source", "updatedAt"]);
    }
    // The very next call of each reader carries the stored key — the same app, nothing restarted.
    expect(await modelKey()).toBe(typed[MODEL_KEY]);
    expect(await modelKey("deep")).toBe(typed[MODEL_KEY]);
    expect(await judgeKey(stub)).toBe(typed[JUDGE_KEY]);
    expect(await searchKey()).toBe(typed[WEB_KEY]);
    expect(await pictureKey()).toBe(typed[IMAGE_KEY]);
    // And what had no key is offered to replies from now on.
    expect(app.deps.webEngine).not.toBeNull();
    expect(app.deps.imageEngine).not.toBeNull();
    expect(app.deps.pictures).not.toBeNull();

    const listed = (await page(o)).json.secrets as Array<{ name: string; source: string; last4: string | null; updatedAt: string | null }>;
    expect(listed.map((s) => [s.name, s.source, s.last4])).toEqual(Object.entries(typed).map(([name, value]) => [name, "table", value.slice(-4)]));
    for (const s of listed) expect(Number.isNaN(Date.parse(s.updatedAt!))).toBe(false);

    // Set again: the newer value, at once.
    expect((await set(o, MODEL_KEY, "sk-typed-MODEL-5555-Mm05")).status).toBe(200);
    expect(await modelKey()).toBe("sk-typed-MODEL-5555-Mm05");
    expect(await stored()).toHaveLength(4);

    // Cleared: the deployment variable of the name again where there is one, nothing where there is none.
    const cleared = await clear(o, MODEL_KEY);
    expect(cleared.json).toMatchObject({ receipt: { command: "secret.clear", result: { name: MODEL_KEY, wasSet: true, source: "variable", last4: null, updatedAt: null } } });
    expect(await modelKey()).toBe(FROM_VARIABLE);
    for (const name of [JUDGE_KEY, IMAGE_KEY, WEB_KEY]) {
      expect((await clear(o, name)).json).toMatchObject({ receipt: { result: { name, wasSet: true, source: "none" } } });
    }
    expect(await judgeKey(stub)).toBe("failed: key_unset");
    expect(await searchKey()).toBeNull();
    expect(await pictureKey()).toBeNull();
    expect(app.deps.webEngine).toBeNull();
    expect(app.deps.pictures).toBeNull();
    expect(await stored()).toEqual([]);
    // Clearing what is not stored is said so, and changes nothing.
    expect((await clear(o, MODEL_KEY)).json).toMatchObject({ receipt: { result: { wasSet: false, source: "variable" } } });
    expect(await modelKey()).toBe(FROM_VARIABLE);

    // Each is an audit row naming the key — its name, never more.
    const rows = await audit();
    expect(rows.map((r) => [r.command, r.outcome])).toEqual([...Array(5).fill(["secret.set", "ok"]), ...Array(5).fill(["secret.clear", "ok"])]);
    expect(rows[0]).toMatchObject({ role: "owner", target_ids: [], fields: { name: MODEL_KEY } });
    expect(rows.at(-1)).toMatchObject({ fields: { name: MODEL_KEY, wasSet: false } });
  });

  it("a model whose variable is empty is there to call once its key is stored, and gone again once it is cleared", async () => {
    const o = await enrolledOwner(app, db);
    const before = process.env[MODEL_KEY];
    process.env[MODEL_KEY] = "";
    try {
      expect(await modelThere()).toBe(false);
      expect(await modelKey()).toBeNull();
      expect((await set(o, MODEL_KEY, TYPED)).status).toBe(200);
      expect(await modelThere()).toBe(true);
      expect(await modelKey()).toBe(TYPED);
      expect((await clear(o, MODEL_KEY)).json).toMatchObject({ receipt: { result: { wasSet: true, source: "none" } } });
      expect(await modelThere()).toBe(false);
    } finally {
      process.env[MODEL_KEY] = before;
    }
  });

  it("the white space around a pasted key is dropped; a key of under 12 characters shows none of itself", async () => {
    const o = await enrolledOwner(app, db);
    expect((await set(o, MODEL_KEY, `  ${TYPED}\n`)).json).toMatchObject({ receipt: { result: { last4: "4T9x" } } });
    expect(await modelKey()).toBe(TYPED);
    expect((await set(o, JUDGE_KEY, "shortkey-01")).json).toMatchObject({ receipt: { result: { source: "table", last4: null } } });
    expect((await stored()).find((r) => r.name === JUDGE_KEY)).toMatchObject({ last4: null });
  });
});

describe("the typed value is in the sealed row and nowhere else", () => {
  it("no log line, audit row, operation row, security-log row, receipt or error holds it — set, set again with the same operation id, tested, refused, cleared", async () => {
    const o = await enrolledOwner(app, db);
    const first = body({ name: MODEL_KEY, value: TYPED });
    expect((await send(o, "secret.set", first)).status).toBe(200);
    // The same operation, sent again (a lost answer): its stored receipt.
    expect((await post(o, "secret.set", first)).json).toMatchObject({ replayed: true, receipt: { result: { name: MODEL_KEY, last4: "4T9x" } } });
    expect((await post(o, "secret.test", body({ name: MODEL_KEY }))).status).toBe(200);
    // Refusals that carry the value in their input: no proof; a name that may not be stored; a value the schema refuses; an unknown field.
    expect((await post(o, "secret.set", body({ name: MODEL_KEY, value: TYPED }))).json).toMatchObject({ error: "proof_required" });
    expect((await set(o, "AUTH_SECRET", TYPED)).json).toMatchObject({ error: "secret_name_refused" });
    expect((await set(o, UNUSED_KEY, TYPED)).json).toMatchObject({ error: "secret_name_refused" });
    expect((await set(o, MODEL_KEY, `${TYPED} with spaces`)).json).toMatchObject({ error: "invalid_input" });
    expect((await send(o, "secret.set", body({ name: MODEL_KEY, value: TYPED, note: TYPED }))).json).toMatchObject({ error: "invalid_input" });
    expect((await send(o, "secret.clear", body({ name: MODEL_KEY, value: TYPED }))).json).toMatchObject({ error: "invalid_input" });
    await db.query("update operators set role = 'support' where id = $1", [o.operatorId]);
    expect((await post(o, "secret.set", body({ name: MODEL_KEY, value: TYPED }))).json).toMatchObject({ error: "forbidden" });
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
      // (Where a factor proof's hash is kept: it covers the name alone too.)
      sessions: await everyRow("operator_sessions"),
    };
    expect(kept.audit).toContain(MODEL_KEY);
    expect(kept.operations).toContain("secret.set");
    for (const [where, text] of Object.entries(kept)) for (const form of forms) expect([where, text.includes(form)]).toEqual([where, false]);
    // No log line holds a sealed value either.
    const [row] = await stored();
    expect(row).toMatchObject({ name: MODEL_KEY, last4: "4T9x" });
    expect(row!.sealed.includes(Buffer.from(TYPED, "utf8"))).toBe(false);
    for (const form of [row!.sealed.toString("hex"), row!.sealed.toString("base64")]) expect(logged.includes(form) || kept.answers.includes(form) || kept.audit.includes(form) || kept.operations.includes(form)).toBe(false);

    expect((await clear(o, MODEL_KEY)).status).toBe(200);
    expect(await everyRow("site_secrets")).toBe("");
    for (const form of forms) expect(lines.slice(mark).join("\n").includes(form) || JSON.stringify(answers).includes(form)).toBe(false);
  });

  it("the operation's fingerprint covers the name alone: the same operation id with another value is the same operation — its receipt, and nothing stored anew", async () => {
    const o = await enrolledOwner(app, db);
    const first = body({ name: MODEL_KEY, value: TYPED });
    expect((await send(o, "secret.set", first)).json).toMatchObject({ replayed: false });
    const again = await post(o, "secret.set", { ...first, input: { name: MODEL_KEY, value: "sk-another-VALUE-0000-Aa99" } });
    expect(again.json).toMatchObject({ replayed: true, receipt: { result: { last4: "4T9x" } } });
    expect(await modelKey()).toBe(TYPED);
    // Another name under that id is another operation: refused.
    expect((await send(o, "secret.set", { ...first, input: { name: JUDGE_KEY, value: TYPED } })).json).toMatchObject({ error: "operation_mismatch" });
    expect((await stored()).map((r) => r.name)).toEqual([MODEL_KEY]);
  });
});

describe("what is refused", () => {
  it("a service secret's name, a name the configuration does not use, and a name that is no variable's — for set, clear and test alike; nothing is stored", async () => {
    const o = await enrolledOwner(app, db);
    for (const name of ["AUTH_SECRET", "PROVIDER_KEY_SECRET", "DATABASE_URL", "ADMIN_AUTH_SECRET", "auth_secret", UNUSED_KEY]) {
      expect([name, (await set(o, name, TYPED)).json]).toMatchObject([name, { error: "secret_name_refused", message: expect.stringContaining("外部服务") }]);
      expect([name, (await clear(o, name)).json.error]).toEqual([name, "secret_name_refused"]);
      expect([name, (await post(o, "secret.test", body({ name }))).json.error]).toEqual([name, "secret_name_refused"]);
    }
    for (const name of ["", "not a variable", "9STARTS_WITH_A_DIGIT", "X".repeat(65), "DROP;TABLE"]) {
      expect([name, (await set(o, name, TYPED)).json.error]).toEqual([name, "invalid_input"]);
    }
    for (const value of ["", "short", "has a space in it", "x".repeat(1001), "line\nbreak-in-the-key"]) {
      expect([value.slice(0, 20), (await set(o, MODEL_KEY, value)).json.error]).toEqual([value.slice(0, 20), "invalid_input"]);
    }
    expect(await stored()).toEqual([]);
    expect(await modelKey()).toBe(FROM_VARIABLE);
    // Each refusal is a row with its code and nothing else.
    const rows = await audit();
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r).toMatchObject({ target_ids: [], fields: {} });
    expect(new Set(rows.map((r) => r.outcome))).toEqual(new Set(["secret_name_refused", "invalid_input"]));
  });

  it("set and clear need a fresh proof made for that very command; test does not", async () => {
    const o = await enrolledOwner(app, db);
    expect((await post(o, "secret.set", body({ name: MODEL_KEY, value: TYPED }))).json).toMatchObject({ error: "proof_required" });
    expect((await post(o, "secret.clear", body({ name: MODEL_KEY }))).json).toMatchObject({ error: "proof_required" });
    // A proof made for one name does not store under another.
    const asked = body({ name: JUDGE_KEY, value: TYPED });
    answers.push(await o.prove({ command: "secret.set", ...asked }));
    expect((await post(o, "secret.set", { ...asked, input: { name: MODEL_KEY, value: TYPED } })).json).toMatchObject({ error: "proof_required" });
    expect(await stored()).toEqual([]);
    expect((await post(o, "secret.test", body({ name: MODEL_KEY }))).status).toBe(200);
  });

  it("every role but the owner: 403 forbidden for the three commands and the page, each command's refusal a row; nothing is stored", async () => {
    const o = await enrolledOwner(app, db);
    for (const role of ROLES.filter((r) => r !== "owner")) {
      await db.query("update operators set role = $2 where id = $1", [o.operatorId, role]);
      // (The permission is looked at before any proof: none is made here.)
      expect([role, (await post(o, "secret.set", body({ name: MODEL_KEY, value: TYPED }))).status]).toEqual([role, 403]);
      expect([role, (await post(o, "secret.clear", body({ name: MODEL_KEY }))).status]).toEqual([role, 403]);
      expect([role, (await post(o, "secret.test", body({ name: MODEL_KEY }))).json]).toEqual([role, { error: "forbidden" }]);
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
  it("one moved from another row, one sealed under another secret, and a person's sealed provider key: no key, 'unreadable' on the page, and the variable is not used in its place", async () => {
    const o = await enrolledOwner(app, db);
    expect((await set(o, JUDGE_KEY, TYPED)).status).toBe(200);
    const judgeRow = (await stored())[0]!;
    const secret = app.deps.config.providerKeySecret;
    const person = { ownerId: randomUUID(), providerId: randomUUID() };
    const put = async (sealed: Buffer) => {
      await db.query(
        "insert into site_secrets (name, sealed, last4, audit_id) values ($1, $2, 'T9x4', $3) on conflict (name) do update set sealed = excluded.sealed",
        [MODEL_KEY, sealed, judgeRow.audit_id],
      );
      // (Written past the command: the app notices within its hold; the test has it read now.)
      await app.deps.siteKeys.reload();
    };
    for (const sealed of [judgeRow.sealed, sealSiteKey(TYPED, "another-provider-key-secret-000000000", MODEL_KEY), sealKey(TYPED, secret, person), Buffer.from("garbage")]) {
      await put(sealed);
      expect(await modelKey()).toBeNull();
      expect(await modelThere()).toBe(false);
      const listed = (await page(o)).json.secrets as Array<{ name: string; source: string; last4: string | null }>;
      expect(listed.find((s) => s.name === MODEL_KEY)).toMatchObject({ source: "unreadable", last4: null });
      // The row it was sealed for still opens.
      expect(listed.find((s) => s.name === JUDGE_KEY)).toMatchObject({ source: "table", last4: "4T9x" });
    }
    // Testing it says there is no key; nothing is called.
    expect((await post(o, "secret.test", body({ name: MODEL_KEY }))).json).toMatchObject({ receipt: { result: { source: "unreadable", checks: [{ purpose: "chat_models", outcome: "not_set" }] } } });
    expect(probed).toEqual([]);
    // Set again, or cleared, it is mended.
    expect((await set(o, MODEL_KEY, "sk-typed-MODEL-6666-Mm06")).status).toBe(200);
    expect(await modelKey()).toBe("sk-typed-MODEL-6666-Mm06");
    await put(judgeRow.sealed);
    expect((await clear(o, MODEL_KEY)).json).toMatchObject({ receipt: { result: { wasSet: true, source: "variable" } } });
    expect(await modelKey()).toBe(FROM_VARIABLE);
  });
});

describe("secret.test: one cheap call with the key as it is now", () => {
  it("says works, refused or unreachable for a model gateway — once per gateway, with the stored key before the variable — and stores nothing", async () => {
    const o = await enrolledOwner(app, db);
    const test = async () => (await post(o, "secret.test", body({ name: MODEL_KEY }))).json;

    expect(await test()).toMatchObject({ replayed: false, receipt: { command: "secret.test", result: { name: MODEL_KEY, source: "variable", checks: [{ purpose: "chat_models", outcome: "works" }] } } });
    // Two models share the gateway and the key: one call.
    expect(probed).toEqual([{ protocol: "openai_chat", baseUrl: app.deps.config.siteModels[0]!.baseUrl, apiKey: FROM_VARIABLE }]);

    expect((await set(o, MODEL_KEY, TYPED)).status).toBe(200);
    probed.length = 0;
    probeAnswer = () => {
      throw new ProviderCallError("provider_rejected", 401);
    };
    expect(await test()).toMatchObject({ receipt: { result: { source: "table", checks: [{ purpose: "chat_models", outcome: "refused" }] } } });
    expect(probed.map((p) => p.apiKey)).toEqual([TYPED]);
    probeAnswer = () => {
      throw new ProviderCallError("provider_unavailable", 503);
    };
    expect(await test()).toMatchObject({ receipt: { result: { checks: [{ purpose: "chat_models", outcome: "unreachable" }] } } });
    probeAnswer = () => {
      throw new Error(`upstream said something about ${TYPED}`);
    };
    const failed = await test();
    expect(failed).toMatchObject({ receipt: { result: { checks: [{ purpose: "chat_models", outcome: "unreachable" }] } } });
    // The answer is words only: nothing an upstream said, never the key.
    expect(Object.keys(failed.receipt.result).sort()).toEqual(["checks", "name", "source"]);
    expect(JSON.stringify(answers)).not.toContain(TYPED);
    expect(lines.slice(mark).join("\n")).not.toContain(TYPED);

    // A test stores nothing: the row is the set's, and each test is an audit row with the name.
    expect((await stored()).map((r) => r.name)).toEqual([MODEL_KEY]);
    expect((await audit()).filter((r) => r.command === "secret.test").map((r) => [r.outcome, r.fields])).toEqual(Array(4).fill(["ok", { name: MODEL_KEY }]));
  });

  it("a key that is set nowhere is 'not_set' and nothing is called; Exa's search has no free call, so its key 'cannot_test'; the picture engine's is tested by its gateway's listing", async () => {
    const o = await enrolledOwner(app, db);
    const test = async (name: string) => (await post(o, "secret.test", body({ name }))).json.receipt.result;

    expect(await test(JUDGE_KEY)).toEqual({ name: JUDGE_KEY, source: "none", checks: [{ purpose: "judge", outcome: "not_set" }] });
    expect(await test(IMAGE_KEY)).toEqual({ name: IMAGE_KEY, source: "none", checks: [{ purpose: "image", outcome: "not_set" }] });
    expect(await test(WEB_KEY)).toEqual({ name: WEB_KEY, source: "none", checks: [{ purpose: "web_search", outcome: "not_set" }] });
    expect(probed).toEqual([]);

    expect((await set(o, WEB_KEY, "sk-typed-WEBSEARCH-4444-Ww04")).status).toBe(200);
    expect(await test(WEB_KEY)).toEqual({ name: WEB_KEY, source: "table", checks: [{ purpose: "web_search", outcome: "cannot_test" }] });
    expect(probed).toEqual([]);

    expect((await set(o, IMAGE_KEY, "sk-typed-IMAGE-3333-Ii03")).status).toBe(200);
    expect(await test(IMAGE_KEY)).toEqual({ name: IMAGE_KEY, source: "table", checks: [{ purpose: "image", outcome: "works" }] });
    expect(probed).toEqual([{ protocol: "openai_chat", baseUrl: app.deps.config.images.model.baseUrl, apiKey: "sk-typed-IMAGE-3333-Ii03" }]);
  });
});
