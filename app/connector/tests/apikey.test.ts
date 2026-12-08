// THE REMEMBERED API KEY (docs/design/2026-12-08-external-key-billing.md K7): one key per site, only in the system's own protected store —
// the keychain (macOS, Linux) or DPAPI for this account (Windows) — never a plain file; every helper given it on stdin only. Stand-in
// command runners throughout: no real keychain, PowerShell or DPAPI call is made here.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { apiKeyStore, lazyApiKeys, DpapiApiKeys, helperEnv, KeychainApiKeys, NO_API_KEYS, POWERSHELL } from "../src/apikey.ts";
import type { CommandRunner } from "../src/protocol/key.ts";
import { removeDir, tempDir } from "./helpers.ts";

const dirs: string[] = [];
after(() => dirs.forEach(removeDir));
const SITE = "https://haiyo.test";
const KEY = "sk-ant-api03-REMEMBERED-0123456789abcdefghijklmnop";

/** A keychain stand-in (macOS `security -i` / Linux `secret-tool`): every call recorded; the key must never be in an argv. */
function keychain(o: { storeFails?: boolean } = {}) {
  const kept: Record<string, string> = {};
  const calls: Array<{ cmd: string; args: string[]; input?: string }> = [];
  const run: CommandRunner = (cmd, args, input) => {
    calls.push({ cmd, args, ...(input === undefined ? {} : { input }) });
    if (args[0] === "--version") return { ok: true, stdout: "secret-tool 0.21" };
    const account = args.includes("-a") ? args[args.indexOf("-a") + 1]! : args.at(-1)!;
    if (args[0] === "delete-generic-password" || args[0] === "clear") {
      delete kept[account];
      return { ok: true, stdout: "" };
    }
    if (input !== undefined) {
      if (o.storeFails) return { ok: false, stdout: "" };
      const m = /-a (\S+) -w (\S+)/.exec(input);
      if (m) kept[m[1]!] = m[2]!;
      else kept[account] = input.trim();
      return { ok: true, stdout: "" };
    }
    return kept[account] === undefined ? { ok: false, stdout: "" } : { ok: true, stdout: `${kept[account]}\n` };
  };
  return { run, calls, kept };
}

/**
 * Windows' helpers stand-in: whoami and icacls (the blob file made owner-only and read back as a protected SDDL naming this account alone),
 * and PowerShell's DPAPI — "protected" as the reversed input in base64, so a test can see the blob is not the key.
 */
function windows(o: { protectFails?: boolean; unprotectFails?: boolean; aclFails?: boolean } = {}) {
  const calls: Array<{ cmd: string; args: string[]; input?: string }> = [];
  const SID = "S-1-5-21-1-2-3-1001";
  const run: CommandRunner = (cmd, args, input) => {
    calls.push({ cmd, args, ...(input === undefined ? {} : { input }) });
    if (/whoami/i.test(cmd)) return { ok: true, stdout: `"pc\\someone","${SID}"\r\n` };
    if (/icacls/i.test(cmd)) {
      if (o.aclFails) return { ok: false, stdout: "" };
      if (args[1] === "/save") writeFileSync(args[2]!, Buffer.from(`x\r\nD:PAI(A;;FA;;;${SID})\r\n`, "utf16le"));
      return { ok: true, stdout: "" };
    }
    if (cmd === POWERSHELL()) {
      const script = args.at(-1)!;
      if (script.includes("::Protect(")) {
        if (o.protectFails) return { ok: false, stdout: "" };
        return { ok: true, stdout: Buffer.from([...(input ?? "").trim()].reverse().join(""), "utf8").toString("base64") };
      }
      if (o.unprotectFails) return { ok: false, stdout: "" };
      return { ok: true, stdout: [...Buffer.from((input ?? "").trim(), "base64").toString("utf8")].reverse().join("") };
    }
    return { ok: false, stdout: "" };
  };
  return { run, calls };
}
const noKeyIn = (calls: Array<{ args: string[] }>, extra: string[] = []) => {
  for (const c of calls) assert.ok(!c.args.some((a) => a.includes(KEY) || a.includes(KEY.slice(-20))), "never in an argv");
  for (const text of extra) assert.ok(!text.includes(KEY) && !text.includes(KEY.slice(-20)));
};

describe("the keychain (macOS, Linux)", () => {
  it("remembers ONE key per site, the secret on stdin only; another site's is no key; forgotten, nothing", () => {
    for (const platform of ["darwin", "linux"] as const) {
      const k = keychain();
      const store = new KeychainApiKeys(platform, k.run);
      assert.equal(store.load(SITE), null);
      assert.equal(store.save(SITE, KEY), true);
      assert.equal(store.load(SITE), KEY);
      assert.equal(store.load("https://other.test"), null);
      noKeyIn(k.calls);
      assert.ok(k.calls.some((c) => c.input !== undefined), "the secret went on stdin");
      assert.ok(!Object.values(k.kept).some((v) => v.includes(KEY)), "kept encoded, never the key as written");
      store.forget(SITE);
      assert.equal(store.load(SITE), null);
      assert.match(store.where, /钥匙串/);
    }
  });

  it("a secret service that does not store: nothing remembered (said by the window), never a file", () => {
    const store = new KeychainApiKeys("linux", keychain({ storeFails: true }).run);
    assert.equal(store.save(SITE, KEY), false);
    assert.equal(store.load(SITE), null);
  });
});

describe("DPAPI for this account (Windows)", () => {
  it("the blob alone is written — to an owner-only file made private before a byte is in it; the key only on PowerShell's stdin; read back", () => {
    const dir = join(tempDir("hy-apikey-"), "haiyo-connect");
    dirs.push(dir);
    const w = windows();
    const store = new DpapiApiKeys(dir, w.run);
    assert.equal(store.save(SITE, KEY), true);
    const files = readdirSync(dir);
    assert.equal(files.length, 1, "the blob's file alone");
    const blob = readFileSync(join(dir, files[0]!), "utf8");
    noKeyIn(w.calls, [blob, files[0]!]);
    assert.ok(w.calls.some((c) => /icacls/i.test(c.cmd) && c.args.includes("/inheritance:r")), "made owner-only");
    assert.ok(w.calls.filter((c) => c.cmd === POWERSHELL()).every((c) => c.args.slice(0, 3).join(" ") === "-NoProfile -NonInteractive -Command"));
    assert.equal(store.load(SITE), KEY);
    assert.equal(store.load("https://other.test"), null);
    store.forget(SITE);
    assert.deepEqual(readdirSync(dir), []);
    assert.match(store.where, /Windows 的账户加密/);
  });

  it("a blob that cannot be read back — corrupt, unprotect refused — is no key (the window asks again)", () => {
    const dir = join(tempDir("hy-apikey-"), "haiyo-connect");
    dirs.push(dir);
    const store = new DpapiApiKeys(dir, windows().run);
    assert.equal(store.save(SITE, KEY), true);
    const file = join(dir, readdirSync(dir)[0]!);
    writeFileSync(file, "not base64 !!!");
    assert.equal(store.load(SITE), null);
    assert.equal(new DpapiApiKeys(dir, windows({ unprotectFails: true }).run).load(SITE), null);
  });

  it("DPAPI refused, or the file not made owner-only: nothing written, nothing remembered — never a plain file", () => {
    for (const o of [{ protectFails: true }, { aclFails: true }]) {
      const dir = join(tempDir("hy-apikey-"), "haiyo-connect");
      dirs.push(dir);
      const store = new DpapiApiKeys(dir, windows(o).run);
      assert.equal(store.save(SITE, KEY), false);
      assert.deepEqual(existsSync(dir) ? readdirSync(dir) : [], []);
    }
  });
});

describe("forgetting, said as it went (EXTK-K3)", () => {
  it("the keychain: deleted when the helper says so; macOS's 'not found' (44) is nothing there (review B6: never said deleted); a locked keychain's refusal is not done", () => {
    const marks = tempDir("hy-marks-");
    dirs.push(marks);
    const answer = (status: number): CommandRunner => () => ({ ok: status === 0, stdout: "", status });
    assert.equal(new KeychainApiKeys("darwin", answer(0), marks).forget(SITE), "deleted");
    assert.equal(new KeychainApiKeys("darwin", answer(44), marks).forget(SITE), "absent");
    assert.equal(new KeychainApiKeys("darwin", answer(36), marks).forget(SITE), "failed");
    // secret-tool's `clear` says 0 whether or not there was an entry: whether there was one is asked first (`lookup`).
    const linux = (found: boolean, clears: boolean): CommandRunner => (_cmd, args) =>
      args[0] === "lookup" ? { ok: found, stdout: found ? "x" : "", status: found ? 0 : 1 } : { ok: clears, stdout: "", status: clears ? 0 : 1 };
    assert.equal(new KeychainApiKeys("linux", linux(true, true), marks).forget(SITE), "deleted");
    assert.equal(new KeychainApiKeys("linux", linux(false, true), marks).forget(SITE), "absent");
    assert.equal(new KeychainApiKeys("linux", linux(true, false), marks).forget(SITE), "failed");
    assert.equal(NO_API_KEYS.forget(SITE), "absent");
  });

  it("DPAPI: a blob removed is deleted; none there is nothing there (review B6)", () => {
    const dir = join(tempDir("hy-apikey-"), "haiyo-connect");
    const marks = tempDir("hy-marks-");
    dirs.push(dir, marks);
    const store = new DpapiApiKeys(dir, windows().run, marks);
    assert.equal(store.forget(SITE), "absent");
    assert.equal(store.save(SITE, KEY), true);
    assert.equal(store.forget(SITE), "deleted");
    assert.equal(store.forget(SITE), "absent");
  });

  it("every forget is noted for the other windows of this computer: a window started before it reads it, one started after does not; another site's is not this one's", () => {
    const marks = tempDir("hy-marks-");
    const dir = join(tempDir("hy-apikey-"), "haiyo-connect");
    dirs.push(marks, dir);
    const before = Date.now();
    const store = new DpapiApiKeys(dir, windows().run, marks);
    assert.equal(store.forgotSince(SITE, before), false);
    assert.equal(store.forget(SITE), "absent");
    assert.equal(store.forgotSince(SITE, before), true);
    assert.equal(store.forgotSince(SITE, Date.now() + 1_000), false);
    assert.equal(store.forgotSince("https://other.test", before), false);
    // The note holds a time and nothing else: no key, no site.
    for (const f of readdirSync(marks)) assert.match(readFileSync(join(marks, f), "utf8"), /^\d+$/);
    assert.ok(!existsSync(dir) || readdirSync(dir).length === 0, "nothing of it in the data folder");
  });
});

describe("which store this system has", () => {
  it("Windows: DPAPI when PowerShell protects; refused, none. Linux: the secret service when secret-tool answers; else none — never a file", () => {
    assert.ok(apiKeyStore("win32", windows().run, tempDir("hy-apikey-")) instanceof DpapiApiKeys);
    assert.equal(apiKeyStore("win32", windows({ protectFails: true }).run), NO_API_KEYS);
    assert.ok(apiKeyStore("linux", keychain().run) instanceof KeychainApiKeys);
    assert.equal(apiKeyStore("linux", () => ({ ok: false, stdout: "" })), NO_API_KEYS);
    assert.equal(apiKeyStore("freebsd", keychain().run), NO_API_KEYS);
    assert.equal(NO_API_KEYS.save(SITE, KEY), false);
    assert.equal(NO_API_KEYS.load(SITE), null);
    assert.equal(NO_API_KEYS.where, null);
  });

  it("a helper's environment is scrubbed to what finds the account's store: no key, no token, nothing of the parent's", () => {
    const env = helperEnv({ PATH: "p", SystemRoot: "C:\\Windows", ANTHROPIC_API_KEY: KEY, CLAUDE_CODE_OAUTH_TOKEN: "t", NODE_OPTIONS: "--x", DBUS_SESSION_BUS_ADDRESS: "unix:x" });
    assert.deepEqual(env, { PATH: "p", SystemRoot: "C:\\Windows", DBUS_SESSION_BUS_ADDRESS: "unix:x" });
  });
});

describe("the store is built at its first use (review K-5)", () => {
  it("a window that never touches an API key runs no helper; the first use builds it once", () => {
    let built = 0;
    const kept = new Map<string, string>();
    const lazy = lazyApiKeys(() => {
      built += 1;
      return { where: "somewhere", load: (s) => kept.get(s) ?? null, save: (s, k) => (kept.set(s, k), true), forget: (s) => (kept.delete(s) ? "deleted" : "absent"), forgotSince: () => false };
    });
    assert.equal(built, 0);
    assert.equal(lazy.load("https://haiyo.org"), null);
    assert.equal(lazy.save("https://haiyo.org", "k"), true);
    assert.equal(lazy.where, "somewhere");
    lazy.forget("https://haiyo.org");
    assert.equal(lazy.load("https://haiyo.org"), null);
    assert.equal(built, 1);
  });
});
