#!/usr/bin/env node
// haiyo-connect — connects an AI product on this computer (Claude Code, Codex: src/products/index.ts) to Haiyo as an Agent (wiring 2026-12-08 §3).
// Usage: node haiyo-connect.mjs --site <Haiyo origin> --pair   (the line the Haiyo page shows; the page's code is typed at the prompt)
//        node haiyo-connect.mjs --login codex                   (Codex's own login for haiyo-connect: the line a window shows when it has none)
// Two ways it is run, one program: this file in a checkout (Node 24+ runs the TypeScript sources directly), and the one file build.mjs makes of
// it, which the site hands out. `--mcp-shim <address>` is never typed: it is how a product starts this same program as its go-between
// (src/mcp-shim.ts, src/self.ts).
import { nodeTooOld } from "./node-check.mjs";

const old = nodeTooOld();
if (old !== null) {
  console.error(old);
  process.exitCode = 1;
} else if (process.argv[2] === "--mcp-shim") {
  const { shim } = await import("../src/mcp-shim.ts");
  shim(process.argv[3]);
} else {
  const { run } = await import("../src/main.ts");
  process.exitCode = await run(process.argv.slice(2));
}
