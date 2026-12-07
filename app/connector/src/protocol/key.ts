import { spawnSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * THE KEY (design §4.1; wiring §3): the Ed25519 key pair pairing binds, with what it is bound to (the site, the connection, its
 * generation). Kept in the OS keychain where one is reachable without a native module — macOS `security`, Linux `secret-tool` — the
 * secret passed on stdin, never in a command's argv; else (Windows, or no keychain) in ONE 0600 file in the connector's own data folder.
 * Nothing else of the connector is ever written under the owner's home.
 */
export interface StoredKey {
  /** The site's origin (`https://haiyo.org`). */
  site: string;
  connectionId: string;
  generation: number;
  privateKey: KeyObject;
}
/**
 * Keys are kept per site AND connection (review #5): every pairing makes a new key for a new connection, and pairing a second Agent on
 * this computer must not orphan the first. `save` replaces only the key of the same connection; `load` gives every key kept for the
 * site, in the order they were first saved.
 */
export interface KeyStore {
  save(k: StoredKey): void;
  load(site: string): StoredKey[];
}

export const newKey = (): KeyObject => generateKeyPairSync("ed25519").privateKey;
/** The raw 32 bytes of the public key, base64 — as pairing sends it and the site stores it (`external_connections.public_key`). */
export const publicKeyOf = (k: KeyObject): string => createPublicKey(k).export({ format: "der", type: "spki" }).subarray(-32).toString("base64");

type Entry = { connectionId: string; generation: number; key: string };
/** A site's keys as stored: JSON of the site and each connection's binding and PKCS#8 key, base64 (one line: no quoting anywhere). */
function encode(site: string, keys: readonly StoredKey[]): string {
  const entries: Entry[] = keys.map((k) => ({ connectionId: k.connectionId, generation: k.generation, key: k.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64") }));
  return Buffer.from(JSON.stringify({ site, keys: entries }), "utf8").toString("base64");
}
/** The keys kept for `site` (an entry of the earlier one-key shape is read as one key); anything unreadable is no key. */
function decode(text: string, site: string): StoredKey[] {
  try {
    const o = JSON.parse(Buffer.from(text.trim(), "base64").toString("utf8")) as { site: string; keys?: Entry[] } & Partial<Entry>;
    if (o.site !== site) return [];
    const entries: Array<Partial<Entry>> = Array.isArray(o.keys) ? o.keys : [o];
    return entries.flatMap((e) =>
      typeof e.connectionId === "string" && Number.isSafeInteger(e.generation) && typeof e.key === "string"
        ? [{ site, connectionId: e.connectionId, generation: e.generation!, privateKey: createPrivateKey({ key: Buffer.from(e.key, "base64"), format: "der", type: "pkcs8" }) }]
        : [],
    );
  } catch {
    return [];
  }
}
/** `kept` with `k` in it: the same connection's key replaced in its place, a new connection's appended. */
function withKey(kept: readonly StoredKey[], k: StoredKey): StoredKey[] {
  const i = kept.findIndex((x) => x.connectionId === k.connectionId);
  return i < 0 ? [...kept, k] : kept.map((x, j) => (j === i ? k : x));
}
/** A site's entry name: a digest of its origin (no URL characters in a file name or a keychain field). */
const entryOf = (site: string): string => createHash("sha256").update(site).digest("hex").slice(0, 16);

/** The connector's own data folder (the only place under the owner's home it writes, and only its key). */
export function dataDir(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (platform === "win32") return join(env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "haiyo-connect");
  if (platform === "darwin") return join(homedir(), "Library", "Application Support", "haiyo-connect");
  return join(env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "haiyo-connect");
}

export class FileKeyStore implements KeyStore {
  private readonly dir: string;
  constructor(dir: string = dataDir()) {
    this.dir = dir;
  }
  private file(site: string): string {
    return join(this.dir, `key-${entryOf(site)}`);
  }
  save(k: StoredKey): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = this.file(k.site);
    const tmp = `${file}.new`;
    writeFileSync(tmp, encode(k.site, withKey(this.load(k.site), k)), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  }
  load(site: string): StoredKey[] {
    const file = this.file(site);
    return existsSync(file) ? decode(readFileSync(file, "utf8"), site) : [];
  }
}

/** Runs a command (argv, never a shell), `input` on its stdin. */
export type CommandRunner = (cmd: string, args: string[], input?: string) => { ok: boolean; stdout: string };
export const runCommand: CommandRunner = (cmd, args, input) => {
  const r = spawnSync(cmd, args, { input, encoding: "utf8", windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  return { ok: r.status === 0 && r.error === undefined, stdout: r.stdout ?? "" };
};

const SERVICE = "haiyo-connect";

/** macOS `security` (`-i`: its commands read from stdin) or Linux `secret-tool` (the secret read from stdin). */
export class KeychainStore implements KeyStore {
  private readonly platform: "darwin" | "linux";
  private readonly run: CommandRunner;
  constructor(platform: "darwin" | "linux", run: CommandRunner = runCommand) {
    this.platform = platform;
    this.run = run;
  }
  save(k: StoredKey): void {
    const secret = encode(k.site, withKey(this.load(k.site), k));
    const account = entryOf(k.site);
    const r =
      this.platform === "darwin"
        ? this.run("/usr/bin/security", ["-i"], `add-generic-password -U -s ${SERVICE} -a ${account} -w ${secret}\n`)
        : this.run("secret-tool", ["store", `--label=${SERVICE}`, "service", SERVICE, "account", account], secret);
    if (!r.ok) throw new Error("keychain: the key could not be stored");
  }
  load(site: string): StoredKey[] {
    const account = entryOf(site);
    const r =
      this.platform === "darwin"
        ? this.run("/usr/bin/security", ["find-generic-password", "-s", SERVICE, "-a", account, "-w"])
        : this.run("secret-tool", ["lookup", "service", SERVICE, "account", account]);
    return r.ok && r.stdout.trim() !== "" ? decode(r.stdout, site) : [];
  }
}

/** Whether a keychain may be here: macOS's `security`; Linux's `secret-tool` (a secret service that does not answer fails the save: the file then). */
function keychainWorks(platform: NodeJS.Platform, run: CommandRunner): platform is "darwin" | "linux" {
  if (platform === "darwin") return existsSync("/usr/bin/security");
  if (platform !== "linux") return false;
  return run("secret-tool", ["--version"]).ok;
}

/** The keychain where it works, else the file; a keychain that fails on save falls back to the file (said by the caller's sentence). */
export function keyStore(platform: NodeJS.Platform = process.platform, run: CommandRunner = runCommand): KeyStore {
  if (!keychainWorks(platform, run)) return new FileKeyStore();
  const chain = new KeychainStore(platform, run);
  const file = new FileKeyStore();
  return {
    save(k) {
      try {
        chain.save(k);
      } catch {
        file.save(k);
      }
    },
    load(site) {
      const kept = chain.load(site);
      return kept.length > 0 ? kept : file.load(site);
    },
  };
}
