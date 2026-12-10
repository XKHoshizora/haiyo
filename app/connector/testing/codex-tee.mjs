// TEST ONLY — stands between the connector and a `codex` for testing/codex-live.ts (never part of the program, never run by the test suite).
// Launched as `node codex-tee.mjs <tee folder> <codex args…>` with the environment the connector gave it, it reads `<tee folder>/tee.json`
// ({command, args, dry}) and runs `command args… <codex args…>` in the same cwd and environment, passing stdin through and stdout back,
// and keeps beside it per invocation: `<n>.argv.json` (the arguments — the environment is never written: a key launch's holds the key),
// `<n>.out.txt` (its stdout), `<n>.err.txt` (its stderr: E2 saw tool errors only there), `<n>.status` (its exit status). `dry`: an `exec`
// is NOT forwarded — no model call; its stdin is read and dropped and it exits 3.
import { spawn } from "node:child_process";
import { createWriteStream, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [dir, ...args] = process.argv.slice(2);
const cfg = JSON.parse(readFileSync(join(dir, "tee.json"), "utf8"));
const n = readdirSync(dir).filter((f) => /^\d+\.argv\.json$/.test(f)).length + 1;
writeFileSync(join(dir, `${n}.argv.json`), JSON.stringify(args, null, 1));
if (cfg.dry && args[0] === "exec") {
  process.stdin.resume();
  process.stdin.on("end", () => {
    writeFileSync(join(dir, `${n}.status`), "not forwarded");
    process.exit(3);
  });
} else {
  const child = spawn(cfg.command, [...cfg.args, ...args], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const out = createWriteStream(join(dir, `${n}.out.txt`));
  const err = createWriteStream(join(dir, `${n}.err.txt`));
  child.stdin.on("error", () => {});
  process.stdin.pipe(child.stdin);
  child.stdout.on("data", (c) => {
    out.write(c);
    process.stdout.write(c);
  });
  child.stderr.on("data", (c) => err.write(c));
  child.on("error", () => {
    writeFileSync(join(dir, `${n}.status`), "could not start");
    process.exit(127);
  });
  child.on("close", (code) => {
    writeFileSync(join(dir, `${n}.status`), String(code));
    out.end();
    err.end();
    process.exitCode = code ?? 1;
  });
}
