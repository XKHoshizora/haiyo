// SECURITY S4-3: THE RUN ROOT on Windows (`C:\hy-<8 hex>`) is a folder ANOTHER account of the machine can make first (every user may make a
// folder in C:\), with its own explicit entries — `icacls /inheritance:r /grant:r` removes inherited entries only. So the root is taken
// as this account's (its owner set to this account), its access narrowed, then READ BACK with the key store's owner-only check: protected,
// nobody but this account allowed. Anything else: no run is started there, and the window says what to do.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, win32 } from "node:path";
import { after, describe, it } from "node:test";
import { connectForReal } from "../src/main.ts";
import { CLAUDE_CODE } from "../src/products/index.ts";
import { systemTool } from "../src/proc.ts";
import type { CommandRunner } from "../src/protocol/key.ts";
import { defaultRoot, prepareRoot, removeRootIfEmpty } from "../src/runroot.ts";
import { removeDir, tempDir } from "./helpers.ts";

const dirs: string[] = [];
after(() => dirs.forEach(removeDir));
const ME = "S-1-5-21-1-2-3-1001";
const BOB = "S-1-5-21-1-2-3-1002";

/** Windows' helpers stand-in: whoami, and icacls whose `/save` writes `dacl` — every call recorded. */
function windows(o: { dacl?: string; setownerFails?: boolean; grantFails?: boolean } = {}) {
  const calls: string[][] = [];
  const run: CommandRunner = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (/whoami/i.test(cmd)) return { ok: true, stdout: `"pc\\someone","${ME}"\r\n` };
    if (/icacls/i.test(cmd)) {
      if (args[1] === "/setowner") return { ok: !o.setownerFails, stdout: "" };
      if (args[1] === "/save") {
        writeFileSync(args[2]!, Buffer.from(`x\r\n${o.dacl ?? `D:PAI(A;OICI;FA;;;${ME})`}\r\n`, "utf16le"));
        return { ok: true, stdout: "" };
      }
      return { ok: !o.grantFails, stdout: "" };
    }
    return { ok: false, stdout: "" };
  };
  return { run, calls };
}
const fresh = (): string => {
  const top = tempDir("hy-rootsec-");
  dirs.push(top);
  return join(top, "hy", "0123abcd");
};

describe("where the run root is on a shared Windows PC (EXT-ROOT-PARENT)", () => {
  const env = (name: string) => ({ SystemDrive: "D:", USERDOMAIN: "PC", USERNAME: name });

  it("is directly under the drive, one folder of each account's own: no folder above it that another account may own and swap it in", { skip: process.platform !== "win32" }, () => {
    const [mine, other] = [defaultRoot("win32", env("me")), defaultRoot("win32", env("somebody"))];
    assert.match(mine, /^D:\\hy-[0-9a-f]{8}$/);
    assert.notEqual(mine, other);
    assert.equal(win32.dirname(mine), "D:\\");
    // (Never the account's name in it: the model can be made to say its folder — E1.)
    assert.doesNotMatch(mine + other, /somebody/);
  });

  it("goes when the window stops only once nothing is left in it, and nothing above it is touched", () => {
    const top = tempDir("hy-gone-");
    dirs.push(top);
    const root = join(top, "only", "hy-0123abcd");
    mkdirSync(join(root, "left"), { recursive: true });
    removeRootIfEmpty(root);
    assert.equal(existsSync(join(root, "left")), true, "a run's folder Windows still held stays for the next start");
    rmSync(join(root, "left"), { recursive: true });
    removeRootIfEmpty(root);
    assert.deepEqual([existsSync(root), existsSync(join(top, "only"))], [false, true]);
    removeRootIfEmpty(root);
  });
});

describe("the run root on Windows is this account's alone, read back (S4-3)", () => {
  it("made: access narrowed to this account by its SID, THEN the owner set to it, then read back — protected, nobody else allowed", () => {
    const w = windows();
    assert.equal(prepareRoot(fresh(), "win32", w.run), null);
    const icacls = w.calls.filter((c) => /icacls/i.test(c[0]!));
    // The access first: a folder just made in `C:\` inherits entries without the right to set an owner, and `/setowner` is refused there
    // (measured on a real machine, 2026-12-09: status 5 even for the account that owns it) until this account holds full control.
    assert.deepEqual(icacls[0]!.slice(2), ["/inheritance:r", "/grant:r", `*${ME}:(OI)(CI)F`]);
    assert.deepEqual(icacls[1]!.slice(2), ["/setowner", `*${ME}`]);
    assert.equal(icacls[2]![2], "/save");
  });

  it("refused when another account's entry is still there (made first by it, Everyone or Bob allowed), when it is not protected, or when it cannot be made this account's", () => {
    for (const o of [
      { dacl: `D:PAI(A;OICI;FA;;;${ME})(A;OICI;FA;;;S-1-1-0)` },
      { dacl: `D:PAI(A;OICI;FA;;;${ME})(A;OICI;0x1200a9;;;${BOB})` },
      { dacl: `D:AI(A;OICI;FA;;;${ME})` },
      { dacl: "D:P" },
      { setownerFails: true },
      { grantFails: true },
    ]) {
      assert.equal(prepareRoot(fresh(), "win32", windows(o).run), "unsafe", JSON.stringify(o));
    }
  });

  it("with Windows' real tools: a folder this account makes comes out ready", { skip: process.platform !== "win32" }, () => {
    assert.equal(prepareRoot(fresh(), "win32"), null);
  });

  it("a deny entry of another account is harmless (it allows nothing)", () => {
    assert.equal(prepareRoot(fresh(), "win32", windows({ dacl: `D:PAI(D;OICI;FA;;;${BOB})(A;OICI;FA;;;${ME})` }).run), null);
  });

  it("for real: a folder another account left open (Everyone allowed, explicitly) is refused; one made here passes", { skip: process.platform !== "win32" }, () => {
    const mine = fresh();
    assert.equal(prepareRoot(mine), null);
    const open = fresh();
    mkdirSync(open, { recursive: true });
    execFileSync(systemTool("icacls.exe"), [open, "/grant", "*S-1-1-0:(OI)(CI)F"], { stdio: "ignore", windowsHide: true });
    assert.equal(prepareRoot(open), "unsafe");
    // (The test's own reading: the entry is still there — refused, never silently "fixed" into looking private.)
    const out = join(tempDir("hy-acl-"), "acl");
    dirs.push(join(out, ".."));
    execFileSync(systemTool("icacls.exe"), [open, "/save", out], { stdio: "ignore", windowsHide: true });
    assert.match(readFileSync(out, "utf16le"), /;(WD|S-1-1-0)\)/);
    rmSync(out);
  });

  it("the window: a root that is not this account's alone is said, with what to do, and nothing is connected", async () => {
    const repo = tempDir("hy-repo-");
    dirs.push(repo);
    mkdirSync(join(repo, ".git"));
    const printed: string[] = [];
    const connect = connectForReal((l) => printed.push(l), undefined, join(repo, "hy"));
    const code = await connect({ site: "https://haiyo.test", keys: [], served: [{ record: CLAUDE_CODE, binary: { command: "x", args: [] }, model: "sonnet" }], held: {} });
    assert.equal(code, 1);
    assert.equal(printed.length, 1);
    assert.match(printed[0]!, /文件夹/);
    assert.match(printed[0]!, /运行这一行/);
  });
});
