// The E-ERR runner's recorder (docs/design/2026-12-08-external-errands-and-agent-talk.md §3 "E1k's recorder"), preloaded into the
// connector child: `node --import <this file> app/connector/bin/haiyo-connect.mjs …`. It changes nothing the connector does; it writes,
// to file descriptor 3 (a pipe the runner opened), one JSON line per frame on the connector's socket, per product launch, per init, tool
// call and end the product's own stream says, and per call of the site's run tools — ALLOWLISTED fields only: the frame's type, the run's
// id cut to 8 characters, attempt, billing, budget, seen, cost, code, reason, lengths, tool and server names, the state a tool answered,
// and whether each synthetic canary (handed over in HY_TAP_CANARIES, removed from the environment at once) occurs in an offer's envelope
// or a result's text. Never a text, an envelope, a tool's input or result, a token, a key, a nonce or a signature.
import { createRequire, registerHooks, syncBuiltinESMExports } from "node:module";
import fs from "node:fs";
import { frameRecord, launchRecord, relayRecord, streamRecords } from "./ext-errands-lib.mjs";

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

// The launches: only the product's (its argv carries `--output-format`); only these flags of it. `n`: which launch of this window.
const cp = require("node:child_process");
const realSpawn = cp.spawn;
let launches = 0;
cp.spawn = function spawn(command, args, ...rest) {
  let n = 0;
  try {
    const rec = launchRecord(args);
    if (rec !== null) record({ ...rec, n: (n = ++launches) });
  } catch {
    /* the recorder never stands in the connector's way */
  }
  const child = realSpawn.call(this, command, args, ...rest);
  if (n > 0) readStream(child.stdout, n);
  return child;
};
syncBuiltinESMExports();

/**
 * What a launch says on its stdout, read as the connector reads it: wrapped around the listener the CONNECTOR adds (never one of ours,
 * which would start the stream before it is ready), each whole line by its allowlisted fields (ext-errands-lib.mjs `streamRecords`).
 */
function readStream(stdout, n) {
  if (!stdout) return;
  const on = stdout.on.bind(stdout);
  let buf = "";
  let tapped = false;
  stdout.on = (event, fn) => {
    if (event !== "data" || tapped) return on(event, fn);
    tapped = true;
    return on(event, (chunk) => {
      try {
        buf += chunk;
        for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
          for (const rec of streamRecords(buf.slice(0, nl))) record({ ...rec, n });
          buf = buf.slice(nl + 1);
        }
      } catch {
        /* the recorder never stands in the connector's way */
      }
      fn(chunk);
    });
  };
}

// The run tools: the relay's own POST to the site (app/connector/src/relay.ts), by the tool's name and the state it answered.
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const res = await realFetch(url, init);
  if (String(url).endsWith("/api/mcp/run") && typeof init?.body === "string") {
    res
      .clone()
      .text()
      .then((answer) => {
        const rec = relayRecord(init.body, answer);
        if (rec !== null) record(rec);
      })
      .catch(() => {});
  }
  return res;
};
