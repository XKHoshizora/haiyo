#!/usr/bin/env node
// haiyo-connect — connects Claude Code on this computer to Haiyo as an Agent (wiring 2026-12-08 §3).
// Usage: node bin/haiyo-connect.mjs --site <Haiyo origin> --pair   (the line the Haiyo page shows; the page's code is typed at the prompt)
// Node 24+ runs the TypeScript sources directly (type stripping); nothing is installed.
import { run } from "../src/main.ts";

process.exitCode = await run(process.argv.slice(2));
