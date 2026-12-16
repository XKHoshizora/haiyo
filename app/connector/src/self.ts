import { basename, dirname, join } from "node:path";

/**
 * THIS PROGRAM'S OWN FILE: what it names when it starts itself again — the login line a window shows (main.ts `connectorLine`) and the
 * go-between a product starts (`SHIM_ARGS`). In a checkout that is `bin/haiyo-connect.mjs`; in the one file the site hands out (build.mjs)
 * every module is in that file, wherever its owner put it, so it is that file. Told apart by this module still being a file of its own.
 */
const here = import.meta.filename;
export const SELF: string = basename(here) === "self.ts" ? join(dirname(here), "..", "bin", "haiyo-connect.mjs") : here;

/** The arguments (after this node) that start the MCP shim of one run; the relay's address follows them. */
export const SHIM_ARGS: readonly string[] = Object.freeze([SELF, "--mcp-shim"]);
