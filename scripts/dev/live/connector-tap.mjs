// The E-ERR runner's recorder (docs/design/2026-12-08-external-errands-and-agent-talk.md §3 "E1k's recorder"), preloaded into the
// connector child: `node --import <this file> app/connector/bin/haiyo-connect.mjs …`. It changes nothing the connector does; it writes,
// to file descriptor 3 (a pipe the runner opened), one JSON line per frame on the connector's socket and per product launch — ALLOWLISTED
// fields only: the frame's type, the run's id cut to 8 characters, attempt, billing, budget, seen, cost, code, reason, lengths, and
// whether each synthetic canary (handed over in HY_TAP_CANARIES, removed from the environment at once) occurs in an offer's envelope or a
// result's text. Never a text, an envelope, a token, a key, a nonce or a signature.
import { createRequire, registerHooks, syncBuiltinESMExports } from "node:module";
import fs from "node:fs";
import { frameRecord, launchRecord } from "./ext-errands-lib.mjs";

const require = createRequire(import.meta.url);

/** `{label: canary}` the runner gave; out of the environment before the connector (and anything it starts) can read it. */
const canaries = (() => {
  try {
    const v = JSON.parse(process.env.HY_TAP_CANARIES ?? "{}");
    return v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([, s]) => typeof s === "string" && s.length >= 8)) : {};
  } catch {
    return {};
  } finally {
    delete process.env.HY_TAP_CANARIES;
  }
})();

let sink = null;
try {
  sink = fs.createWriteStream("", { fd: 3, autoClose: false });
  sink.on("error", () => {
    sink = null;
  });
} catch {
  sink = null;
}

export function record(rec) {
  if (sink !== null) sink.write(`${JSON.stringify({ t: Date.now(), ...rec })}\n`);
}

/** One frame of the socket → its allowlisted record (ext-errands-lib.mjs `frameRecord`, with this child's canaries). */
export const noteFrame = (dir, text) => {
  const rec = frameRecord(dir, text, canaries);
  if (rec !== null) record(rec);
};

// The socket: client.ts's `./ws.ts` is served by the wrapper beside this file (only for that importer; the wrapper imports the real one).
const WRAPPER = new URL("./connector-tap-ws.mjs", import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    const r = next(specifier, context);
    if (typeof context.parentURL === "string" && context.parentURL.endsWith("/protocol/client.ts") && r.url.endsWith("/protocol/ws.ts")) {
      return { url: WRAPPER, format: "module", shortCircuit: true };
    }
    return r;
  },
});

// The launches: only the product's (its argv carries `--output-format`); only these flags of it.
const cp = require("node:child_process");
const realSpawn = cp.spawn;
cp.spawn = function spawn(command, args, ...rest) {
  try {
    const rec = launchRecord(args);
    if (rec !== null) record(rec);
  } catch {
    /* the recorder never stands in the connector's way */
  }
  return realSpawn.call(this, command, args, ...rest);
};
syncBuiltinESMExports();
