import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { systemTool } from "./proc.ts";
import { dataDir, privateEmpty, type CommandRunner } from "./protocol/key.ts";

/**
 * THE REMEMBERED API KEY (docs/design/2026-12-08-external-key-billing.md K7; the owner's decision of 2026-12-07: he should not paste it at
 * every start). ONE key per site origin and vendor — it belongs to the owner's vendor account, not to a connection — kept ONLY in the
 * operating system's own protected store, never a plain file:
 *  - macOS: the login keychain (`/usr/bin/security`), the secret in the command it reads on stdin, never argv;
 *  - Linux: the secret service (`secret-tool`), the secret on stdin — when it answers;
 *  - Windows: DPAPI bound to this account (`ProtectedData`, `CurrentUser`), through the system's own PowerShell by absolute path, the key
 *    on its stdin; the protected blob alone is written, to a file of the connector's data folder made owner-only first (`privateEmpty`).
 * No protected store (no secret service; DPAPI refused): nothing is remembered — the window asks at each start, and says so. Every helper
 * child gets the key (or its blob) on stdin only, with a scrubbed environment; the key reaches nothing else but the key launch.
 */
/** What a forget did (`ApiKeyStore.forget`). */
export type ForgetOutcome = "deleted" | "absent" | "failed";

/**
 * KEYS ARE PER VENDOR (docs/design/2026-12-10-connector-several-products.md §5): every call names the vendor whose key it is (products/
 * product.ts `Vendor.id`). The vendor this store kept before vendors — `anthropic`, the one a call naming none means — keeps EXACTLY its
 * entry, payload and forget marker of then; any other vendor has entries of its own beside it.
 */
export const VENDOR_ID_BEFORE_VENDORS = "anthropic";
/** A vendor's id as an entry names it (a keychain field, a file name): never anything else. */
const VENDOR_ID = /^[a-z][a-z0-9_]{0,31}$/;

export interface ApiKeyStore {
  /** Where a key is kept here, in words for the owner (null: nowhere — nothing is remembered). */
  readonly where: string | null;
  /** The key remembered for `site` and `vendor`, or null (none, or unreadable: then the window asks again). */
  load(site: string, vendor?: string): string | null;
  /** Remembers `key` for `site` and `vendor`; whether it was. Never a plain file. */
  save(site: string, key: string, vendor?: string): boolean;
  /**
   * Forgets what is remembered for `site` and `vendor`, and says what happened (review B6: 「已删除」 only for a key really deleted):
   * `deleted` — a key was there and is gone; `absent` — none was there (nothing happens); `failed` — the store did not do it (a locked
   * keychain, a file it may not remove; EXTK-K3). The time of the forget is noted either way (`forgotSince`).
   */
  forget(site: string, vendor?: string): ForgetOutcome;
  /**
   * (EXTK-K3) Whether `site`'s key of `vendor` was forgotten at or after `at` (a window's start), by any window of this computer: a key that
   * window holds, typed and not saved yet, is then never saved — the owner asked this computer to keep none.
   */
  forgotSince(site: string, at: number, vendor?: string): boolean;
}

/** The operating system's words for where the key is kept (K7's copy; the card says the same per system). */
export const KEPT_WHERE = Object.freeze({
  darwin: "保存在这台 Mac 的系统钥匙串里，只有你的账户能读；Haiyo 看不到",
  linux: "保存在这台电脑的系统钥匙串里，只有你的账户能读；Haiyo 看不到",
  win32: "用 Windows 的账户加密保存在这台电脑上，只有你的账户能读；Haiyo 看不到",
});

/** Nothing can be kept protected here: nothing is. */
export const NO_API_KEYS: ApiKeyStore = { where: null, load: () => null, save: () => false, forget: () => "absent", forgotSince: () => false };

/**
 * The entry of a site's key of `vendor` (a digest of its origin: no URL characters in a keychain field or a file name): the vendor kept
 * before vendors has the entry of then, `apikey-<digest>`; any other `apikey-<vendor>-<digest>`.
 */
function entryOf(site: string, vendor: string = VENDOR_ID_BEFORE_VENDORS): string {
  const digest = createHash("sha256").update(site).digest("hex").slice(0, 16);
  if (vendor === VENDOR_ID_BEFORE_VENDORS) return `apikey-${digest}`;
  if (!VENDOR_ID.test(vendor)) throw new Error("apikey: not a vendor");
  return `apikey-${vendor}-${digest}`;
}

/**
 * (EXTK-K3) When a site's key was last forgotten on this computer: a file of this account's temporary folder holding a time and nothing
 * else (no key, no site: its name is the entry's digest) — what another window, holding a typed key not saved yet, reads before it saves.
 * Not in the data folder: a computer no longer connected keeps nothing there (EXT-KEY-LEFT), and the mark only matters while windows run.
 * One per vendor's entry (the one kept before vendors: its mark of then).
 */
const markOf = (dir: string, site: string, vendor?: string): string => join(dir, `haiyo-connect-forgot-${entryOf(site, vendor)}`);
function markForgotten(dir: string, site: string, at: number, vendor?: string): void {
  try {
    writeFileSync(markOf(dir, site, vendor), String(at), { mode: 0o600 });
  } catch {
    // (A folder that cannot be written: another window's typed key may be saved later — the next --forget-key removes it.)
  }
}
function forgottenSince(dir: string, site: string, at: number, vendor?: string): boolean {
  try {
    const t = Number(readFileSync(markOf(dir, site, vendor), "utf8").trim());
    return Number.isFinite(t) && t >= at;
  } catch {
    return false;
  }
}
/**
 * What is kept: the site and the key, as one base64 line (no quoting anywhere; a key for another site is no key) — for the vendor kept
 * before vendors exactly that, as then; for any other the vendor too (a key kept for another vendor is no key).
 */
const encode = (site: string, key: string, vendor: string = VENDOR_ID_BEFORE_VENDORS): string =>
  Buffer.from(JSON.stringify(vendor === VENDOR_ID_BEFORE_VENDORS ? { site, key } : { site, vendor, key }), "utf8").toString("base64");
function decode(text: string, site: string, vendor: string = VENDOR_ID_BEFORE_VENDORS): string | null {
  try {
    const o = JSON.parse(Buffer.from(text.trim(), "base64").toString("utf8")) as { site?: unknown; key?: unknown; vendor?: unknown };
    if (vendor !== VENDOR_ID_BEFORE_VENDORS && o.vendor !== vendor) return null;
    return o.site === site && typeof o.key === "string" && o.key.trim() !== "" ? o.key : null;
  } catch {
    return null;
  }
}

/** The OS basics a helper child keeps (what `security`, `secret-tool` and PowerShell need to find the account's store) — nothing else. */
const HELPER_ENV = ["PATH", "SystemRoot", "windir", "SystemDrive", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP", "USERNAME", "USERDOMAIN", "HOME", "USER", "LOGNAME", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"];
export function helperEnv(parent: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const keep = new Set(HELPER_ENV.map((k) => k.toUpperCase()));
  return Object.fromEntries(Object.entries(parent).filter((e): e is [string, string] => e[1] !== undefined && keep.has(e[0].toUpperCase())));
}
/** How long a keychain / DPAPI helper is given. */
export const HELPER_MS = 15_000;
/** Runs a helper (argv, never a shell), the secret only on its stdin, in a scrubbed environment. */
export const runHelper: CommandRunner = (cmd, args, input) => {
  // A locked keychain's unlock dialog must not freeze a connected window (its heartbeats ride this event loop): past HELPER_MS the helper
  // is killed and the call counts as failed — the key is then not remembered, or asked again (review K-1).
  const r = spawnSync(cmd, args, { input, encoding: "utf8", env: helperEnv(), windowsHide: true, stdio: ["pipe", "pipe", "ignore"], timeout: HELPER_MS });
  return { ok: r.status === 0 && r.error === undefined, stdout: r.stdout ?? "", status: r.error === undefined ? r.status : null };
};

const SERVICE = "haiyo-connect";
/** macOS `security`'s exit status for "the specified item could not be found" (errSecItemNotFound): nothing to delete. */
const SECURITY_NOT_FOUND = 44;

/** macOS's login keychain or Linux's secret service. */
export class KeychainApiKeys implements ApiKeyStore {
  readonly where: string;
  private readonly platform: "darwin" | "linux";
  private readonly run: CommandRunner;
  private readonly marks: string;
  constructor(platform: "darwin" | "linux", run: CommandRunner = runHelper, marks: string = tmpdir()) {
    this.platform = platform;
    this.run = run;
    this.marks = marks;
    this.where = KEPT_WHERE[platform];
  }
  load(site: string, vendor?: string): string | null {
    const r =
      this.platform === "darwin"
        ? this.run("/usr/bin/security", ["find-generic-password", "-s", SERVICE, "-a", entryOf(site, vendor), "-w"])
        : this.run("secret-tool", ["lookup", "service", SERVICE, "account", entryOf(site, vendor)]);
    return r.ok ? decode(r.stdout, site, vendor) : null;
  }
  save(site: string, key: string, vendor?: string): boolean {
    const secret = encode(site, key, vendor);
    return (
      this.platform === "darwin"
        ? this.run("/usr/bin/security", ["-i"], `add-generic-password -U -s ${SERVICE} -a ${entryOf(site, vendor)} -w ${secret}\n`)
        : this.run("secret-tool", ["store", `--label=${SERVICE} API key`, "service", SERVICE, "account", entryOf(site, vendor)], secret)
    ).ok;
  }
  /**
   * Deleted when the helper says so (EXTK-K3): a locked keychain's refusal is no 「已删除」; on macOS "not found" is nothing there. Linux's
   * `secret-tool clear` says 0 whether or not there was an entry, so whether there was one is asked first (review B6).
   */
  forget(site: string, vendor?: string): ForgetOutcome {
    markForgotten(this.marks, site, Date.now(), vendor);
    if (this.platform === "darwin") {
      const r = this.run("/usr/bin/security", ["delete-generic-password", "-s", SERVICE, "-a", entryOf(site, vendor)]);
      return r.ok ? "deleted" : r.status === SECURITY_NOT_FOUND ? "absent" : "failed";
    }
    const found = this.run("secret-tool", ["lookup", "service", SERVICE, "account", entryOf(site, vendor)]);
    const there = found.ok && found.stdout.trim() !== "";
    if (!this.run("secret-tool", ["clear", "service", SERVICE, "account", entryOf(site, vendor)]).ok) return "failed";
    return there ? "deleted" : "absent";
  }
  forgotSince(site: string, at: number, vendor?: string): boolean {
    return forgottenSince(this.marks, site, at, vendor);
  }
}

/** The system's own Windows PowerShell, by absolute path (never one a PATH entry could stand in for). */
export const POWERSHELL = (): string => systemTool(join("WindowsPowerShell", "v1.0", "powershell.exe"));
/** DPAPI for this account: stdin in, base64 or text out (the scripts name no secret: it is only ever on stdin). */
const DPAPI = (fn: "Protect" | "Unprotect"): string =>
  [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    "$in = [Console]::In.ReadToEnd().Trim()",
    "$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser",
    fn === "Protect"
      ? "[Console]::Out.Write([Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($in), $null, $scope)))"
      : "[Console]::Out.Write([Text.Encoding]::UTF8.GetString([System.Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($in), $null, $scope)))",
  ].join("; ");
const PS_ARGS = ["-NoProfile", "-NonInteractive", "-Command"];

/** Windows: DPAPI bound to this account; the blob in an owner-only file of the connector's data folder. */
export class DpapiApiKeys implements ApiKeyStore {
  readonly where = KEPT_WHERE.win32;
  private readonly dir: string;
  private readonly run: CommandRunner;
  private readonly marks: string;
  constructor(dir: string = dataDir("win32"), run: CommandRunner = runHelper, marks: string = tmpdir()) {
    this.dir = dir;
    this.run = run;
    this.marks = marks;
  }
  private file(site: string, vendor?: string): string {
    return join(this.dir, entryOf(site, vendor));
  }
  load(site: string, vendor?: string): string | null {
    const file = this.file(site, vendor);
    if (!existsSync(file)) return null;
    let blob: string;
    try {
      blob = readFileSync(file, "utf8").trim();
    } catch {
      return null;
    }
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(blob)) return null;
    const r = this.run(POWERSHELL(), [...PS_ARGS, DPAPI("Unprotect")], blob);
    return r.ok ? decode(r.stdout, site, vendor) : null;
  }
  save(site: string, key: string, vendor?: string): boolean {
    const r = this.run(POWERSHELL(), [...PS_ARGS, DPAPI("Protect")], encode(site, key, vendor));
    const blob = r.stdout.trim();
    if (!r.ok || !/^[A-Za-z0-9+/]+={0,2}$/.test(blob)) return false;
    const file = this.file(site, vendor);
    const tmp = `${file}.new`;
    try {
      // Owner-only BEFORE a byte is in it (the pairing key's own path), then moved over the old one (a move keeps its access list).
      privateEmpty(this.dir, tmp, "win32", this.run);
      writeFileSync(tmp, blob, { flag: "r+" });
      renameSync(tmp, file);
      return true;
    } catch {
      rmSync(tmp, { force: true });
      return false;
    }
  }
  /** Deleted when the blob's file was there and is removed; failed when it could not be removed (EXTK-K3). */
  forget(site: string, vendor?: string): ForgetOutcome {
    markForgotten(this.marks, site, Date.now(), vendor);
    const file = this.file(site, vendor);
    if (!existsSync(file)) return "absent";
    try {
      rmSync(file);
      return "deleted";
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "failed";
    }
  }
  forgotSince(site: string, at: number, vendor?: string): boolean {
    return forgottenSince(this.marks, site, at, vendor);
  }
}

/**
 * The protected store of this system, or none: macOS's keychain; Linux's secret service when `secret-tool` answers; Windows's DPAPI when
 * PowerShell can protect this account's data (asked once, with nothing secret). Never a plain file.
 */
export function apiKeyStore(platform: NodeJS.Platform = process.platform, run: CommandRunner = runHelper, dir?: string): ApiKeyStore {
  if (platform === "darwin") return existsSync("/usr/bin/security") ? new KeychainApiKeys("darwin", run) : NO_API_KEYS;
  if (platform === "linux") return run("secret-tool", ["--version"]).ok ? new KeychainApiKeys("linux", run) : NO_API_KEYS;
  if (platform === "win32") {
    const probe = run(POWERSHELL(), [...PS_ARGS, DPAPI("Protect")], "probe");
    return probe.ok && probe.stdout.trim() !== "" ? new DpapiApiKeys(dir ?? dataDir("win32"), run) : NO_API_KEYS;
  }
  return NO_API_KEYS;
}

/**
 * The store, built at its first use (review K-5): finding out whether a protected store exists costs a helper run (about two seconds of
 * PowerShell on Windows), which a window that never touches an API key — every subscription window — must not pay at its start.
 */
export function lazyApiKeys(make: () => ApiKeyStore = apiKeyStore): ApiKeyStore {
  let made: ApiKeyStore | null = null;
  const get = (): ApiKeyStore => (made ??= make());
  return {
    get where() {
      return get().where;
    },
    load: (site, vendor) => get().load(site, vendor),
    save: (site, key, vendor) => get().save(site, key, vendor),
    forget: (site, vendor) => get().forget(site, vendor),
    forgotSince: (site, at, vendor) => get().forgotSince(site, at, vendor),
  };
}
