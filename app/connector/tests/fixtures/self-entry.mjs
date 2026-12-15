// TEST ONLY — an entry bundled as the program is (build.mjs): what the program's two lines name themselves by, once it is one file.
import { mkdirSync, readFileSync } from "node:fs";
import { connectorLine } from "../../src/main.ts";
import { writeShimConfig } from "../../src/products/claude.ts";

const dir = process.argv[2];
mkdirSync(dir, { recursive: true });
const { args } = JSON.parse(readFileSync(writeShimConfig(dir, "ADDRESS"), "utf8")).mcpServers.haiyo;
process.stdout.write(JSON.stringify({ line: connectorLine(["--login", "codex"], "linux"), args }));
