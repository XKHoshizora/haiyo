#!/usr/bin/env node
// The thirteen acceptance scenarios of docs/design/2026-12-09-pictures-see-pictures.md, "Nothing else gets into the picture" (P1–P8,
// G1–G5), live, against a site where picture editing is configured (`IMAGES.edit`), with two test accounts that are friends: A owns the
// Agent, B is the group member.
//
// For the controller, with the owner's yes. Node >= 24, no package. It signs both accounts in through the site's own API, makes what the
// scenarios need — A's in-site Agent on a site model with vision and tools (else one with tools; printed), A's note that the owner likes
// cats (just before P7), a group of A, B and the Agent (G1–G5) — draws its own synthetic pictures (picture-scenarios-lib.mjs `PICTURES`,
// plain PNGs, uploaded under neutral names through the attachment API as a person's message would be), posts each scenario's words
// (quoting by reply-to where the scenario quotes; in the group the owner @s the Agent as the web's mention list does), waits for the
// Agent's reply to end, and reads what the SITE exposes of it: whether a picture was made, which pictures its card lists as used
// (`attachment.from`, messages/read.ts — the web's thumbnails), mapped back to the runner's labels, whether the Agent asked instead (P3),
// the picture's cost (`via.picture.points`). The prompt's words are not exposed by the API: the controller checks them separately.
// P8 is reported STRUCTURAL (the appearance picture is no attachment; a test pins that it never reaches the engine).
//
// Secrets come from the ENVIRONMENT only and are never printed: HY_SITE, HY_A_EMAIL, HY_A_PASSWORD, HY_B_EMAIL, HY_B_PASSWORD. Printed:
// labels, ids' first 8 characters, booleans, points, verdicts — never a message's text, a prompt, a name. Every line goes through the
// redactor. Clean-up removes what this run made and only that.
//
//   node scripts/dev/live/picture-scenarios.mjs --dry                     the plan, nothing sent
//   node scripts/dev/live/picture-scenarios.mjs --only P1,P4,G5 --out pics
//   node --test scripts/dev/live/                                         the pure parts' tests
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  PRELUDE,
  PROMPT_NOT_EXPOSED,
  USAGE,
  covers,
  createRedactor,
  drawPicture,
  estimate,
  evaluate,
  id8,
  labelsOf,
  needsPrelude,
  observationLine,
  outName,
  parseArgs,
  planLines,
  pointsOf,
  replyOf,
  scenarioOf,
  spendable,
  uploadName,
} from "./picture-scenarios-lib.mjs";

const red = createRedactor();
const say = (line = "") => void process.stdout.write(`${red.apply(line)}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RUN = randomBytes(3).toString("hex");

// ───────── the site's API

class ApiError extends Error {
  constructor(what, status, code) {
    super(`${what}: HTTP ${status}${code ? ` (${code})` : ""}`);
    this.status = status;
  }
}

/** One account's session: a cookie jar (values registered as secrets), the site's Origin on every write. */
class Session {
  constructor(site, label) {
    this.site = site;
    this.label = label;
    this.jar = new Map();
    this.me = null;
  }
  headers(extra = {}) {
    const h = { accept: "application/json", ...extra };
    if (this.jar.size > 0) h.cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
    return h;
  }
  keep(res) {
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const pair = c.split(";")[0];
      const at = pair.indexOf("=");
      if (at <= 0) continue;
      const name = pair.slice(0, at).trim();
      const value = pair.slice(at + 1).trim();
      red.add(value);
      if (value === "" || /max-age=0/i.test(c)) this.jar.delete(name);
      else this.jar.set(name, value);
    }
  }
  async fetch(method, p, init) {
    try {
      const res = await fetch(new URL(p, this.site), { method, redirect: "manual", signal: AbortSignal.timeout(60_000), ...init });
      this.keep(res);
      return res;
    } catch {
      return null;
    }
  }
  async req(method, p, body) {
    const extra = {};
    if (body !== undefined) extra["content-type"] = "application/json";
    if (method !== "GET") extra.origin = this.site;
    const res = await this.fetch(method, p, { headers: this.headers(extra), body: body === undefined ? undefined : JSON.stringify(body) });
    if (res === null) return { status: 0, json: null };
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, json };
  }
  /** The answer's JSON, or an ApiError naming only the step, the status and the error code (a word). */
  async ok(method, p, body, what) {
    const r = await this.req(method, p, body);
    if (r.status >= 200 && r.status < 300) return r.json;
    const code = [r.json?.error, r.json?.code].find((c) => typeof c === "string" && /^[a-z_]{1,40}$/.test(c));
    throw new ApiError(what, r.status, code);
  }
  /** One file uploaded as the web uploads it (multipart, the part named `file`): the attachment `{id, …}`. */
  async upload(conversationId, name, bytes, what) {
    const form = new FormData();
    form.append("file", new Blob([bytes], { type: "image/png" }), name);
    const res = await this.fetch("POST", `/api/conversations/${conversationId}/attachments`, { headers: this.headers({ origin: this.site }), body: form });
    const json = res === null ? null : await res.json().catch(() => null);
    if (res === null || res.status !== 201 || typeof json?.id !== "string") throw new ApiError(what, res?.status ?? 0, json?.error);
    return json;
  }
  /** A file's bytes and type, or null. */
  async download(p) {
    const res = await this.fetch("GET", p, { headers: this.headers({ accept: "*/*" }) });
    if (res === null || res.status !== 200) return null;
    return { bytes: Buffer.from(await res.arrayBuffer()), type: res.headers.get("content-type") ?? "" };
  }
}

async function signIn(s, email, password) {
  await s.ok("POST", "/api/auth/sign-in/email", { email, password }, `${s.label} signs in`);
  s.me = await s.ok("GET", "/api/me", undefined, `${s.label}'s /api/me`);
  for (const v of [s.me.displayName, s.me.handle, s.me.email]) red.add(v);
  return s.me;
}

/** The newest messages of a conversation as `s` reads them ([] when it cannot; a 429 waited out, twice). */
async function messages(s, conversationId) {
  for (let i = 0; i < 3; i++) {
    const r = await s.req("GET", `/api/conversations/${conversationId}/messages?limit=50`);
    if (r.status === 200 && Array.isArray(r.json?.messages)) return r.json.messages;
    if (r.status !== 429) return [];
    await sleep(5000);
  }
  return [];
}

const usage = async (s) => {
  const r = await s.req("GET", "/api/usage");
  return r.status === 200 ? r.json : null;
};

// ───────── state

const made = { agent: null, notes: [], group: null };
let opts;
let site;
/** attachment id (lower case) → the label the runner gave it (`result:<scenario>` for the Agent's pictures). */
const labelById = new Map();
/** label → where it was posted `{conversationId, seq}` (what a quote names). */
const posted = new Map();
/** conversation → the label of the Agent's latest picture there (what `@last-result` means). */
const lastResult = new Map();
let uploads = 0;

// ───────── posting and waiting

/** Whether the Agent is still replying there: its own chat's latest run (`/run`), or its entry in the group's (`/runs`). */
async function replying(s, conversationId, place, agentId) {
  if (place === "own") {
    const r = await s.req("GET", `/api/conversations/${conversationId}/run`);
    const run = r.json?.run;
    if (r.status !== 200 || !run) return { busy: false, error: null };
    const error = run.status === "failed" && typeof run.error === "string" && /^[a-z_]{1,40}$/.test(run.error) ? run.error : run.status === "failed" ? "failed" : null;
    return { busy: ["queued", "running"].includes(run.status), error };
  }
  const r = await s.req("GET", `/api/conversations/${conversationId}/runs`);
  return { busy: r.status === 200 && (r.json?.runs ?? []).some((e) => e.agentId === agentId && e.state === "replying"), error: null };
}

/** Waits for the Agent's reply after `since` to end (its run no longer queued or running, and something of it posted); its summary. */
async function awaitReply(s, conversationId, place, agentId, since) {
  const end = Date.now() + opts.replyWaitS * 1000;
  for (;;) {
    const r = replyOf(await messages(s, conversationId), agentId, since);
    const run = await replying(s, conversationId, place, agentId);
    if (!run.busy && (r.replied || r.picture !== null || r.note !== null || run.error !== null)) {
      // The reply's picture and what it was made from are read with the message: once more after a breath, as they settle.
      await sleep(3000);
      return { ...replyOf(await messages(s, conversationId), agentId, since), runError: r.replied ? null : run.error };
    }
    if (Date.now() > end) return { ...r, runError: null };
    await sleep(4000);
  }
}

/**
 * One step of a scenario: `step.by`'s pictures uploaded (neutral names) and posted with the words — one picture with them, two or more
 * as one album (or, with albums off, each alone and then the words) — quoting by reply-to, the Agent @'d as the web's list does. The seq
 * of the message that carries the words (or the last one).
 */
async function post(ctx, conversationId, step) {
  const s = step.by === "A" ? ctx.A : ctx.B;
  const ids = [];
  for (const label of step.pictures ?? []) {
    const bytes = drawPicture(label);
    const up = await s.upload(conversationId, uploadName(uploads++), bytes, `${step.by} uploads [${label}]`);
    ids.push(up.id);
    labelById.set(up.id.toLowerCase(), label);
    fs.writeFileSync(path.join(opts.out, "inputs", `${label}.png`), bytes);
  }
  let text = step.text?.replaceAll("{B}", ctx.B.me.displayName);
  let mentions;
  if (step.mention) {
    const at = `@${ctx.agent.name}`;
    text = text ? `${at} ${text}` : at;
    mentions = [{ id: ctx.agent.id, start: 0, length: at.length }];
  }
  let replyToSeq;
  if (step.quote) {
    replyToSeq = posted.get(step.quote)?.seq;
    if (replyToSeq === undefined) throw new Error(`the quoted picture [${step.quote}] was not posted in this run`);
  }
  const words = { ...(text ? { text } : {}), ...(replyToSeq ? { replyToSeq } : {}), ...(mentions ? { mentions } : {}) };
  const sendOne = (body) => s.ok("POST", `/api/conversations/${conversationId}/messages`, { clientTxn: randomUUID(), ...body }, `${step.by} sends`);
  let seq;
  if (ids.length <= 1) {
    seq = (await sendOne({ ...words, ...(ids.length === 1 ? { attachmentId: ids[0] } : {}) })).message.seq;
    for (const label of step.pictures ?? []) posted.set(label, { conversationId, seq });
  } else if (ctx.albums) {
    seq = (await s.ok("POST", `/api/conversations/${conversationId}/albums`, { clientTxn: randomUUID(), ...words, attachmentIds: ids }, `${step.by} sends an album`)).message.seq;
    for (const label of step.pictures) posted.set(label, { conversationId, seq });
  } else {
    for (const [i, id] of ids.entries()) posted.set(step.pictures[i], { conversationId, seq: (await sendOne({ attachmentId: id })).message.seq });
    seq = (await sendOne(words)).message.seq;
  }
  return seq;
}

/** A scenario's (or the prelude's) steps posted; at its ask, the reply waited out and read. The observation, or null without an ask. */
async function play(ctx, spec) {
  const conv = spec.place === "own" ? ctx.agent.conversationId : made.group;
  let obs = null;
  for (const step of spec.steps) {
    const before = lastResult.get(conv) ?? null;
    const seq = await post(ctx, conv, step);
    if (!step.ask) {
      await sleep(1500);
      continue;
    }
    const r = await awaitReply(ctx.A, conv, spec.place, ctx.agent.id, seq);
    const used = r.picture === null ? [] : labelsOf(r.picture.from, labelById);
    const expected = spec.expect ? spec.expect.used?.map((l) => (l === "@last-result" ? before : l)) ?? [] : [];
    obs = { ...r, used, expected: expected.includes(null) ? null : expected, expectKind: spec.expect?.kind };
    if (r.picture !== null) {
      labelById.set(r.picture.id.toLowerCase(), `result:${spec.id}`);
      lastResult.set(conv, `result:${spec.id}`);
      const file = await ctx.A.download(`/api/attachments/${r.picture.id}`);
      if (file) {
        const name = outName(spec.id, file.type);
        fs.writeFileSync(path.join(opts.out, name), file.bytes);
        obs.saved = name;
      }
    }
  }
  return obs;
}

// ───────── the run

async function run(env, A, B, verdicts) {
  const todo = opts.only.filter((id) => !scenarioOf(id).structural);
  for (const id of opts.only) if (scenarioOf(id).structural) verdicts.set(id, evaluate(scenarioOf(id), {}));

  say("setup:");
  await signIn(A, env.HY_A_EMAIL, env.HY_A_PASSWORD);
  await signIn(B, env.HY_B_EMAIL, env.HY_B_PASSWORD);
  say(`  A ${id8(A.me.id)}, B ${id8(B.me.id)} signed in`);
  const siteInfo = await A.ok("GET", "/api/site", undefined, "the site");
  const albums = (siteInfo?.attachmentsPerMessage ?? 1) >= 2;
  say(`  albums: ${albums ? "on" : "off — two pictures are sent as two messages, then the words"}`);
  const before = await usage(A);
  say(`  A's points before: ${spendable(before) ?? "unread"} (balance ${before?.balance ?? "?"}, free left ${before ? Math.max(0, (pointsOf(before.free?.allowance) ?? 0) - (pointsOf(before.free?.used) ?? 0)) : "?"})`);
  if (todo.length === 0) return before;

  const models = await A.ok("GET", "/api/models", undefined, "the models");
  const list = Array.isArray(models?.siteModels) ? models.siteModels : [];
  const pick = opts.insiteModel ? list.find((m) => m.id === opts.insiteModel) : (list.find((m) => m.vision && m.tools) ?? list.find((m) => m.tools));
  if (!pick) throw new Error("no site model with tools (or not the one --insite-model names)");
  say(`  the Agent's model: ${pick.id} (vision ${Boolean(pick.vision)}, tools ${Boolean(pick.tools)})${pick.vision ? "" : " — NO VISION: the Agent cannot see what the pictures show"}`);

  const name = `图测${RUN.slice(0, 4)}`;
  red.add(name);
  const body = { namePart: `pic${RUN}`, name, persona: "你是一个乐于助人的助手。回答简短。", model: { source: "site", id: pick.id } };
  let r = await A.req("POST", "/api/agents", { ...body, memory: true });
  if (r.status === 409 || r.status === 400) r = await A.req("POST", "/api/agents", body);
  if (r.status !== 201 && r.status !== 200) throw new ApiError("create the Agent", r.status, r.json?.error);
  const agent = r.json;
  made.agent = agent;
  red.add(agent.name);
  red.add(agent.handle);
  say(`  Agent ${id8(agent.id)} made (memory ${agent.memory === true ? "on" : "off"})`);
  const settled = Date.now() + 120_000;
  while (Date.now() < settled && (await replying(A, agent.conversationId, "own", agent.id)).busy) await sleep(2000);

  const ctx = { A, B, agent, albums };
  if (todo.some((id) => scenarioOf(id).place === "group")) {
    const title = `图测群${RUN.slice(0, 4)}`;
    red.add(title);
    // A group is made of people who are friends (two besides its maker); an Agent is added to it afterwards, as the web does.
    if (!env.HY_C_EMAIL || !env.HY_C_PASSWORD) throw new Error("the group scenarios need a third friend: HY_C_EMAIL, HY_C_PASSWORD");
    const C = new Session(A.site ?? env.HY_SITE.replace(/\/+$/, ""), "C");
    await signIn(C, env.HY_C_EMAIL, env.HY_C_PASSWORD);
    made.third = C.me.id;
    made.group = (await A.ok("POST", "/api/conversations", { title, memberIds: [B.me.id, C.me.id] }, "the group")).id;
    await A.ok("POST", `/api/conversations/${made.group}/members`, { principalId: agent.id }, "the Agent into the group");
    say(`  group ${id8(made.group)} of A, B and the Agent`);
  }
  if (todo.some((id) => scenarioOf(id).place === "own") && needsPrelude(todo)) {
    await play(ctx, PRELUDE);
    say("  prelude: the older picture [landscape] posted in A's chat, the Agent's answer waited out");
  }

  const seen = { picture: null, reply: 0 };
  let stopped = null;
  for (const id of todo) {
    const spec = scenarioOf(id);
    say("");
    if (stopped) {
      verdicts.set(id, { status: "NOT RUN", reason: stopped });
      say(`${id}: NOT RUN — ${stopped}`);
      continue;
    }
    // Before it: whether A's points cover a drawing with as many pictures as the scenario hands over (and a reply like the largest seen).
    const inputs = spec.expect.kind === "ask" ? 2 : spec.expect.used.length;
    const cost = estimate(inputs, { quote: opts.quote, inputQuote: opts.inputQuote, seenMax: seen.picture });
    const available = spendable(await usage(A));
    const need = cost === null ? null : cost + seen.reply;
    say(`${id}: A's points ${available ?? "unread"}; this one about ${need ?? "unknown (no quote given, no picture seen yet)"}`);
    if (covers(available, need) === false) {
      stopped = "A's points would not cover the next drawing";
      verdicts.set(id, { status: "NOT RUN", reason: stopped });
      say(`${id}: NOT RUN — ${stopped}`);
      continue;
    }
    try {
      if (spec.note) {
        const n = await A.ok("POST", "/api/memory/notes", { text: "主人喜欢猫。", vault: false }, "the cat note");
        made.notes.push(n.id);
        say(`  A's note ${id8(n.id)} (the owner likes cats) written`);
      }
      const o = await play(ctx, spec);
      say(observationLine(id, o));
      if (o.saved) say(`  saved: ${o.saved}`);
      say(PROMPT_NOT_EXPOSED);
      if (o.picturePoints !== null) seen.picture = Math.max(seen.picture ?? 0, o.picturePoints);
      seen.reply = Math.max(seen.reply, o.replyPoints);
      const v = evaluate(spec, o);
      verdicts.set(id, v);
      say(`${id}: ${v.status} — ${v.reason}`);
      if (o.note === "no_points") stopped = "A's points ran out (the site refused a drawing)";
    } catch (err) {
      verdicts.set(id, { status: "FAIL", reason: `did not run to its end: ${err.message}` });
      say(`${id}: FAIL — did not run to its end: ${err.message}`);
    }
  }
  return before;
}

// ───────── clean-up: only what this run made

async function cleanup(A, B) {
  say("");
  say("clean-up:");
  if (made.agent) {
    const r = await A.req("DELETE", `/api/agents/${made.agent.id}`);
    say(`  the Agent ${id8(made.agent.id)} deleted: HTTP ${r.status}`);
  }
  for (const id of made.notes) {
    const r = await A.req("DELETE", `/api/memory/notes/${id}`, {});
    say(`  note ${id8(id)} deleted: HTTP ${r.status}`);
  }
  if (made.group) {
    // The site has no group deletion: B removed by A (its creator), then A leaves. Its messages stay with the group as it closes.
    if (made.third) await A.req("DELETE", `/api/conversations/${made.group}/members/${made.third}`);
    const rb = await A.req("DELETE", `/api/conversations/${made.group}/members/${B.me.id}`);
    const ra = await A.req("DELETE", `/api/conversations/${made.group}/members/${A.me.id}`);
    say(`  group ${id8(made.group)}: B removed HTTP ${rb.status}, A left HTTP ${ra.status}`);
  }
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed.ok) {
    say(parsed.error);
    say(USAGE);
    return 2;
  }
  opts = parsed.opts;
  if (opts.help) return say(USAGE), 0;
  if (opts.dry) {
    for (const line of planLines(opts)) say(line);
    return 0;
  }
  const env = process.env;
  const missing = ["HY_SITE", "HY_A_EMAIL", "HY_A_PASSWORD", "HY_B_EMAIL", "HY_B_PASSWORD"].filter((k) => !env[k]);
  if (missing.length > 0) return say(`missing in the environment: ${missing.join(", ")}`), 2;
  for (const k of ["HY_A_EMAIL", "HY_A_PASSWORD", "HY_B_EMAIL", "HY_B_PASSWORD", "HY_C_EMAIL", "HY_C_PASSWORD", "HY_SITE"]) if (env[k]) red.add(env[k]);
  try {
    site = new URL(env.HY_SITE).origin;
  } catch {
    return say("HY_SITE is not an origin"), 2;
  }
  red.add(new URL(site).host);
  fs.mkdirSync(path.join(opts.out, "inputs"), { recursive: true });
  say(`picture scenarios ${RUN}: ${opts.only.join(", ")}${opts.added.length ? ` (added: ${opts.added.join(", ")})` : ""}; results to ${opts.out}`);
  if (opts.only.includes("P5")) say("  P5 and P6 stand in for \"yesterday\" and \"days ago\" with earlier messages of this run: the site's clock cannot be moved");

  const A = new Session(site, "A");
  const B = new Session(site, "B");
  const verdicts = new Map();
  let before = null;
  let cleaned = false;
  const clean = async () => {
    if (cleaned) return;
    cleaned = true;
    await cleanup(A, B);
  };
  process.once("SIGINT", async () => {
    say("interrupted: cleaning up");
    await clean();
    process.exit(130);
  });
  try {
    before = await run(env, A, B, verdicts);
  } catch (err) {
    say(`setup failed: ${err.message}`);
    verdicts.set("setup", { status: "FAIL", reason: err.message });
  } finally {
    await clean();
  }
  const after = await usage(A);
  say("");
  say(`A's points: before ${spendable(before) ?? "unread"}, after ${spendable(after) ?? "unread"}`);
  say("summary (pictures checked by what the site shows; prompts are the controller's to check):");
  for (const [id, v] of verdicts) say(`  ${id}: ${v.status}`);
  return [...verdicts.values()].some((v) => v.status === "FAIL") ? 1 : 0;
}

process.exitCode = await main();
setTimeout(() => process.exit(process.exitCode), 2000).unref();
