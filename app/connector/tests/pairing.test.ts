// PAIRING (wiring 2026-12-08 §2 "Pairing", contracts.ts) and THE KEY (§3: the OS keychain when there is one without a native module,
// else a 0600 file; nothing else under the owner's home).
import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { systemTool } from "../src/proc.ts";
import { FileKeyStore, KeychainStore, KeyNotPrivate, newKey, publicKeyOf, type CommandRunner, type StoredKey } from "../src/protocol/key.ts";
import { claimPairing, pairingCheck, pairingStatusMessage, waitForConfirmation } from "../src/protocol/pairing.ts";
import { removeDir, tempDir } from "./helpers.ts";

const dirs: string[] = [];
after(() => dirs.forEach(removeDir));
const raw = (byte: number): string => Buffer.alloc(32, byte).toString("base64");
/** A file's DACL as SDDL, read by the test itself (`icacls /save`, never the code under test). */
function daclOf(file: string): string {
  const out = join(tempDir("hy-acl-"), "acl");
  dirs.push(dirname(out));
  execFileSync(systemTool("icacls.exe"), [file, "/save", out], { stdio: "ignore", windowsHide: true });
  const text = readFileSync(out, "utf16le");
  rmSync(out);
  return /D:[^\r\n]*/.exec(text)![0];
}

describe("the pairing check", () => {
  it("is contracts.ts's arithmetic: its fixed vectors", () => {
    assert.equal(pairingCheck("ABCD2345", raw(0)), "458640");
    assert.equal(pairingCheck("ABCD2345", raw(1)), "742087");
    assert.equal(pairingCheck("ZZZZ9999", raw(0)), "920133");
    assert.equal(pairingCheck("ABCD2345", raw(255)), "240524");
  });
});

/**
 * A site's two connector routes, as contracts.ts defines them (a check the site computed; `status` answered only to the claimed key) —
 * both at a CONSTANT path, the code in the body (EXT-3: never in a URL a proxy logs). Every path asked is kept.
 */
function fakeSite(o: { states: Array<Record<string, unknown>>; check?: (code: string, key: string) => string }) {
  const claims: Array<Record<string, unknown>> = [];
  const paths: string[] = [];
  let polls = 0;
  let claimedKey: string | null = null;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const b = JSON.parse(body) as Record<string, string>;
      paths.push(req.url ?? "");
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/connector/pair") {
        claims.push(b);
        claimedKey = b.publicKey!;
        return void res.end(JSON.stringify({ check: (o.check ?? pairingCheck)(b.code!, b.publicKey!) }));
      }
      const key = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(claimedKey ?? "", "base64")]), format: "der", type: "spki" });
      if (req.url !== "/api/connector/pair/status" || typeof b.code !== "string" || !verify(null, pairingStatusMessage(b.code, b.nonce!), key, Buffer.from(b.sig!, "base64"))) {
        return void res.writeHead(404).end(JSON.stringify({ error: "not_found" }));
      }
      const s = o.states[Math.min(polls++, o.states.length - 1)]!;
      res.end(JSON.stringify(s));
    });
  });
  return {
    claims,
    paths,
    polls: () => polls,
    url: async () => {
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    },
    close: () => server.close(),
  };
}

describe("claiming a code, then waiting for the owner's 确认", () => {
  it("claims with the public key, the machine, the OS and the products; the check shown is computed here and agrees; the status is asked with a signature until confirmed", async () => {
    const site = fakeSite({ states: [{ state: "waiting" }, { state: "waiting" }, { state: "confirmed", connectionId: "20000000-0000-4000-8000-000000000001", generation: 3 }] });
    const origin = await site.url();
    const key = newKey();
    const claimed = await claimPairing(origin, { code: "ABCD2345", publicKey: publicKeyOf(key), machine: "书房电脑", os: "windows", products: ["claude_code"] });
    assert.deepEqual(claimed, { ok: true, check: pairingCheck("ABCD2345", publicKeyOf(key)) });
    assert.deepEqual(site.claims[0], { code: "ABCD2345", publicKey: publicKeyOf(key), machine: "书房电脑", os: "windows", products: ["claude_code"] });
    const state = await waitForConfirmation(origin, "ABCD2345", key, { everyMs: 1 });
    assert.deepEqual(state, { state: "confirmed", connectionId: "20000000-0000-4000-8000-000000000001", generation: 3 });
    assert.equal(site.polls(), 3);
    // (EXT-3) The code travels in bodies only: every path asked is a constant one.
    assert.deepEqual([...new Set(site.paths)], ["/api/connector/pair", "/api/connector/pair/status"]);
    site.close();
  });

  it("a check the site computed differently (another key reached it) is refused here: never waited on", async () => {
    const site = fakeSite({ states: [{ state: "confirmed", connectionId: "x", generation: 1 }], check: () => "000000" });
    const origin = await site.url();
    const key = newKey();
    assert.deepEqual(await claimPairing(origin, { code: "ABCD2345", publicKey: publicKeyOf(key), machine: "m", os: "linux", products: [] }), { ok: false, why: "check_mismatch" });
    site.close();
  });

  it("void and expired end the wait", async () => {
    for (const s of [{ state: "void" }, { state: "expired" }]) {
      const site = fakeSite({ states: [s] });
      const origin = await site.url();
      const key = newKey();
      await claimPairing(origin, { code: "ABCD2345", publicKey: publicKeyOf(key), machine: "m", os: "linux", products: [] });
      assert.deepEqual(await waitForConfirmation(origin, "ABCD2345", key, { everyMs: 1 }), s);
      site.close();
    }
  });

  it("a refused claim (any 404) is one answer: not_found", async () => {
    const server = createServer((_req, res) => res.writeHead(404).end("{\"error\":\"not_found\"}"));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    assert.deepEqual(await claimPairing(origin, { code: "ABCD2345", publicKey: publicKeyOf(newKey()), machine: "m", os: "linux", products: [] }), { ok: false, why: "not_found" });
    server.close();
  });
});

const stored = (): StoredKey => ({ site: "https://haiyo.org", connectionId: "20000000-0000-4000-8000-000000000001", generation: 2, privateKey: newKey() });

describe("the key's store", () => {
  it("a file: written 0600 in the connector's own folder, read back the same; the only file there", () => {
    const dir = join(tempDir("hy-data-"), "haiyo-connect");
    dirs.push(dir);
    const store = new FileKeyStore(dir);
    const k = stored();
    store.save(k);
    const [back, ...more] = store.load(k.site);
    assert.equal(more.length, 0);
    assert.equal(back!.connectionId, k.connectionId);
    assert.equal(back!.generation, 2);
    assert.equal(publicKeyOf(back!.privateKey), publicKeyOf(k.privateKey));
    assert.deepEqual(store.load("https://other.example"), []);
    const names = readdirSync(dir);
    assert.equal(names.length, 1);
    if (process.platform !== "win32") assert.equal(statSync(join(dir, names[0]!)).mode & 0o777, 0o600);
    // The file holds the key and its binding, never a token or a code.
    const text = readFileSync(join(dir, names[0]!), "utf8");
    assert.ok(!/ABCD2345|token/i.test(text));
  });

  it("Windows: the key file's access is set to its owner only — no inherited entry, nobody else — and checked BEFORE the key is written (review #4)", { skip: process.platform !== "win32" }, () => {
    const dir = join(tempDir("hy-data-"), "haiyo-connect");
    dirs.push(dir);
    const store = new FileKeyStore(dir);
    assert.equal(store.canKeepPrivately(), true);
    store.save(stored());
    const names = readdirSync(dir);
    assert.equal(names.length, 1, "only the key file is left");
    const dacl = daclOf(join(dir, names[0]!));
    const me = /"(S-1-[0-9-]+)"/.exec(execFileSync(systemTool("whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8" }))![1]!;
    assert.match(dacl, /^D:P/, "protected: nothing inherited from the folder");
    const aces = [...dacl.matchAll(/\(([^)]*)\)/g)].map((m) => m[1]!.split(";"));
    assert.ok(aces.length > 0);
    for (const ace of aces) assert.ok(ace[0] !== "A" || ace[5] === me, `only the owner is allowed (${ace[0]};${ace[5]})`);
  });

  it("Windows: a key that cannot be made private is not kept, and nothing of it was written (review #4)", () => {
    const dir = join(tempDir("hy-data-"), "haiyo-connect");
    dirs.push(dir);
    const seen: string[] = [];
    const run: CommandRunner = (cmd, args) => {
      if (/whoami/i.test(cmd)) return { ok: true, stdout: '"pc\\someone","S-1-5-21-1-2-3-1001"\r\n' };
      // At the moment its access is set, the file holds nothing.
      const target = args[0]!;
      if (existsSync(target)) seen.push(readFileSync(target, "utf8"));
      return { ok: false, stdout: "" };
    };
    const store = new FileKeyStore(dir, { platform: "win32", run });
    assert.equal(store.canKeepPrivately(), false);
    assert.throws(() => store.save(stored()), KeyNotPrivate);
    assert.deepEqual(readdirSync(dir), [], "no file left");
    assert.ok(seen.length > 0 && seen.every((t) => t === ""), "no key bytes on disk before the access was set");
  });

  it("keeps a key per site AND connection: pairing a second Agent on this computer does not orphan the first; a re-pair of one connection replaces only its own (review #5)", () => {
    const dir = join(tempDir("hy-data-"), "haiyo-connect");
    dirs.push(dir);
    const kept: Record<string, string> = {};
    const run: CommandRunner = (_cmd, args, input) => {
      const account = args.includes("-a") ? args[args.indexOf("-a") + 1]! : args.at(-1)!;
      if (args[0] === "delete-generic-password" || args[0] === "clear") {
        delete kept[account];
        return { ok: true, stdout: "" };
      }
      if (input !== undefined) {
        const m = /-a (\S+) -w (\S+)/.exec(input);
        if (m) kept[m[1]!] = m[2]!;
        else kept[account] = input.trim();
        return { ok: true, stdout: "" };
      }
      return kept[account] === undefined ? { ok: false, stdout: "" } : { ok: true, stdout: `${kept[account]}\n` };
    };
    for (const store of [new FileKeyStore(dir), new KeychainStore("darwin", run), new KeychainStore("linux", run)]) {
      const a = stored();
      const b = { ...stored(), connectionId: "20000000-0000-4000-8000-000000000002", generation: 1 };
      store.save(a);
      store.save(b);
      const both = store.load(a.site);
      assert.deepEqual(both.map((k) => k.connectionId), [a.connectionId, b.connectionId]);
      assert.equal(publicKeyOf(both[0]!.privateKey), publicKeyOf(a.privateKey));
      assert.equal(publicKeyOf(both[1]!.privateKey), publicKeyOf(b.privateKey));
      const a2 = { ...a, generation: 3, privateKey: newKey() };
      store.save(a2);
      const after = store.load(a.site);
      assert.deepEqual(after.map((k) => [k.connectionId, k.generation]), [[a.connectionId, 3], [b.connectionId, 1]]);
      assert.equal(publicKeyOf(after[0]!.privateKey), publicKeyOf(a2.privateKey));
      assert.deepEqual(store.load("https://other.example"), []);
      // A revoked connection's key is forgotten alone; with none left nothing of the site is kept.
      store.forget(a.site, a.connectionId);
      assert.deepEqual(store.load(a.site).map((k) => k.connectionId), [b.connectionId]);
      store.forget(a.site, "20000000-0000-4000-8000-00000000ffff");
      assert.equal(store.load(a.site).length, 1);
      store.forget(a.site, b.connectionId);
      assert.deepEqual(store.load(a.site), []);
      if (store instanceof FileKeyStore) assert.equal(existsSync(dir), false, "the emptied data folder is removed");
      for (const k of Object.keys(kept)) delete kept[k];
    }
  });

  it("the keychain: the secret travels on stdin, never in a command's argv", () => {
    const calls: Array<{ cmd: string; args: string[]; input?: string }> = [];
    let kept = "";
    const run: CommandRunner = (cmd, args, input) => {
      calls.push({ cmd, args, ...(input === undefined ? {} : { input }) });
      if (input !== undefined) kept = /-w ([A-Za-z0-9+/=]+)/.exec(input)?.[1] ?? input.trim();
      return { ok: true, stdout: args.includes("-w") || args.includes("lookup") ? `${kept}\n` : "" };
    };
    for (const platform of ["darwin", "linux"] as const) {
      calls.length = 0;
      const store = new KeychainStore(platform, run);
      const k = stored();
      store.save(k);
      const back = store.load(k.site)[0]!;
      assert.equal(publicKeyOf(back.privateKey), publicKeyOf(k.privateKey));
      const secret = calls.find((c) => c.input !== undefined)!.input!;
      for (const c of calls) for (const a of c.args) assert.ok(!secret.includes(a) || a.length < 20, `argv carries no secret (${c.cmd})`);
      assert.ok(calls.every((c) => !c.args.some((a) => a.length > 64)));
    }
  });
});
