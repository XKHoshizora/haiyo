import { spawnSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { helperEnv, systemTool } from "../proc.ts";
import { PRODUCT_BEFORE_PRODUCTS } from "../products/ids.ts";

/**
 * THE KEY (design §4.1; wiring §3): the Ed25519 key pair pairing binds, with what it is bound to (the site, the connection, its
 * generation). Kept in the OS keychain where one is reachable without a native module — macOS `security`, Linux `secret-tool` — the
 * secret passed on stdin, never in a command's argv; else (Windows, or no keychain) in ONE file per site in the connector's own data
 * folder: 0600, and on Windows an owner-only access list set and checked before the key is written (below).
 * Nothing else of the connector is ever written under the owner's home.
 */
export interface StoredKey {
  /** The site's origin (`https://haiyo.org`). */
  site: string;
  connectionId: string;
  generation: number;
  privateKey: KeyObject;
  /**
   * The product the site bound this connection to at pairing (docs/design/2026-12-10-connector-several-products.md §2): what `ready` must
   * name before any offer is accepted. Every key `load` gives carries one — a key stored before products, in either earlier format, is
   * `PRODUCT_BEFORE_PRODUCTS` (Claude Code) — and `save` writes it (absent: that one).
   */
  product?: string;
}
/**
 * Keys are kept per site AND connection (review #5): every pairing makes a new key for a new connection, and pairing a second Agent on
 * this computer must not orphan the first. `save` replaces only the key of the same connection; `load` gives every key kept for the
 * site, in the order they were first saved.
 */
export interface KeyStore {
  /** Throws `KeyNotPrivate` when the key cannot be kept readable by this account only (nothing is kept then). */
  save(k: StoredKey): void;
  load(site: string): StoredKey[];
  /**
   * Drops the key of one connection the site no longer knows (revoked: its Agent deleted, disconnected or paired again); the site's
   * other keys stay. With none left, nothing of the site is kept (the file store removes its file, and its folder once empty).
   */
  forget(site: string, connectionId: string): void;
  /** Whether a key can be kept here privately — asked before a code is claimed, so a refusal binds nothing on the site. */
  canKeepPrivately(): boolean;
}

export const newKey = (): KeyObject => generateKeyPairSync("ed25519").privateKey;
/** The raw 32 bytes of the public key, base64 — as pairing sends it and the site stores it (`external_connections.public_key`). */
export const publicKeyOf = (k: KeyObject): string => createPublicKey(k).export({ format: "der", type: "spki" }).subarray(-32).toString("base64");

type Entry = { connectionId: string; generation: number; key: string; product?: string };
/**
 * A site's keys as stored: JSON of the site and each connection's binding, its product and its PKCS#8 key, base64 (one line: no quoting
 * anywhere). A connector from before products reads the same entries and passes the product by.
 */
function encode(site: string, keys: readonly StoredKey[]): string {
  const entries: Entry[] = keys.map((k) => ({
    connectionId: k.connectionId,
    generation: k.generation,
    key: k.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
    product: k.product ?? PRODUCT_BEFORE_PRODUCTS,
  }));
  return Buffer.from(JSON.stringify({ site, keys: entries }), "utf8").toString("base64");
}
/**
 * The keys kept for `site` (an entry of the earlier one-key shape is read as one key); anything unreadable is no key. An entry without a
 * product — both shapes kept before products — is Claude Code's (`PRODUCT_BEFORE_PRODUCTS`); a product that is not a string is no product
 * this connector could name, kept as it reads so the program stops that connection (main.ts) rather than guess.
 */
function decode(text: string, site: string): StoredKey[] {
  try {
    const o = JSON.parse(Buffer.from(text.trim(), "base64").toString("utf8")) as { site: string; keys?: Entry[] } & Partial<Entry>;
    if (o.site !== site) return [];
    const entries: Array<Partial<Entry>> = Array.isArray(o.keys) ? o.keys : [o];
    return entries.flatMap((e) =>
      typeof e.connectionId === "string" && Number.isSafeInteger(e.generation) && typeof e.key === "string"
        ? [
            {
              site,
              connectionId: e.connectionId,
              generation: e.generation!,
              privateKey: createPrivateKey({ key: Buffer.from(e.key, "base64"), format: "der", type: "pkcs8" }),
              product: e.product === undefined ? PRODUCT_BEFORE_PRODUCTS : typeof e.product === "string" ? e.product : "",
            },
          ]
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

/** The key could not be made readable by its owner only: it is not kept (the caller says so). */
export class KeyNotPrivate extends Error {}

/**
 * WINDOWS (review #4): a file's mode bits are not its access — a file under a folder with broader inherited access is readable by others
 * whatever `chmod` says. So the key's file is made owner-only EXPLICITLY, while still empty, and checked, before a byte of the key is in
 * it: `icacls /inheritance:r /grant:r *<own SID>:F` (the system's own tools by absolute path, never a shell), its exit status read, then
 * the result read back as SDDL (`icacls /save`: locale-independent) — protected (nothing inherited) and allowing nobody but this account.
 */
export function ownSid(run: CommandRunner): string | null {
  const r = run(systemTool("whoami.exe"), ["/user", "/fo", "csv", "/nh"]);
  return r.ok ? (/"(S-1-[0-9-]+)"\s*$/.exec(r.stdout.trim())?.[1] ?? null) : null;
}
/** The entries of a DACL that allow nothing (deny, object deny, callback deny): harmless, whoever they name. */
const DENIES: ReadonlySet<string> = new Set(["D", "OD", "XD"]);
/**
 * Whether `file`'s (or a folder's) DACL is protected and allows only `sid` — every entry that is no deny names `sid`. Also the run root's
 * (runroot.ts, security S4-3), its reading written to `out` (default beside the file).
 */
export function ownerOnly(file: string, sid: string, run: CommandRunner, out = `${file}.acl`): boolean {
  try {
    if (!run(systemTool("icacls.exe"), [file, "/save", out]).ok || !existsSync(out)) return false;
    const dacl = /D:([^\r\n]*)/.exec(readFileSync(out, "utf16le"))?.[1];
    if (dacl === undefined || !dacl.startsWith("P")) return false;
    const aces = [...dacl.matchAll(/\(([^)]*)\)/g)].map((m) => m[1]!.split(";"));
    return aces.length > 0 && aces.every((a) => DENIES.has(a[0]!) || a[5] === sid);
  } finally {
    rmSync(out, { force: true });
  }
}
function makeOwnerOnly(file: string, run: CommandRunner): boolean {
  const sid = ownSid(run);
  if (sid === null) return false;
  return run(systemTool("icacls.exe"), [file, "/inheritance:r", "/grant:r", `*${sid}:F`]).ok && ownerOnly(file, sid, run);
}

/**
 * An empty file at `path` (in `dir`, made if missing: 0700), private to this account — Windows: owner-only set and checked as above
 * before a byte is in it; elsewhere 0600 — or `KeyNotPrivate` (the file removed). Also the remembered API key's blob's (apikey.ts).
 */
export function privateEmpty(dir: string, path: string, platform: NodeJS.Platform, run: CommandRunner): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(path, "", { mode: 0o600 });
  chmodSync(path, 0o600);
  if (platform === "win32" && !makeOwnerOnly(path, run)) {
    rmSync(path, { force: true });
    throw new KeyNotPrivate("the key's file could not be made private");
  }
}

export class FileKeyStore implements KeyStore {
  private readonly dir: string;
  private readonly platform: NodeJS.Platform;
  private readonly run: CommandRunner;
  constructor(dir: string = dataDir(), o: { platform?: NodeJS.Platform; run?: CommandRunner } = {}) {
    this.dir = dir;
    this.platform = o.platform ?? process.platform;
    this.run = o.run ?? runCommand;
  }
  private file(site: string): string {
    return join(this.dir, `key-${entryOf(site)}`);
  }
  /** An empty file at `path`, private to this account (`privateEmpty`) — or KeyNotPrivate. */
  private privateEmpty(path: string): void {
    privateEmpty(this.dir, path, this.platform, this.run);
  }
  /** Whether a key can be kept here privately (checked before pairing: a refusal then binds nothing on the site). */
  canKeepPrivately(): boolean {
    const probe = join(this.dir, "probe.new");
    try {
      this.privateEmpty(probe);
      return true;
    } catch {
      return false;
    } finally {
      rmSync(probe, { force: true });
    }
  }
  save(k: StoredKey): void {
    this.put(k.site, withKey(this.load(k.site), k));
  }
  forget(site: string, connectionId: string): void {
    const kept = this.load(site);
    const rest = kept.filter((k) => k.connectionId !== connectionId);
    if (rest.length === kept.length) return;
    if (rest.length > 0) return this.put(site, rest);
    rmSync(this.file(site), { force: true });
    try {
      rmdirSync(this.dir); // only when empty: another site's key keeps the folder
    } catch {
      /* not empty, or already gone */
    }
  }
  private put(site: string, keys: readonly StoredKey[]): void {
    const file = this.file(site);
    const tmp = `${file}.new`;
    const text = encode(site, keys);
    this.privateEmpty(tmp);
    // Into the file made private above ("r+": opened as it is, its access kept), then moved over the old one in the same folder (a move
    // keeps the file's own access list).
    writeFileSync(tmp, text, { flag: "r+" });
    renameSync(tmp, file);
  }
  load(site: string): StoredKey[] {
    const file = this.file(site);
    return existsSync(file) ? decode(readFileSync(file, "utf8"), site) : [];
  }
}

/** Runs a command (argv, never a shell), `input` on its stdin. `status`: its exit status when it ran (null: it did not start, or was killed). */
export type CommandRunner = (cmd: string, args: string[], input?: string) => { ok: boolean; stdout: string; status?: number | null };
/** The pairing key's store's helpers (`security`, `secret-tool`, `icacls`, `whoami`), in the helpers' environment (proc.ts `helperEnv`). */
export const runCommand: CommandRunner = (cmd, args, input) => {
  const r = spawnSync(cmd, args, { input, encoding: "utf8", env: helperEnv(), windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  return { ok: r.status === 0 && r.error === undefined, stdout: r.stdout ?? "", status: r.error === undefined ? r.status : null };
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
  /** The keychain is the account's own. */
  canKeepPrivately(): boolean {
    return true;
  }
  save(k: StoredKey): void {
    this.put(k.site, withKey(this.load(k.site), k));
  }
  forget(site: string, connectionId: string): void {
    const kept = this.load(site);
    const rest = kept.filter((k) => k.connectionId !== connectionId);
    if (rest.length === kept.length) return;
    if (rest.length > 0) return this.put(site, rest);
    const account = entryOf(site);
    if (this.platform === "darwin") this.run("/usr/bin/security", ["delete-generic-password", "-s", SERVICE, "-a", account]);
    else this.run("secret-tool", ["clear", "service", SERVICE, "account", account]);
  }
  private put(site: string, keys: readonly StoredKey[]): void {
    const secret = encode(site, keys);
    const account = entryOf(site);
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
    forget(site, connectionId) {
      // Wherever it was kept (a keychain that failed on save left it in the file).
      try {
        chain.forget(site, connectionId);
      } catch {
        /* the file below */
      }
      file.forget(site, connectionId);
    },
    canKeepPrivately: () => chain.canKeepPrivately(),
  };
}
