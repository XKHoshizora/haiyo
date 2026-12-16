// A product installed with npm on Windows (`npm install -g …`): npm leaves `<name>.cmd` on PATH, never an `.exe`. A `.cmd` needs a shell, which
// no launch of this connector uses — so it was "没有找到 Claude Code" to somebody who runs it every day. The shim names the program it starts:
// that program is what is launched. The shims below are npm's own shape (cmd-shim), for a script and for a native program.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { findClaude } from "../src/cli/claude.ts";
import { findCodex } from "../src/cli/codex.ts";
import { removeDir, tempDir } from "./helpers.ts";

const dirs: string[] = [];
after(() => dirs.forEach(removeDir));
const folder = (): string => {
  const d = tempDir("hy-npm-");
  dirs.push(d);
  return d;
};
const HEAD = "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\n";
const script = (rel: string): string =>
  `${HEAD}IF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${rel}" %*\r\n`;
const native = (rel: string): string => `${HEAD}"%dp0%\\${rel}"   %*\r\n`;
/** An npm folder holding `<name>.cmd` = `shim` and the file it names (unless `gone`). */
function installed(name: string, rel: string, shim: string, gone = false): { dir: string; target: string } {
  const dir = folder();
  const target = join(dir, ...rel.split("\\"));
  if (!gone) {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, "");
  }
  writeFileSync(join(dir, `${name}.cmd`), shim);
  return { dir, target };
}

describe("a product installed with npm on Windows is found", () => {
  it("a script (claude.cmd → cli.js): started by this very node, no shell", () => {
    const rel = "node_modules\\@anthropic-ai\\claude-code\\cli.js";
    const { dir, target } = installed("claude", rel, script(rel));
    assert.deepEqual(findClaude({ PATH: dir }, "win32"), { command: process.execPath, args: [target] });
  });

  it("a native program (codex.cmd → codex.exe): started itself", () => {
    const rel = "node_modules\\@openai\\codex\\vendor\\codex.exe";
    const { dir, target } = installed("codex", rel, native(rel));
    assert.deepEqual(findCodex({ PATH: dir }, "win32"), { command: target, args: [] });
  });

  it("the program itself on PATH is taken before a shim that comes after it, and a shim before a program that comes after it: PATH's own order", () => {
    const rel = "node_modules\\@anthropic-ai\\claude-code\\cli.js";
    const npm = installed("claude", rel, script(rel));
    const own = folder();
    writeFileSync(join(own, "claude.exe"), "");
    assert.deepEqual(findClaude({ Path: `${own};${npm.dir}` }, "win32"), { command: join(own, "claude.exe"), args: [] });
    assert.deepEqual(findClaude({ Path: `${npm.dir};${own}` }, "win32"), { command: process.execPath, args: [npm.target] });
  });

  it("a shim whose program is gone, one that names none, and one that names something that is neither a script nor a program are not the product: the search goes on", () => {
    const rel = "node_modules\\@anthropic-ai\\claude-code\\cli.js";
    const gone = installed("claude", rel, script(rel), true);
    const other = installed("claude", "x.ps1", native("x.ps1"));
    const mute = folder();
    writeFileSync(join(mute, "claude.cmd"), "@ECHO off\r\nEXIT /b 1\r\n");
    assert.equal(findClaude({ PATH: [gone.dir, other.dir, mute].join(";") }, "win32"), null);
    const good = installed("claude", rel, script(rel));
    assert.deepEqual(findClaude({ PATH: [gone.dir, other.dir, mute, good.dir].join(";") }, "win32"), { command: process.execPath, args: [good.target] });
  });

  it("elsewhere a `.cmd` is nothing", () => {
    const rel = "node_modules\\@anthropic-ai\\claude-code\\cli.js";
    const { dir } = installed("claude", rel, script(rel));
    assert.equal(findClaude({ PATH: dir }, "linux"), null);
  });
});
