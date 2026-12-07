// THE PROGRAM (`bin/haiyo-connect.mjs --site <origin> --code <code>`): pair, name the machine (asked once), then stay connected — in plain
// Chinese sentences that never carry a token or the code.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { beginWindow, main, type MainIo } from "../src/main.ts";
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

async function site(state: Record<string, unknown>) {
  const claims: Array<Record<string, string>> = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/connector/pair") {
        const b = JSON.parse(body) as Record<string, string>;
        claims.push(b);
        return void res.end(JSON.stringify({ check: pairingCheck(b.code!, b.publicKey!) }));
      }
      res.end(JSON.stringify(state));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, claims, close: () => server.close() };
}

function io(o: { answers?: string[]; connect?: MainIo["connect"]; envKey?: string | null; pasted?: string | Hidden } = {}) {
  const printed: string[] = [];
  const asked: string[] = [];
  const keyAsked: string[] = [];
  const store = new MemoryStore();
  const answers = [...(o.answers ?? [])];
  const connects: Array<{ site: string; keys: StoredKey[]; apiKey: string | null }> = [];
  const taken = { n: 0 };
  const value: MainIo = {
    print: (l) => printed.push(l),
    ask: async (q) => {
      asked.push(q);
      return answers.shift() ?? "";
    },
    takeKey: () => {
      taken.n += 1;
      return o.envKey ?? null;
    },
    askKey: async (q) => {
      keyAsked.push(q);
      const p = o.pasted ?? "";
      return typeof p === "string" ? { kind: "typed", value: p } : p;
    },
    store,
    platform: "win32",
    findClaude: () => ({ command: "C:\\fake\\claude.exe", args: [] }),
    connect:
      o.connect ??
      (async (c) => {
        connects.push({ site: c.site, keys: c.keys, apiKey: c.apiKey });
        return 0;
      }),
    pollEveryMs: 1,
  };
  return { value, printed, asked, keyAsked, store, connects, taken };
}

describe("haiyo-connect", () => {
  it("pairs: asks the machine's name once, shows the six digits, waits for 确认, keeps the key, connects — never printing the code", async () => {
    const s = await site({ state: "confirmed", connectionId: "20000000-0000-4000-8000-000000000001", generation: 1 });
    const t = io({ answers: ["  书房电脑  "] });
    const code = await main(["--site", s.origin, "--code", "ABCD2345"], t.value);
    assert.equal(code, 0);
    assert.equal(t.asked.length, 1);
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

  it("pairing a second Agent on this computer keeps the first: the new window connects only the new key; a code-free start connects both (review #5)", async () => {
    const state = { state: "confirmed", connectionId: "20000000-0000-4000-8000-000000000001", generation: 1 };
    const s = await site(state);
    const t = io({ answers: ["pc", "pc"] });
    assert.equal(await main(["--site", s.origin, "--code", "ABCD2345"], t.value), 0);
    // The second Agent: another code, another connection, a new key — the same site.
    state.connectionId = "20000000-0000-4000-8000-000000000002";
    assert.equal(await main(["--site", s.origin, "--code", "WXYZ6789"], t.value), 0);
    s.close();
    assert.deepEqual(t.connects.at(-1)!.keys.map((k) => k.connectionId), ["20000000-0000-4000-8000-000000000002"], "only the new key in the pairing window");
    assert.equal(await main(["--site", s.origin], t.value), 0);
    assert.deepEqual(t.connects.at(-1)!.keys.map((k) => k.connectionId), ["20000000-0000-4000-8000-000000000001", "20000000-0000-4000-8000-000000000002"]);
  });

  it("asks again for an empty or over-long name (60 characters, the site's own limit)", async () => {
    const s = await site({ state: "confirmed", connectionId: "20000000-0000-4000-8000-000000000001", generation: 1 });
    const t = io({ answers: ["   ", "x".repeat(61), "ok"] });
    assert.equal(await main(["--site", s.origin, "--code", "ABCD2345"], t.value), 0);
    assert.equal(t.asked.length, 3);
    assert.equal(s.claims[0]!.machine, "ok");
    s.close();
  });

  it("a code the owner cancelled or that expired: a plain sentence with the next step, nothing kept", async () => {
    for (const state of ["void", "expired"]) {
      const s = await site({ state });
      const t = io({ answers: ["pc"] });
      assert.equal(await main(["--site", s.origin, "--code", "ABCD2345"], t.value), 1);
      assert.match(t.printed.at(-1)!, /Haiyo/);
      assert.ok(!t.printed.join("").includes("ABCD2345"));
      assert.equal(t.store.kept.size, 0);
      assert.equal(t.connects.length, 0);
      s.close();
    }
  });

  it("a malformed code or site is refused before anything is sent, without echoing it", async () => {
    const t = io();
    assert.equal(await main(["--site", "https://haiyo.org", "--code", "abc"], t.value), 2);
    assert.equal(await main(["--site", "not a url", "--code", "ABCD2345"], t.value), 2);
    assert.ok(!t.printed.join("").includes("ABCD2345") && !t.printed.join("").includes("abc"));
    assert.equal(t.asked.length, 0);
  });

  it("without a code: connects with the key kept for that site; with none kept, says how to pair", async () => {
    const t = io();
    assert.equal(await main(["--site", "https://haiyo.org"], t.value), 1);
    assert.match(t.printed.at(-1)!, /--code/);
    t.store.save({ site: "https://haiyo.org", connectionId: "20000000-0000-4000-8000-000000000001", generation: 1, privateKey: (await import("../src/protocol/key.ts")).newKey() });
    assert.equal(await main(["--site", "https://haiyo.org/"], t.value), 0);
    assert.deepEqual(t.connects.map((c) => c.site), ["https://haiyo.org"]);
    assert.equal(t.connects[0]!.keys.length, 1);
  });

  it("an invalid explicit --model is refused before pairing or connecting (never silently another paid model); omitted, the default (review #33)", async () => {
    const t = io({ answers: ["pc"] });
    t.store.save({ site: "https://haiyo.org", connectionId: "20000000-0000-4000-8000-000000000001", generation: 1, privateKey: (await import("../src/protocol/key.ts")).newKey() });
    for (const bad of ["opus 4", "x".repeat(65), "", "sonnet;rm"]) {
      assert.equal(await main(["--site", "https://haiyo.org", "--code", "ABCD2345", "--model", bad], t.value), 2);
      assert.equal(await main(["--site", "https://haiyo.org", "--model", bad], t.value), 2);
    }
    assert.equal(t.asked.length, 0, "nothing asked: no pairing begun");
    assert.equal(t.connects.length, 0);
    assert.match(t.printed.at(-1)!, /--model/);
    assert.ok(!t.printed.join("").includes("sonnet;rm"), "the value is not echoed");
    const models: string[] = [];
    t.value.connect = async (c) => (models.push(c.model), 0);
    assert.equal(await main(["--site", "https://haiyo.org", "--model", "opus"], t.value), 0);
    assert.equal(await main(["--site", "https://haiyo.org"], t.value), 0);
    assert.deepEqual(models, ["opus", "sonnet"]);
  });

  it("a key that cannot be kept privately: refused before the code is claimed (nothing bound on the site), or — failing at the save — not kept; plain lines with the next step (review #4)", async () => {
    const s = await site({ state: "confirmed", connectionId: "20000000-0000-4000-8000-000000000001", generation: 1 });
    const t = io({ answers: ["pc"] });
    t.store.private = false;
    assert.equal(await main(["--site", s.origin, "--code", "ABCD2345"], t.value), 1);
    assert.equal(s.claims.length, 0, "never claimed");
    assert.equal(t.asked.length, 0);
    assert.match(t.printed.at(-1)!, /只有你/);
    t.store.private = true;
    t.store.failSave = true;
    assert.equal(await main(["--site", s.origin, "--code", "ABCD2345"], t.value), 1);
    assert.equal(t.store.kept.size, 0);
    assert.equal(t.connects.length, 0);
    assert.match(t.printed.at(-1)!, /连接 Agent/);
    s.close();
  });

  it("--key (key billing D1): asks for the key once, nothing of it shown or printed, after pairing; the window connects holding it", async () => {
    const KEY = "sk-ant-api03-PASTED-0123456789abcdefghij";
    const s = await site({ state: "confirmed", connectionId: "20000000-0000-4000-8000-000000000001", generation: 1 });
    const t = io({ answers: ["pc"], pasted: `  ${KEY}  ` });
    assert.equal(await main(["--site", s.origin, "--code", "ABCD2345", "--key"], t.value), 0);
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

  it("without Claude Code installed: says so plainly, pairs nothing", async () => {
    const t = io({ answers: ["pc"] });
    t.value.findClaude = () => null;
    assert.equal(await main(["--site", "https://haiyo.org", "--code", "ABCD2345"], t.value), 1);
    assert.match(t.printed.at(-1)!, /Claude Code/);
    assert.equal(t.asked.length, 0);
  });
});
