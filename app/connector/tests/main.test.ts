// THE PROGRAM (`bin/haiyo-connect.mjs --site <origin> --pair`): the code asked at a prompt (EXT-3: never an argument, so never in the shell's
// history or the process list), pair, name the machine (asked once), then stay connected — in plain Chinese sentences that never carry a
// token or the code.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import type { ApiKeyStore, ForgetOutcome } from "../src/apikey.ts";
import { beginWindow, keyKeeper, main, ON_LINE, VERSION, type MainIo } from "../src/main.ts";
import type { Hidden } from "../src/secret.ts";
import { KeyNotPrivate, type KeyStore, type StoredKey } from "../src/protocol/key.ts";
import { pairingCheck } from "../src/protocol/pairing.ts";

class MemoryStore implements KeyStore {
  kept = new Map<string, StoredKey>();
  private = true;
  failSave = false;
  canKeepPrivately(): boolean {
    return this.private;
  }
  save(k: StoredKey): void {
    if (this.failSave) throw new KeyNotPrivate("test");
    this.kept.set(`${k.site} ${k.connectionId}`, k);
  }
  load(site: string): StoredKey[] {
    return [...this.kept.values()].filter((k) => k.site === site);
  }
  forget(site: string, connectionId: string): void {
    this.kept.delete(`${site} ${connectionId}`);
  }
}

/** A site whose claim answers every code (or only `codes`: any other is the refusal's 404) and whose status answers `state`. */
async function site(state: Record<string, unknown>, codes?: string[]) {
  const claims: Array<Record<string, string>> = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/connector/pair") {
        const b = JSON.parse(body) as Record<string, string>;
        claims.push(b);
        if (codes !== undefined && !codes.includes(b.code!)) return void res.writeHead(404).end(JSON.stringify({ error: "not_found" }));
        return void res.end(JSON.stringify({ check: pairingCheck(b.code!, b.publicKey!) }));
      }
      res.end(JSON.stringify(state));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, claims, close: () => server.close() };
}

/** A stand-in for the system's protected store (K7): what is remembered per site, and every call. */
class MemoryApiKeys implements ApiKeyStore {
  where: string | null = "保存在测试的钥匙串里";
  kept = new Map<string, string>();
  saves = 0;
  /** (K3) A locked keychain: nothing is deleted, and it says so. */
  forgetFails = false;
  forgotAt = new Map<string, number>();
  load(site: string): string | null {
    return this.kept.get(site) ?? null;
  }
  save(site: string, key: string): boolean {
    this.saves += 1;
    if (this.where === null) return false;
    this.kept.set(site, key);
    return true;
  }
  forget(site: string): ForgetOutcome {
    this.forgotAt.set(site, Date.now());
    if (this.forgetFails) return "failed";
    return this.kept.delete(site) ? "deleted" : "absent";
  }
  forgotSince(site: string, at: number): boolean {
    return (this.forgotAt.get(site) ?? -Infinity) >= at;
  }
}

function io(o: { answers?: string[]; connect?: MainIo["connect"]; envKey?: string | null; pasted?: string | Hidden } = {}) {
  const printed: string[] = [];
  const asked: string[] = [];
  const keyAsked: string[] = [];
  const store = new MemoryStore();
  const answers = [...(o.answers ?? [])];
  const connects: Array<{ site: string; keys: StoredKey[]; apiKey: string | null; keyFrom: string | null }> = [];
  const taken = { n: 0 };
  const apiKeys = new MemoryApiKeys();
  const value: MainIo = {
    print: (l) => printed.push(l),
    ask: async (q) => {
      asked.push(q);
      return answers.shift() ?? "";
    },
    takeKeys: () => {
      taken.n += 1;
      const held: Record<string, string> = {};
      if (o.envKey !== undefined && o.envKey !== null) held.anthropic = o.envKey;
      return held;
    },
    askKey: async (q) => {
      keyAsked.push(q);
      const p = o.pasted ?? "";
      return typeof p === "string" ? { kind: "typed", value: p } : p;
    },
    store,
    apiKeys,
    platform: "win32",
    // A computer with Claude Code alone installed (Codex is a record too since 2026-12-11: products.test.ts has the two together).
    find: (p) => (p.id === "claude_code" ? { command: "C:\\fake\\claude.exe", args: [] } : null),
    connect:
      o.connect ??
      (async (c) => {
        connects.push({ site: c.site, keys: c.keys, apiKey: c.held.anthropic?.key ?? null, keyFrom: c.held.anthropic?.from ?? null });
        return 0;
      }),
    pollEveryMs: 1,
  };
  return { value, printed, asked, keyAsked, store, connects, taken, apiKeys };
}

/** A connection kept for the site (a code-free start connects it). */
const saveKey = async (t: ReturnType<typeof io>) =>
  t.store.save({ site: "https://haiyo.org", connectionId: "20000000-0000-4000-8000-000000000001", generation: 1, privateKey: (await import("../src/protocol/key.ts")).newKey() });

describe("haiyo-connect", () => {
  it("pairs: asks the code at a prompt, then the machine's name once, shows the six digits, waits for 确认, keeps the key, connects — never printing the code", async () => {
    const s = await site({ state: "confirmed", connectionId: "20000000-0000-4000-8000-000000000001", generation: 1 });
    const t = io({ answers: ["ABCD2345", "  书房电脑  "] });
    const code = await main(["--site", s.origin, "--pair"], t.value);
    assert.equal(code, 0);
    assert.equal(t.asked.length, 2);
    assert.match(t.asked[0]!, /配对码/);
    assert.equal(s.claims[0]!.code, "ABCD2345");
    assert.equal(s.claims[0]!.machine, "书房电脑");
    assert.equal(s.claims[0]!.os, "windows");
    assert.deepEqual(s.claims[0]!.products, ["claude_code"]);
    const digits = pairingCheck("ABCD2345", s.claims[0]!.publicKey!);
    assert.ok(t.printed.some((l) => l.includes(digits)), "the digits shown");
    const all = [...t.printed, ...t.asked].join("\n");
    assert.ok(!all.includes("ABCD2345"), "the code is never printed");
    assert.ok(!all.includes(s.claims[0]!.publicKey!));
    assert.ok(!all.includes("书房电脑"), "the machine's name is not echoed");
    assert.deepEqual(t.store.load(s.origin).map((k) => k.connectionId), ["20000000-0000-4000-8000-000000000001"]);
    assert.deepEqual(t.connects.map((c) => c.site), [s.origin]);
    s.close();
  });

  it("(EXT-3) the code is never an argument: --code is no line of ours, nothing asked or sent", async () => {
    const s = await site({ state: "confirmed", connectionId: "20000000-0000-4000-8000-000000000001", generation: 1 });
    const t = io({ answers: ["pc"] });
    assert.equal(await main(["--site", s.origin, "--code", "ABCD2345"], t.value), 2);
    assert.equal(await main(["--site", s.origin, "--pair", "ABCD2345"], t.value), 2);
    assert.equal(await main(["--site", s.origin, "--pair", "--pair"], t.value), 2);
    assert.equal(t.asked.length, 0);
    assert.equal(s.claims.length, 0);
    assert.ok(!t.printed.join("").includes("ABCD2345"));
    assert.match(t.printed.at(-1)!, /--pair/);
    s.close();
  });

  it("(EXT-3) the code as typed from the page: lower case, spaces and a hyphen are taken; a malformed one is asked again; one the site refuses (a mistype) is asked again with a sentence saying so", async () => {
    const s = await site({ state: "confirmed", connectionId: "20000000-0000-4000-8000-000000000001", generation: 1 }, ["WXYZ6789"]);
    const t = io({ answers: ["", "abc", "abcd-2345", "pc", " wxyz 6789 "] });
    assert.equal(await main(["--site", s.origin, "--pair"], t.value), 0);
    // Asked: the code, again (empty), again (malformed), the name, then the code again after the site refused the first.
    assert.equal(t.asked.length, 5);
    assert.deepEqual(s.claims.map((c) => c.code), ["ABCD2345", "WXYZ6789"]);
    assert.equal(s.claims[1]!.machine, "pc");
    assert.equal(s.claims[0]!.publicKey, s.claims[1]!.publicKey, "the same key claims again");
    assert.match(t.asked[4]!, /配对码/);
    const all = [...t.printed, ...t.asked].join("\n");
    for (const c of ["ABCD2345", "WXYZ6789", "abcd", "wxyz"]) assert.ok(!all.toUpperCase().includes(c.toUpperCase()), "the code is never printed");
    assert.equal(t.connects.length, 1);
    s.close();
  });

  it("pairing a second Agent on this computer keeps the first: the new window connects only the new key; a code-free start connects both (review #5)", async () => {
    const state = { state: "confirmed", connectionId: "20000000-0000-4000-8000-000000000001", generation: 1 };
    const s = await site(state);
    const t = io({ answers: ["ABCD2345", "pc", "WXYZ6789", "pc"] });
    assert.equal(await main(["--site", s.origin, "--pair"], t.value), 0);
    // The second Agent: another code, another connection, a new key — the same site.
    state.connectionId = "20000000-0000-4000-8000-000000000002";
    assert.equal(await main(["--site", s.origin, "--pair"], t.value), 0);
    s.close();
    assert.deepEqual(t.connects.at(-1)!.keys.map((k) => k.connectionId), ["20000000-0000-4000-8000-000000000002"], "only the new key in the pairing window");
    assert.equal(await main(["--site", s.origin], t.value), 0);
    assert.deepEqual(t.connects.at(-1)!.keys.map((k) => k.connectionId), ["20000000-0000-4000-8000-000000000001", "20000000-0000-4000-8000-000000000002"]);
  });

  it("asks again for an empty or over-long name (60 characters, the site's own limit)", async () => {
    const s = await site({ state: "confirmed", connectionId: "20000000-0000-4000-8000-000000000001", generation: 1 });
    const t = io({ answers: ["ABCD2345", "   ", "x".repeat(61), "ok"] });
    assert.equal(await main(["--site", s.origin, "--pair"], t.value), 0);
    assert.equal(t.asked.length, 4);
    assert.equal(s.claims[0]!.machine, "ok");
    s.close();
  });

  it("a code the owner cancelled or that expired: a plain sentence with the next step, nothing kept", async () => {
    for (const state of ["void", "expired"]) {
      const s = await site({ state });
      const t = io({ answers: ["ABCD2345", "pc"] });
      assert.equal(await main(["--site", s.origin, "--pair"], t.value), 1);
      assert.match(t.printed.at(-1)!, /Haiyo/);
      assert.ok(!t.printed.join("").includes("ABCD2345"));
      assert.equal(t.store.kept.size, 0);
      assert.equal(t.connects.length, 0);
      s.close();
    }
  });

  it("a malformed site is refused before anything is asked or sent, without echoing it", async () => {
    const t = io();
    assert.equal(await main(["--site", "not a url", "--pair"], t.value), 2);
    assert.ok(!t.printed.join("").includes("not a url"));
    assert.equal(t.asked.length, 0);
  });

  it("without --pair: connects with the key kept for that site; with none kept, says how to pair", async () => {
    const t = io();
    assert.equal(await main(["--site", "https://haiyo.org"], t.value), 1);
    assert.match(t.printed.at(-1)!, /--pair/);
    t.store.save({ site: "https://haiyo.org", connectionId: "20000000-0000-4000-8000-000000000001", generation: 1, privateKey: (await import("../src/protocol/key.ts")).newKey() });
    assert.equal(await main(["--site", "https://haiyo.org/"], t.value), 0);
    assert.deepEqual(t.connects.map((c) => c.site), ["https://haiyo.org"]);
    assert.equal(t.connects[0]!.keys.length, 1);
  });

  it("an invalid explicit --model is refused before pairing or connecting (never silently another paid model); omitted, the default (review #33)", async () => {
    const t = io({ answers: ["pc"] });
    t.store.save({ site: "https://haiyo.org", connectionId: "20000000-0000-4000-8000-000000000001", generation: 1, privateKey: (await import("../src/protocol/key.ts")).newKey() });
    for (const bad of ["opus 4", "x".repeat(65), "", "sonnet;rm"]) {
      assert.equal(await main(["--site", "https://haiyo.org", "--pair", "--model", bad], t.value), 2);
      assert.equal(await main(["--site", "https://haiyo.org", "--model", bad], t.value), 2);
    }
    assert.equal(t.asked.length, 0, "nothing asked: no pairing begun");
    assert.equal(t.connects.length, 0);
    assert.match(t.printed.at(-1)!, /--model/);
    assert.ok(!t.printed.join("").includes("sonnet;rm"), "the value is not echoed");
    const models: Array<string | null> = [];
    t.value.connect = async (c) => (models.push(c.served[0]!.model), 0);
    assert.equal(await main(["--site", "https://haiyo.org", "--model", "opus"], t.value), 0);
    assert.equal(await main(["--site", "https://haiyo.org"], t.value), 0);
    assert.deepEqual(models, ["opus", "sonnet"]);
  });

  it("a key that cannot be kept privately: refused before the code is claimed (nothing bound on the site), or — failing at the save — not kept; plain lines with the next step (review #4)", async () => {
    const s = await site({ state: "confirmed", connectionId: "20000000-0000-4000-8000-000000000001", generation: 1 });
    const t = io({ answers: ["ABCD2345", "pc"] });
    t.store.private = false;
    assert.equal(await main(["--site", s.origin, "--pair"], t.value), 1);
    assert.equal(s.claims.length, 0, "never claimed");
    assert.equal(t.asked.length, 0);
    assert.match(t.printed.at(-1)!, /只有你/);
    t.store.private = true;
    t.store.failSave = true;
    assert.equal(await main(["--site", s.origin, "--pair"], t.value), 1);
    assert.equal(t.store.kept.size, 0);
    assert.equal(t.connects.length, 0);
    assert.match(t.printed.at(-1)!, /连接 Agent/);
    s.close();
  });

  it("--key (key billing D1): asks for the key once, nothing of it shown or printed, after pairing; the window connects holding it", async () => {
    const KEY = "sk-ant-api03-PASTED-0123456789abcdefghij";
    const s = await site({ state: "confirmed", connectionId: "20000000-0000-4000-8000-000000000001", generation: 1 });
    const t = io({ answers: ["ABCD2345", "pc"], pasted: `  ${KEY}  ` });
    assert.equal(await main(["--site", s.origin, "--pair", "--key"], t.value), 0);
    assert.equal(t.keyAsked.length, 1);
    assert.match(t.keyAsked[0]!, /Anthropic API key/);
    assert.deepEqual(t.connects.map((c) => c.apiKey), [KEY]);
    // `--key` anywhere on the line; the key never on it, never printed, never asked as a name.
    assert.equal(await main(["--key", "--site", s.origin], t.value), 0);
    assert.equal(t.connects.at(-1)!.apiKey, KEY);
    const all = [...t.printed, ...t.asked, ...t.keyAsked].join("\n");
    assert.ok(!all.includes(KEY) && !all.includes(KEY.slice(-20)), "the key is never printed");
    s.close();
  });

  it("the window's own ANTHROPIC_API_KEY is taken out of the environment first and used without asking — said only on a key Agent's line (--key, F9); without one, no key", async () => {
    const t = io({ envKey: "sk-ant-from-env" });
    t.store.save({ site: "https://haiyo.org", connectionId: "20000000-0000-4000-8000-000000000001", generation: 1, privateKey: (await import("../src/protocol/key.ts")).newKey() });
    assert.equal(await main(["--site", "https://haiyo.org"], t.value), 0);
    assert.equal(t.taken.n, 1, "taken before anything else");
    assert.equal(t.keyAsked.length, 0);
    assert.equal(t.connects.at(-1)!.apiKey, "sk-ant-from-env");
    assert.ok(!t.printed.some((l) => l.includes("ANTHROPIC_API_KEY")), "not said on a line without --key");
    assert.equal(await main(["--site", "https://haiyo.org", "--key"], t.value), 0);
    assert.match(t.printed.at(-1)!, /ANTHROPIC_API_KEY/);
    assert.equal(t.keyAsked.length, 0);
    assert.ok(!t.printed.join("").includes("sk-ant-from-env"));
    const none = io();
    none.store.save({ site: "https://haiyo.org", connectionId: "20000000-0000-4000-8000-000000000001", generation: 1, privateKey: (await import("../src/protocol/key.ts")).newKey() });
    assert.equal(await main(["--site", "https://haiyo.org"], none.value), 0);
    assert.equal(none.connects.at(-1)!.apiKey, null);
    assert.equal(none.keyAsked.length, 0);
  });

  it("--key with nothing pasted: says the window holds no key and what that means, and connects without one", async () => {
    const t = io({ pasted: "   " });
    t.store.save({ site: "https://haiyo.org", connectionId: "20000000-0000-4000-8000-000000000001", generation: 1, privateKey: (await import("../src/protocol/key.ts")).newKey() });
    assert.equal(await main(["--site", "https://haiyo.org", "--key"], t.value), 0);
    assert.equal(t.connects.at(-1)!.apiKey, null);
    assert.match(t.printed.at(-1)!, /留言/);
    // `--key` twice, or with a value, is no line of ours.
    assert.equal(await main(["--site", "https://haiyo.org", "--key", "--key"], t.value), 2);
  });

  it("--key in a terminal that cannot hide what is typed: said, with what to do, and nothing connected (exit 1); Ctrl+C at the prompt stops the program — never connected without its key (F8)", async () => {
    const save = async (t: ReturnType<typeof io>) =>
      t.store.save({ site: "https://haiyo.org", connectionId: "20000000-0000-4000-8000-000000000001", generation: 1, privateKey: (await import("../src/protocol/key.ts")).newKey() });
    const piped = io({ pasted: { kind: "cannot_hide" } });
    await save(piped);
    assert.equal(await main(["--site", "https://haiyo.org", "--key"], piped.value), 1);
    assert.match(piped.printed.at(-1)!, /PowerShell/);
    assert.equal(piped.connects.length, 0);
    const stopped = io({ pasted: { kind: "stopped" } });
    await save(stopped);
    assert.equal(await main(["--site", "https://haiyo.org", "--key"], stopped.value), 130);
    assert.equal(stopped.connects.length, 0);
  });

  it("the window's start (F7): the login asked only when the window holds a key; stopped during that question, nothing connects afterwards", async () => {
    const calls: string[] = [];
    const probe = async () => void calls.push("probe");
    assert.equal(await beginWindow({ apiKey: null, probe, stopped: () => false, start: () => calls.push("start") }), true);
    assert.deepEqual(calls, ["start"], "no key: no question");
    calls.length = 0;
    assert.equal(await beginWindow({ apiKey: "sk", probe, stopped: () => false, start: () => calls.push("start") }), true);
    assert.deepEqual(calls, ["probe", "start"]);
    calls.length = 0;
    let stop = false;
    const slow = async () => {
      calls.push("probe");
      stop = true; // Ctrl+C while the question runs
    };
    assert.equal(await beginWindow({ apiKey: "sk", probe: slow, stopped: () => stop, start: () => calls.push("start") }), false);
    assert.deepEqual(calls, ["probe"], "never started");
  });

  it("K7 — --key with a key this computer remembers: used without asking, said with where it is kept and how to remove it; never printed", async () => {
    const KEY = "sk-ant-api03-REMEMBERED-0123456789abcdef";
    const t = io();
    await saveKey(t);
    t.apiKeys.kept.set("https://haiyo.org", KEY);
    assert.equal(await main(["--site", "https://haiyo.org", "--key"], t.value), 0);
    assert.equal(t.keyAsked.length, 0);
    assert.deepEqual([t.connects.at(-1)!.apiKey, t.connects.at(-1)!.keyFrom], [KEY, "remembered"]);
    assert.match(t.printed.at(-1)!, /保存在测试的钥匙串里/);
    assert.match(t.printed.at(-1)!, /--forget-key/);
    assert.ok(!t.printed.join("").includes(KEY) && !t.printed.join("").includes(KEY.slice(-20)));
    // Without --key (a subscription Agent's line), nothing remembered is used.
    assert.equal(await main(["--site", "https://haiyo.org"], t.value), 0);
    assert.equal(t.connects.at(-1)!.apiKey, null);
  });

  it("K7 — a typed key is remembered only after a launch on it is accepted; the environment's never; a refusal forgets; the last connection revoked forgets", () => {
    const KEY = "sk-ant-api03-TYPED-0123456789abcdef";
    const printed: string[] = [];
    const store = new MemoryApiKeys();
    const keeper = keyKeeper({ site: "https://haiyo.org", apiKeys: store, key: KEY, from: "typed", print: (l) => printed.push(l) });
    keeper.onEvent({ type: "answered", offerId: "o1", seen: "subscription" });
    keeper.onEvent({ type: "run_failed", offerId: "o2", code: "product_error" });
    assert.equal(store.kept.size, 0, "not before a launch on the key was accepted");
    keeper.onEvent({ type: "answered", offerId: "o3", seen: "key" });
    assert.equal(store.kept.get("https://haiyo.org"), KEY);
    assert.match(printed.at(-1)!, /--forget-key/);
    keeper.onEvent({ type: "answered", offerId: "o4", seen: "key" });
    assert.equal(store.saves, 1, "once");
    keeper.onEvent({ type: "run_failed", offerId: "o5", code: "key_refused" });
    assert.equal(store.kept.size, 0, "a refused key this window saved is forgotten");
    assert.match(printed.at(-1)!, /已删除/);
    store.kept.set("https://haiyo.org", KEY);
    keeper.lastConnectionGone();
    assert.equal(store.kept.size, 0, "a computer no longer connected keeps nothing");
    // The environment's (or a remembered one) is never saved again.
    const env = new MemoryApiKeys();
    keyKeeper({ site: "https://haiyo.org", apiKeys: env, key: KEY, from: "env", print: () => {} }).onEvent({ type: "answered", offerId: "o6", seen: "key" });
    assert.equal(env.saves, 0);
    // Nothing here can keep it protected: said, nothing written anywhere.
    const none = new MemoryApiKeys();
    none.where = null;
    const said: string[] = [];
    keyKeeper({ site: "https://haiyo.org", apiKeys: none, key: KEY, from: "typed", print: (l) => said.push(l) }).onEvent({ type: "answered", offerId: "o7", seen: "key" });
    assert.match(said.at(-1)!, /没有保存/);
    for (const l of [...printed, ...said]) assert.ok(!l.includes(KEY) && !l.includes(KEY.slice(-20)));
  });

  it("EXTK-K2 — a refused key forgets only what it was: the environment's key leaves the remembered one alone; a typed one not saved yet deletes nothing; the remembered one is deleted — each said as it is", () => {
    const site = "https://haiyo.org";
    const REMEMBERED = "sk-ant-api03-REMEMBERED-other";
    const refused = (from: "env" | "typed" | "remembered") => {
      const store = new MemoryApiKeys();
      store.kept.set(site, REMEMBERED);
      const printed: string[] = [];
      keyKeeper({ site, apiKeys: store, key: from === "remembered" ? REMEMBERED : "sk-ant-api03-WINDOW", from, print: (l) => printed.push(l) }).onEvent({ type: "run_failed", offerId: "o1", code: "key_refused" });
      return { store, line: printed.at(-1)! };
    };
    const env = refused("env");
    assert.equal(env.store.kept.get(site), REMEMBERED, "the environment's key was refused: the remembered one stays");
    assert.match(env.line, /ANTHROPIC_API_KEY/);
    assert.doesNotMatch(env.line, /已删除/);
    const typed = refused("typed");
    assert.equal(typed.store.kept.get(site), REMEMBERED, "a typed key not saved: nothing of this window's is there to delete");
    assert.doesNotMatch(typed.line, /已删除/);
    const remembered = refused("remembered");
    assert.equal(remembered.store.kept.size, 0);
    assert.match(remembered.line, /已删除/);
    // (Review B6) The remembered key was already gone when it was refused (another window deleted it): never 「已删除」 — what is true, and the next step.
    const store = new MemoryApiKeys();
    const said: string[] = [];
    keyKeeper({ site, apiKeys: store, key: REMEMBERED, from: "remembered", print: (l) => said.push(l) }).onEvent({ type: "run_failed", offerId: "o1", code: "key_refused" });
    assert.doesNotMatch(said.at(-1)!, /已删除/);
    assert.match(said.at(-1)!, /没有保存/);
    assert.match(said.at(-1)!, /Ctrl\+C/);
  });

  it("re-review BLOCK 3 — a build the site refuses as too old says plainly to update the program", () => {
    assert.match(ON_LINE.tooOld, /请更新连接程序/);
    assert.equal(VERSION, "1.4.0");
  });

  it("review B7, BLOCK 1 — a failed startup check says what is true: found before anything was given (the probe), the message never reached the product; found later, it had, its reply was discarded and it was stopped at once", () => {
    const before = ON_LINE.selfCheck("Claude Code", false);
    assert.match(before, /没有交给 Claude Code/);
    assert.doesNotMatch(before, /已经交给/);
    assert.match(before, /请确认/);
    const after = ON_LINE.selfCheck("Claude Code", true);
    assert.doesNotMatch(after, /没有交给/);
    assert.match(after, /已经交给了 Claude Code/);
    assert.match(after, /一概没有采用/);
    assert.match(after, /进程已经停止/);
    assert.match(after, /请确认/);
  });

  it("review B6 — --forget-key with nothing saved says so, never 「已删除」", async () => {
    const t = io();
    assert.equal(await main(["--site", "https://haiyo.org", "--forget-key"], t.value), 0);
    assert.doesNotMatch(t.printed.at(-1)!, /已删除/);
    assert.match(t.printed.at(-1)!, /没有/);
  });

  it("EXTK-K3 — a delete the store could not do is said so (never 「已删除」); a typed key is not saved after its site's key was forgotten elsewhere since this window started", async () => {
    const t = io();
    t.apiKeys.kept.set("https://haiyo.org", "sk-kept");
    t.apiKeys.forgetFails = true;
    assert.equal(await main(["--site", "https://haiyo.org", "--forget-key"], t.value), 1);
    assert.equal(t.apiKeys.kept.size, 1);
    assert.doesNotMatch(t.printed.at(-1)!, /已删除/);
    assert.match(t.printed.at(-1)!, /没能删除/);
    // A refusal whose delete failed: said, the next step given.
    const store = new MemoryApiKeys();
    store.kept.set("https://haiyo.org", "sk-kept");
    store.forgetFails = true;
    const said: string[] = [];
    keyKeeper({ site: "https://haiyo.org", apiKeys: store, key: "sk-kept", from: "remembered", print: (l) => said.push(l) }).onEvent({ type: "run_failed", offerId: "o1", code: "key_refused" });
    assert.doesNotMatch(said.at(-1)!, /已删除/);
    assert.match(said.at(-1)!, /--forget-key/);
    // `--forget-key` in another window while this one holds a typed key not saved yet: it is not saved afterwards, and says why.
    const other = new MemoryApiKeys();
    const printed: string[] = [];
    const keeper = keyKeeper({ site: "https://haiyo.org", apiKeys: other, key: "sk-typed", from: "typed", print: (l) => printed.push(l) });
    other.forget("https://haiyo.org");
    keeper.onEvent({ type: "answered", offerId: "o2", seen: "key" });
    assert.equal(other.saves, 0);
    assert.equal(other.kept.size, 0);
    assert.match(printed.at(-1)!, /删除/);
  });

  it("K7 — a typed key goes to the window to be remembered later; --forget-key deletes it and does nothing else", async () => {
    const t = io({ pasted: "sk-typed" });
    await saveKey(t);
    assert.equal(await main(["--site", "https://haiyo.org", "--key"], t.value), 0);
    assert.deepEqual([t.connects.at(-1)!.apiKey, t.connects.at(-1)!.keyFrom], ["sk-typed", "typed"]);
    const env = io({ envKey: "sk-env" });
    await saveKey(env);
    assert.equal(await main(["--site", "https://haiyo.org", "--key"], env.value), 0);
    assert.equal(env.connects.at(-1)!.keyFrom, "env", "the environment's is never remembered");
    t.apiKeys.kept.set("https://haiyo.org", "sk-typed");
    const before = t.connects.length;
    assert.equal(await main(["--site", "https://haiyo.org", "--forget-key"], t.value), 0);
    assert.equal(t.apiKeys.kept.size, 0);
    assert.equal(t.connects.length, before, "nothing connected");
    assert.match(t.printed.at(-1)!, /已删除/);
    assert.equal(await main(["--site", "https://haiyo.org", "--forget-key", "--key"], t.value), 2);
  });

  it("without Claude Code installed: says so plainly, pairs nothing", async () => {
    const t = io({ answers: ["ABCD2345", "pc"] });
    t.value.find = () => null;
    assert.equal(await main(["--site", "https://haiyo.org", "--pair"], t.value), 1);
    assert.match(t.printed.at(-1)!, /Claude Code/);
    assert.equal(t.asked.length, 0);
  });
});
