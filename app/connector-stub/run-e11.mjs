#!/usr/bin/env node
// E11 RUNNER (design 2026-12-01 revision 4, §10.1 E11) — plays E11's scenarios with the stub client against a RUNNING
// Haiyo service over a real socket, and prints one line per scenario:  scenario, expected, observed, PASS|FAIL
// Node >= 22 only (no npm install): this directory's three files are all it needs. Nothing printed contains message text,
// names or keys.
//
// HOW TO START IT (Windows, macOS, Linux)
//   1. Make the machine's key (an Ed25519 pair; the private part goes to a 0600 file, the public part to <file>.pub):
//        node run-e11.mjs --make-key ./e11.key <connection-id>
//   2. Bind it on the site to an external Agent of yours (pairing, §4.1, is not built yet — by hand, once):
//        insert into external_connections (owner_id, kind, machine, public_key)
//          values ('<your user id>', 'connector', 'e11', '<contents of e11.key.pub>') returning id;
//        update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null,
//          provider_model = null where principal_id = '<agent id>';
//        insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form)
//          values ('<agent id>', '<connection id>', 'claude_code', 'local', 'cli', 'key', 'key', 'full');
//      then run step 1 with that connection id (or edit "connectionId" in the key file).
//   3. Start the service with the connector route mounted (S2's wiring: `registerConnectorSocket` and sync/ws.ts's upgrade
//      hook admitting /api/connector/ws — NOT wired at base 81961297, see the E11 report), and the hub's sweep running.
//   4. Run, with nothing queued for that Agent:
//        node run-e11.mjs ws://127.0.0.1:3000/api/connector/ws ./e11.key            (all scenarios, about 12 minutes)
//        node run-e11.mjs <ws-url> ./e11.key --only lost_accept,two_sockets
//        node run-e11.mjs <ws-url> ./e11.key --with-restart                         (adds the two restart scenarios)
//      Each scenario needs ONE new run: when the runner says so on stderr, send the Agent one message in its own
//      conversation (as its owner). For the restart scenarios it tells you when to stop and start the service.
//
// What is observed is what the CLIENT can see (frames, its own vendor, its own timers); the site's rows are asserted by
// app/service/tests/external-e11.test.ts, which runs the same scenarios in-process.

import { generateKeyPairSync } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { StubClient, realClock } from "./stub.mjs";

const argv = process.argv.slice(2);

if (argv[0] === "--make-key") {
  const [, file, connectionId] = argv;
  if (!file || !connectionId) usage();
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  writeFileSync(file, JSON.stringify({ connectionId, generation: 1, privateKey: pem }, null, 2), { mode: 0o600 });
  writeFileSync(`${file}.pub`, `${publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64")}\n`);
  process.stderr.write(`key written (private: ${file}, public: ${file}.pub)\n`);
  process.exit(0);
}

const [url, keyFile, ...rest] = argv;
if (!url || !keyFile || !/^wss?:\/\//.test(url)) usage();
const flag = (name) => rest.includes(name);
const only = (() => {
  const i = rest.indexOf("--only");
  return i >= 0 && rest[i + 1] ? new Set(rest[i + 1].split(",")) : null;
})();
const key = JSON.parse(readFileSync(keyFile, "utf8"));

function usage() {
  process.stderr.write("usage: node run-e11.mjs <ws-url> <key-file> [--only a,b] [--with-restart]\n       node run-e11.mjs --make-key <key-file> <connection-id>\n");
  process.exit(2);
}

const say = (line) => process.stderr.write(`  · ${line}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const secs = (ms) => `${Math.round(ms / 100) / 10}s`;

/** A fresh connector process for one scenario. */
function client(o = {}) {
  const events = [];
  const c = new StubClient({ url, key, clock: realClock, vendorMs: o.vendorMs ?? 1_000, onEvent: (e) => events.push({ ...e, at: Date.now() }) });
  return { c, events, has: (type, pred = () => true) => events.find((e) => e.type === type && pred(e)) };
}

async function waitFor(pred, ms, what) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`no ${what} within ${secs(ms)}`);
    await sleep(100);
  }
}

/** Waits for the scenario's run: the first offer this client gets. */
async function firstOffer(x) {
  say("send the Agent ONE message now (as its owner, in its own conversation)");
  await waitFor(() => x.has("run.offer"), 300_000, "offer");
  return x.has("run.offer");
}

const offersFor = (x, runId) => x.c.frames.filter((f) => f.type === "run.offer" && f.runId === runId);

const scenarios = {
  async lost_accept() {
    const x = client();
    x.c.faults.loseAccept = 1;
    await x.c.start();
    const first = await firstOffer(x);
    say("accept lost; waiting for the offer to expire (60 s) and come again");
    await waitFor(() => offersFor(x, first.runId).length >= 2, 120_000, "second offer");
    const second = offersFor(x, first.runId)[1];
    const gap = x.events.filter((e) => e.type === "run.offer")[1].at - x.events.filter((e) => e.type === "run.offer")[0].at;
    await waitFor(() => x.has("run.done"), 30_000, "run.done");
    x.c.sendRaw({ type: "run.accept", offerId: first.offerId, runId: first.runId, attempt: first.attempt });
    await waitFor(() => x.c.frames.some((f) => f.type === "run.stale" && f.offerId === first.offerId), 10_000, "stale");
    const starts = x.c.vendor.starts.get(first.runId) ?? 0;
    x.c.stop();
    const ok = second.offerId !== first.offerId && second.attempt === first.attempt + 1 && gap >= 59_000 && starts === 1 && x.has("run.done").outcome === "posted";
    return ["re-offered >= 60 s later with a new offer and attempt+1; executed once; posted; old accept stale", `re-offered after ${secs(gap)}; attempt ${first.attempt}->${second.attempt}; vendor starts ${starts}; done ${x.has("run.done").outcome}; old accept stale`, ok];
  },

  async lost_accepted() {
    const x = client();
    x.c.faults.loseAccepted = 1;
    await x.c.start();
    const first = await firstOffer(x);
    await waitFor(() => x.has("accepted_lost"), 30_000, "accepted");
    await waitFor(() => x.c.count("ready") >= 2, 30_000, "reconnect");
    say("run.accepted lost; waiting past the lease (45 s) and a sweep (30 s)");
    await sleep(80_000);
    x.c.sendRaw({ type: "heartbeat", runs: [{ offerId: first.offerId, runId: first.runId, attempt: first.attempt }] });
    await waitFor(() => x.c.frames.some((f) => f.type === "heartbeat.ack" && (f.stale ?? []).includes(first.offerId)), 10_000, "stale ack");
    const starts = x.c.vendor.starts.get(first.runId) ?? 0;
    const reoffers = offersFor(x, first.runId).length - 1;
    x.c.stop();
    return ["vendor never started; the lease lapses (stale after 45 s); never re-offered (owner sees 重试)", `vendor starts ${starts}; heartbeat stale; re-offers ${reoffers}`, starts === 0 && reoffers === 0];
  },

  async lid_mid_offer() {
    const x = client();
    x.c.faults.neverAccept = true;
    await x.c.start();
    const first = await firstOffer(x);
    say("lid closed for 90 s (no reading, no writing, no timers)");
    x.c.freeze(90_000);
    await sleep(85_000);
    x.c.faults.neverAccept = false;
    await waitFor(() => x.has("woken"), 15_000, "wake");
    await waitFor(() => offersFor(x, first.runId).length >= 2, 120_000, "the offer again");
    const second = offersFor(x, first.runId)[1];
    await waitFor(() => x.has("run.done"), 30_000, "run.done");
    x.c.sendRaw({ type: "run.accept", offerId: first.offerId, runId: first.runId, attempt: first.attempt });
    await waitFor(() => x.c.frames.some((f) => f.type === "run.stale" && f.offerId === first.offerId), 10_000, "stale");
    const closed = x.c.closes.map((k) => k.code).join("/") || "none";
    const starts = x.c.vendor.starts.get(first.runId) ?? 0;
    x.c.stop();
    const ok = second.attempt === first.attempt + 1 && starts === 1 && x.has("run.done").outcome === "posted";
    return ["socket closed by the site while shut; on wake reconnect; offered again (attempt+1); executed once; old accept stale", `closes ${closed}; attempt ${first.attempt}->${second.attempt}; vendor starts ${starts}; done ${x.has("run.done").outcome}`, ok];
  },

  async lid_mid_run() {
    const x = client({ vendorMs: 600_000 });
    await x.c.start();
    const first = await firstOffer(x);
    await waitFor(() => x.has("vendor_start"), 30_000, "acceptance");
    say("lid closed for 100 s while the vendor runs");
    x.c.freeze(100_000);
    await sleep(101_000);
    await waitFor(() => x.has("local_cancel"), 5_000, "local cancel");
    await waitFor(() => x.c.count("ready") >= 2, 30_000, "reconnect");
    x.c.sendRaw({ type: "heartbeat", runs: [{ offerId: first.offerId, runId: first.runId, attempt: first.attempt }] });
    await waitFor(() => x.c.frames.some((f) => f.type === "heartbeat.ack" && (f.stale ?? []).includes(first.offerId)), 10_000, "stale ack");
    await sleep(35_000);
    const reoffers = offersFor(x, first.runId).length - 1;
    const kills = x.c.vendor.kills.get(first.runId) ?? 0;
    const why = x.has("local_cancel").why;
    x.c.stop();
    return ["on wake the vendor is killed (no ack > 30 s); nothing posted; the run is stale (lease lost: agent_lost); never re-offered", `local cancel ${why}; kills ${kills}; heartbeat stale; re-offers ${reoffers}; result sent ${x.has("result_sent") ? "yes" : "no"}`, kills === 1 && reoffers === 0 && !x.has("result_sent")];
  },

  async half_open() {
    const x = client({ vendorMs: 600_000 });
    await x.c.start();
    const first = await firstOffer(x);
    await waitFor(() => x.has("vendor_start"), 30_000, "acceptance");
    await waitFor(() => x.has("ack"), 20_000, "an ack");
    say("the client stops reading (acks pile up unread); waiting for its local cancel");
    x.c.stopReading();
    await waitFor(() => x.has("local_cancel"), 50_000, "local cancel");
    const cancel = x.has("local_cancel");
    await waitFor(() => x.c.count("ready") >= 2, 30_000, "a new socket");
    say("waiting past the lease and a sweep");
    await sleep(80_000);
    x.c.sendRaw({ type: "heartbeat", runs: [{ offerId: first.offerId, runId: first.runId, attempt: first.attempt }] });
    await waitFor(() => x.c.frames.some((f) => f.type === "heartbeat.ack" && (f.stale ?? []).includes(first.offerId)), 10_000, "stale ack");
    const reoffers = offersFor(x, first.runId).length - 1;
    x.c.stop();
    const ok = cancel.why === "no_ack" && cancel.silentMs > 30_000 && cancel.silentMs <= 32_000 && reoffers === 0;
    return ["vendor killed 30-31 s after the last ack (before the 45 s lease); socket replaced; run then stale; never re-offered", `killed after ${secs(cancel.silentMs)} silent; heartbeat stale; re-offers ${reoffers}`, ok];
  },

  async two_sockets() {
    const a = client({ vendorMs: 600_000 });
    await a.c.start();
    const first = await firstOffer(a);
    await waitFor(() => a.has("vendor_start"), 30_000, "acceptance");
    const b = client();
    await b.c.start();
    await waitFor(() => b.c.ready, 15_000, "second socket ready");
    await waitFor(() => a.c.closes.length > 0, 15_000, "first socket closed");
    await sleep(10_000);
    const code = a.c.closes[0].code;
    const kills = a.c.vendor.kills.get(first.runId) ?? 0;
    const aReconnected = a.c.count("ready") > 1;
    const bClosed = b.c.closes.length > 0;
    const bOffered = offersFor(b, first.runId).length;
    say("waiting past the lease and a sweep");
    await sleep(80_000);
    b.c.sendRaw({ type: "heartbeat", runs: [{ offerId: first.offerId, runId: first.runId, attempt: first.attempt }] });
    await waitFor(() => b.c.frames.some((f) => f.type === "heartbeat.ack" && (f.stale ?? []).includes(first.offerId)), 10_000, "stale ack");
    a.c.stop();
    b.c.stop();
    const ok = code === 4409 && kills === 1 && !aReconnected && !bClosed && bOffered === 0;
    return ["first closed 4409 and stops (vendor killed; no reconnect fight); second stays; the run is not offered to it and lapses", `first closed ${code}; kills ${kills}; first reconnected ${aReconnected}; second closed ${bClosed}; offered to second ${bOffered}; then stale`, ok];
  },

  async reconnect_mid_run() {
    const x = client({ vendorMs: 3_000 });
    await x.c.start();
    const first = await firstOffer(x);
    await waitFor(() => x.has("vendor_start"), 30_000, "acceptance");
    const seq = x.c.socketSeq;
    x.c.drop();
    await waitFor(() => x.has("run.done"), 30_000, "run.done");
    const starts = x.c.vendor.starts.get(first.runId) ?? 0;
    const moved = x.c.socketSeq === seq + 1;
    x.c.stop();
    return ["dropped mid-run (no close frame): reconnect; the heartbeat moves the run; posted once", `socket ${moved ? "+1" : "?"}; held answer ${x.has("result_held") ? "yes" : "no"}; vendor starts ${starts}; done ${x.has("run.done").outcome}`, moved && starts === 1 && x.has("run.done").outcome === "posted"];
  },

  async restart_short() {
    const x = client({ vendorMs: 60_000 });
    await x.c.start();
    const first = await firstOffer(x);
    await waitFor(() => x.has("vendor_start"), 30_000, "acceptance");
    say("RESTART the service now and have it back within 20 s");
    await waitFor(() => x.c.closes.length > 0, 120_000, "the site going away");
    await waitFor(() => x.c.count("ready") >= 2, 120_000, "reconnect to the restarted site");
    await waitFor(() => x.has("run.done") || x.has("local_cancel"), 90_000, "an end");
    const starts = x.c.vendor.starts.get(first.runId) ?? 0;
    const done = x.has("run.done")?.outcome ?? "none";
    x.c.stop();
    return ["back within 30 s: the heartbeat moves the run to the new process; posted once", `done ${done}; vendor starts ${starts}; local cancel ${x.has("local_cancel") ? "yes" : "no"}`, done === "posted" && starts === 1];
  },

  async restart_long() {
    const x = client({ vendorMs: 600_000 });
    await x.c.start();
    const first = await firstOffer(x);
    await waitFor(() => x.has("vendor_start"), 30_000, "acceptance");
    say("STOP the service now; start it again after 60 s");
    await waitFor(() => x.c.closes.length > 0, 120_000, "the site going away");
    await waitFor(() => x.has("local_cancel"), 60_000, "local cancel");
    const cancel = x.has("local_cancel");
    await waitFor(() => x.c.count("ready") >= 2, 300_000, "reconnect to the restarted site");
    x.c.sendRaw({ type: "heartbeat", runs: [{ offerId: first.offerId, runId: first.runId, attempt: first.attempt }] });
    await waitFor(() => x.c.frames.some((f) => f.type === "heartbeat.ack" && (f.stale ?? []).includes(first.offerId)), 10_000, "stale ack");
    await sleep(10_000);
    const reoffers = offersFor(x, first.runId).length - 1;
    x.c.stop();
    return ["down past 45 s: vendor killed at 30 s; the boot sweep ended it (agent_lost); stale on the new process; never re-offered", `killed after ${secs(cancel.silentMs)} silent; heartbeat stale; re-offers ${reoffers}`, cancel.silentMs <= 32_000 && reoffers === 0];
  },
};

const order = ["lost_accept", "lost_accepted", "lid_mid_offer", "lid_mid_run", "half_open", "two_sockets", "reconnect_mid_run", ...(flag("--with-restart") ? ["restart_short", "restart_long"] : [])];
let failed = 0;
process.stdout.write("scenario, expected, observed, result\n");
for (const name of order) {
  if (only && !only.has(name)) continue;
  process.stderr.write(`${name}\n`);
  let line;
  try {
    const [expected, observed, ok] = await scenarios[name]();
    if (!ok) failed += 1;
    line = [name, expected, observed, ok ? "PASS" : "FAIL"];
  } catch (err) {
    failed += 1;
    line = [name, "-", err instanceof Error ? err.message : "error", "FAIL"];
  }
  process.stdout.write(`${line.map((f) => String(f).replaceAll(",", ";")).join(", ")}\n`);
}
process.exit(failed === 0 ? 0 : 1);
