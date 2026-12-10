#!/usr/bin/env node
// haiyo-connect — connects an AI product on this computer (Claude Code, Codex: src/products/index.ts) to Haiyo as an Agent (wiring 2026-12-08 §3).
// Usage: node bin/haiyo-connect.mjs --site <Haiyo origin> --pair   (the line the Haiyo page shows; the page's code is typed at the prompt)
//        node bin/haiyo-connect.mjs --login codex                   (Codex's own login for haiyo-connect: the line a window shows when it has none)
// Node 24+ runs the TypeScript sources directly (type stripping); nothing is installed.
import { run } from "../src/main.ts";

process.exitCode = await run(process.argv.slice(2));
