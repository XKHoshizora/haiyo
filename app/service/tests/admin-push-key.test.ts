import { createPublicKey, generateKeyPairSync, randomUUID, verify } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.ts";
import type { PushEnv } from "../src/push/devices.ts";
import { api, befriend, cookieHeaderFrom, signIn, signUp, type Actor } from "./helpers/actors.ts";
import { fakeApns, type ApnsRequest } from "./helpers/apns.ts";
import { NO_ANSWER_FLOOR, useApp } from "./helpers/harness.ts";
import { ADMIN_ENV, clearOperators, enrolledOwner, parsedLines, type Answer, type Owner } from "./helpers/operators.ts";

/**
 * Push in the back office (docs/design/2026-12-09-admin-external-services.md, revision 5): the signing key and its id are ONE stored
 * value (slot `push`, the JSON `{"keyId","p8"}`), entered on 外部服务 and used by the next push with no restart; the sender holds one
 * numbered credential at a time; `secret.test` asks each of Apple's hosts once for a device that cannot exist; the row says what Apple
 * last said. Against two local stand-ins for Apple's hosts (`BuildOptions.apnsOrigins`): nothing here reaches Apple.
 *
 * This file's site has the iOS app's Team ID and bundle id and NO key in its deployment (`APNS_KEY_ID`, `APNS_KEY_P8` empty): its
 * first pair can only come from the page.
 */
const production = await fakeApns();
const sandbox = await fakeApns();
afterAll(async () => {
  await production.close();
  await sandbox.close();
});
const ORIGINS: Readonly<Record<PushEnv, string>> = { production: production.url, sandbox: sandbox.url };

const lines: string[] = [];
const { app, db } = useApp({
  agentWorker: false,
  apnsOrigins: ORIGINS,
  logStream: { write: (l: string) => void lines.push(l) },
  env: { ...ADMIN_ENV, APPLE_TEAM_ID: "ABCDE12345", APPLE_BUNDLE_ID: "org.haiyo.app", APNS_KEY_ID: "", APNS_KEY_P8: "" },
});
/** The app as the people's helpers reach it: on the user host (with the back office on, the site answers people there alone). */
const people = new Proxy(app, {
  get(target, prop) {
    if (prop !== "inject") return Reflect.get(target, prop);
    return (opts: { headers?: Record<string, string> }) => target.inject({ ...opts, headers: { host: new URL(target.deps.config.appOrigin).host, ...opts.headers } } as never);
  },
});

const pem = () => generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
/** Two pairs as Apple's console gives them: a Key ID, and the `.p8` file's text. */
const FIRST = { keyId: "FIRSTKEY01", p8: pem() };
const SECOND = { keyId: "SECONDKEY2", p8: pem() };

let mark = 0;
let answers: Answer[] = [];
beforeEach(async () => {
  mark = lines.length;
  answers = [];
  production.reset();
  sandbox.reset();
  await clearOperators(db);
  // The clean-up between tests emptied `site_secrets` under the app: have it read again, and the sender see that no pair is left (it
  // drops the one it held, its connections and what Apple said of it).
  await app.deps.siteKeys.reload();
  expect(app.deps.apns!.hasKey!()).toBe(false);
});

const body = (input: Record<string, unknown>) => ({ operationId: randomUUID(), input, reasonCategory: "other", caseRef: "R-1210-5" });
type Body = ReturnType<typeof body>;
async function post(o: Owner, command: string, b: Body): Promise<Answer> {
  const answer = await o.b.call("POST", `/api/admin/commands/${command}`, b);
  answers.push(answer);
  return answer;
}
/** A command's input without its secret field (`value`): what the dialog binds a proof to (app/admin/src/kit/CommandDialog.jsx `secretFields`). */
const withoutValue = (input: Record<string, unknown>) => Object.fromEntries(Object.entries(input).filter(([k]) => k !== "value"));
/**
 * The dialog's way: a fresh proof bound to this command as production binds it — the request WITHOUT its secret field, never the key —
 * then the command. The proof's request as it went out is checked: exactly the code and that proof (compared as a boolean, so a failure
 * never prints what was sent).
 */
async function send(o: Owner, command: string, b: Body): Promise<Answer> {
  const proof = { command, ...b, input: withoutValue(b.input) };
  const call = o.b.call.bind(o.b);
  let outbound: unknown = null;
  o.b.call = async (method, url, sent, headers) => {
    if (url === "/api/admin/auth/two-factor/verify-totp") outbound = sent;
    return call(method, url, sent, headers);
  };
  try {
    answers.push(await o.prove(proof));
  } finally {
    o.b.call = call;
  }
  const { code, proof: sentProof, ...rest } = (outbound ?? {}) as Record<string, unknown>;
  const exact = typeof code === "string" && Object.keys(rest).length === 0 && isDeepStrictEqual(sentProof, { command, operationId: b.operationId, input: withoutValue(b.input), reasonCategory: b.reasonCategory, caseRef: b.caseRef });
  expect(exact, `${command}: the proof's request is the code and the request without its value`).toBe(true);
  return post(o, command, b);
}
/** 更换 on push's row: the two inputs combined into the one secret field. */
const setPair = (o: Owner, pair: { keyId: unknown; p8: unknown } | string) => send(o, "secret.set", body({ slot: "push", value: typeof pair === "string" ? pair : JSON.stringify(pair) }));
const test = async (o: Owner): Promise<string> => (await post(o, "secret.test", body({ slot: "push" }))).json.receipt.result.outcome;
interface PushRow {
  slot: string;
  purpose: string;
  source: string;
  last4: string | null;
  apple?: Array<{ env: PushEnv; answer: string; at: string | null }>;
}
const pushRow = async (o: Owner): Promise<PushRow> => {
  const answer = await o.b.call("GET", "/api/admin/secrets");
  answers.push(answer);
  return (answer.json.secrets as PushRow[]).find((r) => r.slot === "push")!;
};
const stored = async () => (await db.query<{ name: string; last4: string | null; sealed: Buffer }>("select name, last4, sealed from site_secrets")).rows;
const everyRow = async (table: string): Promise<string> =>
  (await db.query<{ all: string }>(`select coalesce(string_agg(row_to_json(t)::text, ' '), '') as "all" from ${table} t`)).rows[0]!.all;

/** A push straight through the app's own sender (the notifier's way: tests/push-notify.test.ts). */
const PHONE = "ab".repeat(32);
const note = (env: PushEnv = "production", token = PHONE) => ({ token, env, collapseId: randomUUID(), payload: JSON.stringify({ aps: { alert: { title: "Haiyo", body: "你有新消息" } } }) });
const sender = () => app.deps.apns!;

/** A request's provider token: its key id, its issuer, and whether `p8` signed it. */
function signed(r: ApnsRequest, p8: string): { kid: string; iss: string; valid: boolean } {
  const [h, c, s] = String(r.headers.authorization).replace(/^bearer /, "").split(".");
  const valid = verify("sha256", Buffer.from(`${h}.${c}`), { key: createPublicKey(p8), dsaEncoding: "ieee-p1363" }, Buffer.from(s!, "base64url"));
  return { kid: JSON.parse(Buffer.from(h!, "base64url").toString()).kid, iss: JSON.parse(Buffer.from(c!, "base64url").toString()).iss, valid };
}

describe("the start", () => {
  it("a site with the Team ID and bundle id and no key starts, builds the sender, and says once that push's key is set nowhere", () => {
    const missing = parsedLines(lines.slice(0, mark)).filter((l) => l.metric === "site_key_missing");
    expect(missing.map((l) => [l.purpose, l.slot, l.apiKeyEnv])).toEqual([["push", "push", "APNS_KEY_P8"]]);
    expect(parsedLines(lines.slice(0, mark)).filter((l) => l.metric === "push_off" || l.metric === "push_key_ignored")).toEqual([]);
    expect(app.deps.apns).not.toBeNull();
  });
});

describe("a first pair entered on the page", () => {
  it("with no key anywhere a message pushes nothing; the pair entered signs the very next push — no restart — and is still used after a restart", async () => {
    const o = await enrolledOwner(app, db);
    const a = await signUp(people, "pk_a");
    const b = await signUp(people, "pk_b");
    const { conversationId } = await befriend(people, a, b);
    expect((await api(people, b, "POST", "/api/push/devices", { token: PHONE, env: "production" })).status).toBe(200);
    let txn = 0;
    const say = async () => {
      expect((await api(people, a, "POST", `/api/conversations/${conversationId}/messages`, { text: "hi", clientTxn: `pk${++txn}` })).status).toBe(201);
      await app.push.idle();
    };

    // The row is there with no key; the site has a phone on production, of which Apple has said nothing yet.
    expect(await pushRow(o)).toEqual({ slot: "push", purpose: "push", ordinal: 1, source: "none", last4: null, updatedAt: null, sharedWith: [], apple: [{ env: "production", answer: "none", at: null }] });
    await say();
    expect(production.requests).toHaveLength(0);
    // Nothing read or counted for a push: as a site without push.
    expect(app.push.flush()).toEqual({ sent: 0, removed: 0, present: 0, coalesced: 0, stale: 0, failed: {} });

    const set = await setPair(o, FIRST);
    expect(set.status).toBe(200);
    expect(set.json).toMatchObject({ replayed: false, receipt: { command: "secret.set", result: { slot: "push", source: "table", last4: "EY01", updatedAt: expect.any(String) } } });
    expect(Object.keys(set.json.receipt.result).sort()).toEqual(["last4", "slot", "source", "updatedAt"]);

    await say();
    expect(production.requests).toHaveLength(1);
    const r = production.requests[0]!;
    expect([r.path, r.headers["apns-topic"]]).toEqual([`/3/device/${PHONE}`, "org.haiyo.app"]);
    expect(signed(r, FIRST.p8)).toEqual({ kid: "FIRSTKEY01", iss: "ABCDE12345", valid: true });
    expect(app.push.flush()).toMatchObject({ sent: 1, failed: {} });
    expect(await pushRow(o)).toMatchObject({ source: "table", last4: "EY01", apple: [{ env: "production", answer: "delivered", at: expect.any(String) }] });

    // After a restart: a new app on the same database and configuration reads the stored pair at its first push.
    const other = await buildApp(
      { config: app.deps.config, db: app.deps.db },
      {
        answerFloor: NO_ANSWER_FLOOR,
        staleRunSweep: false,
        proactive: false,
        memory: false,
        agentWorker: false,
        tools: false,
        greeting: false,
        heartbeat: false,
        pushTimer: false,
        noteJudgeTimer: false,
        friendsTimer: false,
        lookWriter: false,
        errandsSweepTimer: false,
        mail: { sender: false },
        apnsOrigins: ORIGINS,
      },
    );
    try {
      await other.ready();
      expect(await other.deps.apns!.send(note())).toEqual({ outcome: "sent" });
    } finally {
      await other.close();
    }
    expect(production.requests).toHaveLength(2);
    expect(signed(production.requests[1]!, FIRST.p8)).toEqual({ kid: "FIRSTKEY01", iss: "ABCDE12345", valid: true });

    // 清除 with no deployment pair behind it: no key again, nothing sent.
    expect((await send(o, "secret.clear", body({ slot: "push" }))).json).toMatchObject({ receipt: { result: { slot: "push", wasSet: true, source: "none" } } });
    expect(sender().hasKey!()).toBe(false);
    await say();
    expect(production.requests).toHaveLength(2);
  });
});

describe("one credential at a time, numbered", () => {
  it("saved again unchanged keeps the token and the connection; another pair signs the next push with its own id, on a new connection", async () => {
    const o = await enrolledOwner(app, db);
    expect((await setPair(o, FIRST)).status).toBe(200);
    expect(await sender().send(note())).toEqual({ outcome: "sent" });
    // The same pair again (the `.p8` pasted with CRLF this time: the same key text once kept).
    expect((await setPair(o, { keyId: FIRST.keyId, p8: FIRST.p8.replace(/\n/g, "\r\n") })).status).toBe(200);
    expect(await sender().send(note())).toEqual({ outcome: "sent" });
    const [first, again] = production.requests;
    // (Compared as a boolean: a failure never prints a provider token.)
    expect(again!.headers.authorization === first!.headers.authorization, "the same provider token").toBe(true);
    expect(again!.connection).toBe(first!.connection);

    expect((await setPair(o, SECOND)).json).toMatchObject({ receipt: { result: { last4: "KEY2" } } });
    expect(await sender().send(note())).toEqual({ outcome: "sent" });
    const next = production.requests[2]!;
    expect(signed(next, SECOND.p8)).toEqual({ kid: "SECONDKEY2", iss: "ABCDE12345", valid: true });
    expect(next.connection).not.toBe(first!.connection);
  });

  it("a refusal arriving late for the old pair pauses nothing: that push goes again with the pair in effect, and the next is sent", async () => {
    const o = await enrolledOwner(app, db);
    expect((await setPair(o, FIRST)).status).toBe(200);
    let release!: (a: { status: number; reason: string }) => void;
    production.answer({ hold: new Promise((r) => (release = r)) });
    const late = sender().send(note());
    await production.waitFor(1);
    // 更换 while that push is out.
    expect((await setPair(o, SECOND)).status).toBe(200);
    release({ status: 403, reason: "InvalidProviderToken" });
    expect(await late).toEqual({ outcome: "sent" });
    // The retried request: the new pair's id AND signed by the new pair's key.
    expect(signed(production.requests[1]!, SECOND.p8)).toEqual({ kid: "SECONDKEY2", iss: "ABCDE12345", valid: true });
    expect(await sender().send(note())).toEqual({ outcome: "sent" });
    expect(production.requests).toHaveLength(3);
    // A refusal of the pair in effect does pause its host (THE RULE OF A PAUSE), and 更换 clears it at once.
    production.answer({ status: 403, reason: "InvalidProviderToken" });
    expect(await sender().send(note())).toEqual({ outcome: "failed", why: "auth" });
    expect(await sender().send(note())).toEqual({ outcome: "failed", why: "paused" });
    expect((await setPair(o, FIRST)).status).toBe(200);
    expect(await sender().send(note())).toEqual({ outcome: "sent" });
  });
});

describe("the key id and the key cannot be stored apart", () => {
  it("anything but the two together is refused; a pair that fails start-up's checks is refused naming which of the two is wrong; nothing is stored", async () => {
    const o = await enrolledOwner(app, db);
    for (const value of ["sk-just-a-key-0000-Kk11", JSON.stringify({ keyId: FIRST.keyId }), JSON.stringify({ p8: FIRST.p8 }), JSON.stringify([FIRST.keyId, FIRST.p8]), JSON.stringify({ keyId: 1234567890, p8: FIRST.p8 }), "x".repeat(10_001)]) {
      expect([value.slice(0, 24), (await setPair(o, value)).json.error]).toEqual([value.slice(0, 24), "invalid_input"]);
    }
    const NOT_A_KEY = "-----BEGIN PRIVATE KEY-----\nCANARYNOTAKEYCANARYNOTAKEY\n-----END PRIVATE KEY-----";
    const refused: Array<[{ keyId: string; p8: string }, string, string]> = [
      [{ keyId: "firstkey01", p8: FIRST.p8 }, "key_id", "密钥编号不对"],
      [{ keyId: "FIRSTKEY0", p8: FIRST.p8 }, "key_id", "密钥编号不对"],
      [{ keyId: FIRST.keyId, p8: NOT_A_KEY }, "p8", "密钥文件不对"],
      [{ keyId: FIRST.keyId, p8: "" }, "p8", "密钥文件不对"],
      [{ keyId: "x", p8: NOT_A_KEY }, "both", "都不对"],
    ];
    for (const [pair, wrong, words] of refused) {
      const r = await setPair(o, pair);
      expect([pair.keyId, r.status, r.json]).toMatchObject([pair.keyId, 400, { error: "push_pair_refused", wrong, message: expect.stringContaining(words) }]);
    }
    expect((await stored()).length).toBe(0);
    expect(sender().hasKey!()).toBe(false);
    // Nothing of a refused key in any answer (a boolean: a failure prints no answer).
    expect(JSON.stringify(answers).includes("CANARYNOTAKEY"), "a refused key in an answer").toBe(false);
  });
});

describe("the .p8 and the token are in the sealed row and nowhere else", () => {
  it("no log line, audit row, operation row, security-log row, receipt or error holds the key or a provider token", async () => {
    const o = await enrolledOwner(app, db);
    const first = body({ slot: "push", value: JSON.stringify(FIRST) });
    expect((await send(o, "secret.set", first)).status).toBe(200);
    // The same operation again (a lost answer): its stored receipt.
    expect((await post(o, "secret.set", first)).json).toMatchObject({ replayed: true, receipt: { result: { slot: "push", last4: "EY01" } } });
    // Refused with the key in its input: no proof; the id wrong.
    expect((await post(o, "secret.set", body({ slot: "push", value: JSON.stringify(SECOND) }))).json).toMatchObject({ error: "proof_required" });
    expect((await setPair(o, { keyId: "bad", p8: SECOND.p8 })).json).toMatchObject({ error: "push_pair_refused", wrong: "key_id" });
    // Used: a push delivered, one refused (the sandbox's), a test, the page.
    expect(await sender().send(note())).toEqual({ outcome: "sent" });
    sandbox.answer({ status: 403, reason: "InvalidProviderToken" });
    expect(await sender().send(note("sandbox", "cd".repeat(32)))).toEqual({ outcome: "failed", why: "auth" });
    expect(await test(o)).toBe("not_refused");
    await pushRow(o);
    expect((await send(o, "secret.clear", body({ slot: "push" }))).status).toBe(200);

    const tokens = [...production.requests, ...sandbox.requests].map((r) => String(r.headers.authorization).replace(/^bearer /, ""));
    expect(tokens.length).toBeGreaterThanOrEqual(4);
    // The keys' text, each line of it, as typed and as JSON carries it; each token whole and its signature alone.
    const keyLines = [FIRST.p8, SECOND.p8].flatMap((p) => p.split("\n").filter((l) => l.length >= 20 && !l.startsWith("-----")));
    const forms = [...keyLines, JSON.stringify(FIRST.p8).slice(1, -1), JSON.stringify(SECOND.p8).slice(1, -1), ...tokens, ...tokens.map((t) => t.split(".")[2]!)];
    const logged = lines.slice(mark).join("\n");
    // (Every check here a boolean with a label that holds nothing of a key or a token: a failure prints neither.)
    expect(logged.includes("secret.set"), "the log names secret.set").toBe(true);
    const kept = {
      log: logged,
      answers: JSON.stringify(answers),
      audit: await everyRow("admin_audit"),
      operations: await everyRow("admin_operations"),
      security: await everyRow("security_log"),
      sessions: await everyRow("operator_sessions"),
    };
    expect(kept.audit.includes("push"), "the audit names push").toBe(true);
    for (const [where, text] of Object.entries(kept)) forms.forEach((form, i) => expect(text.includes(form), `${where} holds secret form #${i}`).toBe(false));
  });
});

describe("测试 (secret.test) of push's pair", () => {
  it("one request to each host for a device that cannot exist: a 403 is refused, a 400 for the device on both is not_refused, no answer is unreachable — and nothing the sender keeps changes", async () => {
    const o = await enrolledOwner(app, db);
    expect(await test(o)).toBe("not_set");
    expect([production.requests.length, sandbox.requests.length]).toEqual([0, 0]);
    expect((await setPair(o, FIRST)).status).toBe(200);

    production.answer({ status: 403, reason: "InvalidProviderToken" });
    expect(await test(o)).toBe("refused");
    sandbox.answer({ status: 403, reason: "ExpiredProviderToken" });
    expect(await test(o)).toBe("refused");
    production.answer({ status: 400, reason: "BadDeviceToken" });
    sandbox.answer({ status: 400, reason: "BadDeviceToken" });
    expect(await test(o)).toBe("not_refused");
    production.answer("reset");
    expect(await test(o)).toBe("unreachable");
    for (const r of [...production.requests, ...sandbox.requests]) {
      expect([r.path, r.headers["apns-push-type"], r.headers["apns-topic"]]).toEqual([`/3/device/${"0".repeat(64)}`, "background", "org.haiyo.app"]);
      expect(signed(r, FIRST.p8)).toEqual({ kid: "FIRSTKEY01", iss: "ABCDE12345", valid: true });
    }
    // A test is no push: the row says nothing from Apple yet, and no host is paused.
    expect((await pushRow(o)).apple).toEqual([]);
    expect(await sender().send(note())).toEqual({ outcome: "sent" });
    // Each test is an audit row naming the slot, and its outcome is one word.
    const rows = (await db.query<{ command: string; fields: Record<string, unknown> }>("select command, fields from admin_audit where command = 'secret.test' order by id")).rows;
    expect(rows.map((r) => r.fields)).toEqual(Array(5).fill({ slot: "push" }));
  });
});

describe("the row: what Apple last said, per environment the site has phones in", () => {
  it("none yet; delivered on one host and the key refused on the other, with when; a new pair starts with none", async () => {
    const o = await enrolledOwner(app, db);
    const a = await signUp(people, "pr_a");
    const b: Actor = await signUp(people, "pr_b");
    const { conversationId } = await befriend(people, a, b);
    expect((await api(people, b, "POST", "/api/push/devices", { token: PHONE, env: "production" })).status).toBe(200);
    // Another session of b's (another phone): a development build, on the sandbox.
    const onSandbox = { ...b, cookie: cookieHeaderFrom((await signIn(people, b.email, b.password)).headers["set-cookie"]) };
    expect((await api(people, onSandbox, "POST", "/api/push/devices", { token: "cd".repeat(32), env: "sandbox" })).status).toBe(200);

    expect((await setPair(o, FIRST)).status).toBe(200);
    expect((await pushRow(o)).apple).toEqual([
      { env: "production", answer: "none", at: null },
      { env: "sandbox", answer: "none", at: null },
    ]);

    sandbox.answer({ status: 403, reason: "InvalidProviderToken" });
    expect((await api(people, a, "POST", `/api/conversations/${conversationId}/messages`, { text: "hi", clientTxn: "pr1" })).status).toBe(201);
    await app.push.idle();
    expect([production.requests.length, sandbox.requests.length]).toEqual([1, 1]);
    const row = await pushRow(o);
    expect(row.apple).toEqual([
      { env: "production", answer: "delivered", at: expect.any(String) },
      { env: "sandbox", answer: "refused", at: expect.any(String) },
    ]);
    expect(Number.isNaN(Date.parse(row.apple![0]!.at!))).toBe(false);

    // 更换: what Apple said was of the pair before; nothing yet of this one.
    expect((await setPair(o, SECOND)).status).toBe(200);
    expect((await pushRow(o)).apple).toEqual([
      { env: "production", answer: "none", at: null },
      { env: "sandbox", answer: "none", at: null },
    ]);
  });

  it("a 更换 that commits while the row reads which environments have phones: the row says the new key's id beside the new key's answers — never the old key's delivery beside the new id", async () => {
    const o = await enrolledOwner(app, db);
    const b: Actor = await signUp(people, "pr_c");
    expect((await api(people, b, "POST", "/api/push/devices", { token: PHONE, env: "production" })).status).toBe(200);
    expect((await setPair(o, FIRST)).status).toBe(200);
    expect(await sender().send(note())).toEqual({ outcome: "sent" });
    expect(await pushRow(o)).toMatchObject({ last4: "EY01", apple: [{ env: "production", answer: "delivered" }] });

    // The read's query of `push_devices` lets a 更换 commit before it answers.
    const shared = app.deps.db;
    const tx = shared.tx.bind(shared);
    let rotated = false;
    shared.tx = (async (work: Parameters<typeof tx>[0]) =>
      tx(async (t) => {
        const query = t.query;
        t.query = (async (...args: unknown[]) => {
          if (!rotated && String(args[0]).includes("push_devices")) {
            rotated = true;
            expect((await setPair(o, SECOND)).status).toBe(200);
          }
          return (query as (...a: unknown[]) => unknown).apply(t, args);
        }) as typeof t.query;
        try {
          return await work(t);
        } finally {
          t.query = query;
        }
      })) as typeof shared.tx;
    let row: PushRow;
    try {
      row = await pushRow(o);
    } finally {
      shared.tx = tx;
    }
    expect(rotated).toBe(true);
    expect(row).toMatchObject({ last4: "KEY2", apple: [{ env: "production", answer: "none", at: null }] });
  });
});
