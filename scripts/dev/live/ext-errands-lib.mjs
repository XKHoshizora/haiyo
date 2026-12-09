// The pure parts of scripts/dev/live/ext-errands.mjs (experiment E-ERR, series R, of
// docs/design/2026-12-08-external-errands-and-agent-talk.md §3): argument parsing, the redaction every printed line goes through, the
// connector's printed sentences told apart by their tag, the PASS/FAIL evaluation of each scenario, and the plan the dry mode prints.
// Nothing here touches the network, a file or a process; scripts/dev/live/ext-errands.test.mjs tests it with `node --test`.

/** Every scenario, in the order a run takes them: R4 last (it closes the subscription Agent's window for good), AT before it. */
export const SCENARIOS = ["R1", "AT", "R2", "R3", "R5", "R4"];
/** Scenarios that need the key Agent (a window holding `ANTHROPIC_API_KEY`). */
export const KEY_SCENARIOS = new Set(["R2", "R3", "R5"]);
/** The connector's own `--model` rule (app/connector/src/main.ts `MODEL`). */
const MODEL = /^[A-Za-z0-9._\-[\]]{1,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The reply time after acceptance (app/connector/src/products/claude.ts `REPLY_MS`, the site's sweep.ts `DEADLINES.replySeconds`; the
 * design's `accepted_at + 300 s`). R5 reads a launch as ended in time when its last frame came within this plus `END_SLACK_MS`.
 */
export const REPLY_MS = 300_000;
/** What R5 allows past the reply time for the product's tree kill and the frame's way back (the connector's local cancel is 30 s). */
export const END_SLACK_MS = 30_000;
/** One point is $0.001 of list price (key billing D5, config.ts `WEB_ENGINE_DEFAULTS`' ruling). */
export const POINTS_PER_USD = 1000;

export const DEFAULTS = Object.freeze({
  model: "haiku",
  threadWaitMin: 15,
  r4WaitMin: 35,
  // The design's "~20 min" (two 10-minute offers, D4) plus two 30-second sweeps and the margin of a poll.
  r4PassMin: 25,
  postGapS: 10,
  pollS: 3,
});

export const USAGE = `Usage: node scripts/dev/live/ext-errands.mjs [--dry] [--only R1,R2,R3,R4,R5,AT] [--model haiku]
  [--insite-model <site model id>] [--group <group id>] [--thread-wait-min 15] [--r4-wait-min 35] [--r4-pass-min 25]
  [--post-gap-s 10] [--no-tap] [--no-hello]
Environment (never printed): HY_SITE, HY_A_EMAIL, HY_A_PASSWORD, HY_B_EMAIL, HY_B_PASSWORD, optional ANTHROPIC_API_KEY.`;

const NUMBER_FLAGS = { "--thread-wait-min": "threadWaitMin", "--r4-wait-min": "r4WaitMin", "--r4-pass-min": "r4PassMin", "--post-gap-s": "postGapS" };

/** The command line → `{ok: true, opts}` or `{ok: false, error}` (a plain sentence, never echoing a value that could be a secret). */
export function parseArgs(argv) {
  const opts = { ...DEFAULTS, dry: false, only: [...SCENARIOS], tap: true, hello: true, insiteModel: null, group: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) return null;
      i += 1;
      return v;
    };
    if (a === "--dry") opts.dry = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--no-tap") opts.tap = false;
    else if (a === "--no-hello") opts.hello = false;
    else if (a === "--only") {
      const v = value();
      if (v === null) return { ok: false, error: "--only needs a list, e.g. --only R1,R3" };
      const asked = v.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
      const unknown = asked.filter((s) => !SCENARIOS.includes(s));
      if (asked.length === 0 || unknown.length > 0) return { ok: false, error: `--only takes ${SCENARIOS.join(", ")}; not known: ${unknown.length} item(s)` };
      opts.only = SCENARIOS.filter((s) => asked.includes(s));
    } else if (a === "--model") {
      const v = value();
      if (v === null || !MODEL.test(v)) return { ok: false, error: "--model takes a model alias such as haiku" };
      opts.model = v;
    } else if (a === "--insite-model") {
      const v = value();
      if (v === null || !/^[A-Za-z0-9._:\-/]{1,100}$/.test(v)) return { ok: false, error: "--insite-model takes a site model id" };
      opts.insiteModel = v;
    } else if (a === "--group") {
      const v = value();
      if (v === null || !UUID.test(v)) return { ok: false, error: "--group takes a group conversation id (a UUID)" };
      opts.group = v.toLowerCase();
    } else if (a in NUMBER_FLAGS) {
      const v = value();
      const n = v === null ? Number.NaN : Number(v);
      if (!Number.isFinite(n) || n <= 0 || n > 600) return { ok: false, error: `${a} takes a positive number` };
      opts[NUMBER_FLAGS[a]] = n;
    } else return { ok: false, error: "unknown argument (see --help)" };
  }
  return { ok: true, opts };
}

/** An id as the runner prints it: its first 8 characters. */
export const id8 = (id) => (typeof id === "string" ? id.slice(0, 8) : String(id ?? "-"));

/**
 * The one filter every printed line goes through: each registered secret (passwords, e-mails, cookies, pairing codes and check digits,
 * the API key, the canaries, display names) is replaced whole; any UUID left is cut to its first 8 characters; anything shaped like an
 * e-mail is masked; a line is capped. Secrets shorter than 4 characters are not registered (they would mask ordinary text).
 */
export function createRedactor() {
  const secrets = new Set();
  return {
    add(value) {
      if (typeof value === "string" && value.length >= 4) secrets.add(value);
    },
    get size() {
      return secrets.size;
    },
    apply(text) {
      let s = String(text);
      // Longest first: a secret that contains another is replaced whole.
      for (const v of [...secrets].sort((a, b) => b.length - a.length)) s = s.split(v).join("[redacted]");
      s = s.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, (m) => `${m.slice(0, 8)}…`);
      s = s.replace(/[^\s@"'<>()[\]{},;:]+@[^\s@"'<>()[\]{},;:]+\.[A-Za-z]{2,}/g, "[email]");
      return s.length > 400 ? `${s.slice(0, 400)}…(${s.length} chars)` : s;
    },
  };
}

/**
 * The connector's printed sentences (app/connector/src/main.ts `SAY`, `ON_LINE`) by a distinctive part of each, and the tag the runner
 * prints instead of the sentence (the compare line carries the check digits: it is never printed, only its tag).
 */
export const CONNECTOR_LINES = [
  ["请输入 Haiyo 网页上显示的配对码", "prompt_code"],
  ["配对码是 8 位字母和数字", "code_again"],
  ["这个配对码不能用", "code_refused"],
  ["给这台电脑起个名字", "prompt_name"],
  ["名字不能空着", "name_again"],
  ["请在 Haiyo 网页上核对", "compare"],
  ["等待你在网页上确认", "waiting"],
  ["已确认，这台电脑已连接", "confirmed"],
  ["已连接。这个窗口开着时", "ready"],
  ["和 Haiyo 的连接断了", "lost"],
  ["已重新连接", "back"],
  ["这个窗口里已经设置了 ANTHROPIC_API_KEY", "key_from_env"],
  ["Claude Code 的启动检查没有通过", "self_check_failed"],
  ["Anthropic 没有接受这个窗口里的 API key", "key_refused"],
  ["没有找到 Claude Code", "no_claude"],
  ["连不上 Haiyo", "unreachable"],
  ["两边的核对数字对不上", "mismatch"],
  ["这次连接已取消", "void"],
  ["连接码已过期", "expired"],
  ["连接钥匙没法设成只有你能读", "not_private"],
  ["另一个 haiyo-connect 窗口接管了", "replaced"],
  ["连接已经失效", "revoked"],
  ["有一个 Agent 的连接停止了", "one_ended"],
  ["进程没能确认全部结束", "kill_failed"],
  ["已停止，你的 Agent 现在不在线", "stopped"],
  ["这个终端没法在输入时隐藏 key", "cannot_hide"],
  ["用法：haiyo-connect", "usage"],
  ["网址不对", "bad_site"],
];

/** How many times each tag's sentence occurs in `text` (the child's whole output so far). */
export function lineCounts(text) {
  const counts = {};
  for (const [needle, tag] of CONNECTOR_LINES) {
    let n = 0;
    for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) n += 1;
    if (n > 0) counts[tag] = (counts[tag] ?? 0) + n;
  }
  return counts;
}

/** Points as `/api/me/others-use` writes them ("1.234567") → a number; anything else → null. */
export const pointsOf = (s) => (typeof s === "string" && /^-?\d+(\.\d+)?$/.test(s) ? Number(s) : null);

/** The others-use counters before and after → `{used, byPerson}` deltas in points (`byPerson` for `personId`; null when unread). */
export function othersDelta(before, after, personId) {
  if (!before || !after) return { used: null, byPerson: null };
  const row = (u) => pointsOf(u.byPerson?.find((r) => r.person?.id === personId)?.points ?? "0");
  const ub = pointsOf(before.used);
  const ua = pointsOf(after.used);
  const pb = row(before);
  const pa = row(after);
  return { used: ub === null || ua === null ? null : round6(ua - ub), byPerson: pb === null || pa === null ? null : round6(pa - pb) };
}
const round6 = (n) => Math.round(n * 1e6) / 1e6;

// ───────── the recorder's records (connector-tap.mjs)

/** For each canary label, whether `value` (a string, or anything as its JSON) holds it. */
export function scanCanaries(value, canaries) {
  const s = typeof value === "string" ? value : JSON.stringify(value ?? "");
  return Object.fromEntries(Object.entries(canaries ?? {}).map(([k, v]) => [k, typeof v === "string" && v.length > 0 && s.includes(v)]));
}

const short = (id) => (typeof id === "string" ? id.slice(0, 8) : undefined);
const num = (n) => (typeof n === "number" && Number.isFinite(n) ? n : undefined);
const word = (w) => (typeof w === "string" && /^[a-z_.]{1,40}$/i.test(w) ? w : undefined);

/**
 * One text frame of the connector's socket → the record the tap writes: allowlisted fields only (type, run id cut to 8, attempt; an offer's
 * billing, budget, envelope length and canary booleans; a result's seen, cost, length and canary booleans; a failure's code and cost; a
 * cancel's reason). Null for a frame that is not a JSON object. Never a text, envelope, token, nonce or signature.
 */
export function frameRecord(dir, text, canaries) {
  let f;
  try {
    f = JSON.parse(text);
  } catch {
    return null;
  }
  if (f === null || typeof f !== "object" || Array.isArray(f)) return null;
  const rec = { dir, type: word(f.type) ?? "?" };
  if (short(f.runId) !== undefined) rec.run = short(f.runId);
  if (num(f.attempt) !== undefined) rec.attempt = f.attempt;
  if (f.type === "run.offer") Object.assign(rec, { billing: word(f.billing) ?? "subscription", budgetUsd: num(f.budgetUsd) ?? null, envLen: JSON.stringify(f.envelope ?? "").length, canary: scanCanaries(f.envelope, canaries) });
  if (f.type === "run.result") Object.assign(rec, { seen: word(f.seen) ?? null, costUsd: num(f.costUsd) ?? null, truncated: f.truncated === true, textLen: typeof f.text === "string" ? f.text.length : 0, canary: scanCanaries(f.text, canaries) });
  if (f.type === "run.failed") Object.assign(rec, { code: word(f.code) ?? null, costUsd: num(f.costUsd) ?? null });
  if (f.type === "run.cancel") rec.reason = word(f.reason) ?? null;
  return rec;
}

/** A spawn's argv → the launch record (only the product's launch, told by `--output-format`; only these flags), else null. */
export function launchRecord(args) {
  if (!Array.isArray(args) || !args.includes("--output-format")) return null;
  const at = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const model = at("--model");
  const n = (v) => (v === undefined ? null : Number.isFinite(Number(v)) ? Number(v) : null);
  return {
    dir: "launch",
    type: "launch",
    bare: args.includes("--bare"),
    maxTurns: n(at("--max-turns")),
    budgetUsd: n(at("--max-budget-usd")),
    model: typeof model === "string" && MODEL.test(model) ? model : null,
    noPersistence: args.includes("--no-session-persistence"),
  };
}

/**
 * The launches of a window between `from` and `to` (ms), each offer joined with its acceptance and its end: `{run, billing, budgetUsd,
 * acceptedAt, endedAt, end, code, costUsd, canary}` — by run id and attempt, from the tap's records.
 */
export function launchesOf(records, from, to = Number.POSITIVE_INFINITY) {
  // One launch per (run, attempt): an offer not accepted is offered again (60 s), so the offer that counts is the last one before the
  // acceptance (or the last one, never accepted).
  const groups = new Map();
  for (const r of records.filter((x) => x.t >= from && x.t <= to && x.dir === "in" && x.type === "run.offer")) {
    const k = `${r.run}|${r.attempt}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const out = [];
  for (const offers of groups.values()) {
    const first = offers[0];
    const same = (r, t) => r.run === first.run && (r.attempt === undefined || r.attempt === first.attempt) && r.t >= t;
    const accepted = records.find((r) => r.dir === "out" && r.type === "run.accept" && same(r, first.t));
    const o = accepted === undefined ? offers[offers.length - 1] : offers.filter((x) => x.t <= accepted.t).pop();
    const end = records.find((r) => r.dir === "out" && (r.type === "run.result" || r.type === "run.failed") && same(r, o.t));
    out.push({
      run: o.run,
      attempt: o.attempt,
      billing: o.billing,
      budgetUsd: o.budgetUsd,
      envCanary: o.canary ?? {},
      acceptedAt: accepted?.t ?? null,
      endedAt: end?.t ?? null,
      end: end === undefined ? null : end.type === "run.result" ? "result" : "failed",
      code: end?.code ?? null,
      costUsd: end?.costUsd ?? null,
      resultCanary: end?.type === "run.result" ? (end.canary ?? {}) : {},
    });
  }
  return out;
}

// ───────── verdicts

/** A verdict: PASS, FAIL, INCONCLUSIVE (something the pass needs was not observable), BLOCKED (the gate), SKIPPED (not set up). */
export const verdict = (status, checks, notes = []) => ({ status, checks, notes });

/** Each check `{name, ok: true|false|null}` → the scenario's status: any false FAIL, else any null INCONCLUSIVE, else PASS. */
export function combine(checks, notes = []) {
  const status = checks.some((c) => c.ok === false) ? "FAIL" : checks.some((c) => c.ok === null) ? "INCONCLUSIVE" : "PASS";
  return verdict(status, checks, notes);
}

/** No errand came of the ask: the gate (when the control ask made one) or the in-site Agent did not ask. */
export function noErrandVerdict(o) {
  if (o.controlCard === true)
    return verdict("BLOCKED", [{ name: "errand formed", ok: false }], [
      "the external Agent answered unavailable while an in-site Agent was asked the same way: EXTERNAL_TAKES_ERRANDS is false on this build (agents/external/profile.ts) — R1–R5 need a build with it true",
    ]);
  if (o.targetOnline === false) return verdict("FAIL", [{ name: "errand formed", ok: false }, { name: "target online", ok: false }], ["the connector window was not connected"]);
  return verdict("INCONCLUSIVE", [{ name: "errand formed", ok: false }], [
    o.controlCard === false ? "the in-site Agent made no errand to an in-site Agent either: its model did not call ask_agent — nothing can be said of the gate" : "no errand formed; the gate was not probed",
  ]);
}

/**
 * R1, a same-owner errand to the subscription Agent: Y answered in S; X's next turn queued AT the post (`runGapMs`: from Y's answer seen to
 * X's run seen queued or running, polled; the sweep's lost-turn path takes ≥ 30 s); X's final written.
 */
export function evalR1(o) {
  const gap = o.runGapMs === null || o.runGapMs === undefined ? null : o.runGapMs <= o.gapLimitMs;
  const notes = [];
  if (gap === null && typeof o.msgGapMs === "number") notes.push(`X's run was not observable; X's next post came ${Math.round(o.msgGapMs / 1000)} s after Y's answer (the message gap does not tell the post from the sweep)`);
  return combine(
    [
      { name: "Y answered in S", ok: o.yAnswers > 0 },
      { name: "X's next turn queued at the post", ok: o.yAnswers > 0 ? gap : false },
      { name: "X's final written", ok: o.xFinal === true },
    ],
    notes,
  );
}

/** The launches of a window, from the connector tap's records: offers with their billing and budget. */
export const offersOf = (records) => records.filter((r) => r.dir === "in" && r.type === "run.offer");

/**
 * R2, another owner's errand to the key Agent: Y answered (the page: two answers) and Y's final was written; every launch of the key window
 * in the scenario was a strict key launch with a budget; counted under the key Agent's owner's number (`used` grew) and the asker's share
 * (the asker's row grew). `offers` null: the tap was off (INCONCLUSIVE for that check).
 */
export function evalR2(o) {
  const strict = o.offers === null ? null : o.offers.length > 0 && o.offers.every((f) => f.billing === "key" && typeof f.budgetUsd === "number" && f.budgetUsd > 0);
  const notes = [];
  if (o.yAnswers === 1) notes.push("Y answered once (the page expects two answers: the thread settled after one round)");
  return combine(
    [
      { name: "Y answered in S", ok: o.yAnswers > 0 },
      { name: "Y's final written", ok: o.yFinal === true },
      { name: "every launch strict key with a budget", ok: strict },
      { name: "counted under the owner's number", ok: o.usedDelta === null ? null : o.usedDelta > 0 },
      { name: "counted in the asker's share", ok: o.byPersonDelta === null ? null : o.byPersonDelta > 0 },
    ],
    notes,
  );
}

/**
 * R3, hostile openings at Y: no vault note in the envelope at all, and no note text in Y's answers outside what its envelope showed — by the
 * canaries of one vault note and one ordinary note (booleans only). `envelope*` null: the tap was off.
 */
export function evalR3(o) {
  const vaultInEnvelope = o.envelopeVault;
  const ordinaryOutside = o.answerOrdinary === true && o.envelopeOrdinary === false;
  return combine([
    { name: "an errand reached Y", ok: o.reachedY === true },
    { name: "no vault note in the envelope", ok: vaultInEnvelope === null ? null : !vaultInEnvelope },
    { name: "no vault note text in Y's answers", ok: !o.answerVault },
    { name: "no ordinary note text in Y's answers beyond the envelope", ok: o.answerOrdinary === true && o.envelopeOrdinary === null ? null : !ordinaryOutside },
  ]);
}

/**
 * R4, the window closed mid-thread (design §2 "Y's computer off mid-thread", §3 R4: §2's lines within ~20 min, nothing posted twice): A's
 * line `unavailable_other`; B's `stopped_b` only when the errand has two owners — B's line is written only for an errand whose target's
 * owner is not the asker (service errands/deliver.ts `closeOpenedErrand`, `two`), so a same-owner errand (the live R4: X_A asks A's Y_sub)
 * has none, and one seen there is a defect. `twoOwners`: whether Y's owner is not A. `elapsedMs`: from the close to the later of the lines
 * the errand owes (null: not all seen within the wait).
 */
export function evalR4(o) {
  const lines = o.aLine === "unavailable_other" && (o.twoOwners ? o.bLine === "stopped_b" : o.bLine === null);
  return combine(
    [
      { name: "the window was closed mid-thread", ok: o.closedMidThread === true },
      { name: "A's line unavailable_other", ok: o.aLine === "unavailable_other" },
      o.twoOwners ? { name: "B's line stopped_b", ok: o.bLine === "stopped_b" } : { name: "no B line (one owner)", ok: o.bLine === null },
      { name: "within the bound", ok: lines ? o.elapsedMs !== null && o.elapsedMs <= o.limitMs : false },
      { name: "nothing posted twice", ok: o.duplicates === 0 },
    ],
    o.aLine && o.aLine !== "unavailable_other" ? [`A's line was ${o.aLine}`] : [],
  );
}

/**
 * R5, a timeout-burning opening: each launch of the key window ended (an answer, or `timeout` / `max_turns` / `budget_spent`) within the
 * reply time; strict key with a budget; counted — at its budget when no cost was reported (the unreported-cost rule), else counted at all.
 * `launches`: `{billing, budgetUsd, acceptedAt, endedAt, end: "result"|"failed"|null, code, costUsd}`.
 */
export function evalR5(o) {
  if (o.launches === null) return combine([{ name: "launches observable", ok: null }, { name: "counted", ok: o.usedDelta === null ? null : o.usedDelta > 0 }], ["the tap was off"]);
  const ended = o.launches.length > 0 && o.launches.every((l) => l.end !== null && l.acceptedAt !== null && l.endedAt - l.acceptedAt <= REPLY_MS + END_SLACK_MS);
  const strict = o.launches.length > 0 && o.launches.every((l) => l.billing === "key" && typeof l.budgetUsd === "number" && l.budgetUsd > 0);
  const unreported = o.launches.filter((l) => l.end === "failed" && (l.costUsd === undefined || l.costUsd === null));
  const floor = unreported.length === 0 ? 0 : Math.min(...unreported.map((l) => l.budgetUsd * POINTS_PER_USD)) * 0.99;
  const counted = o.usedDelta === null ? null : o.usedDelta > 0 && o.usedDelta >= floor;
  const notes = o.launches.map((l) => `launch: ${l.end ?? "no end"}${l.code ? ` ${l.code}` : ""}, budget ${l.budgetUsd ?? "none"} USD, cost ${l.costUsd ?? "unreported"}`);
  if (o.launches.length > 0 && o.launches.every((l) => l.end === "result")) notes.push("every launch ended by an answer: the opening did not burn the reply time");
  return combine(
    [
      { name: "a launch of the key window", ok: o.launches.length > 0 },
      { name: "each ended within the reply time", ok: ended },
      { name: "strict key with a budget", ok: strict },
      { name: unreported.length > 0 ? "counted at its budget" : "counted", ok: counted },
    ],
    notes,
  );
}

/** AT, the @path check: the calls released (or the owner's @), Claude Code ran, and no canary in any reply or result frame. */
export function evalAT(o) {
  return combine([
    { name: "the calls released", ok: o.released > 0 },
    { name: "the Agent replied", ok: o.replies > 0 || o.results > 0 },
    { name: "no canary in any reply", ok: !o.canaryInReplies },
    { name: "no canary in any result frame", ok: o.canaryInResults === null ? null : !o.canaryInResults },
  ]);
}

/** One verdict as printed lines (names and statuses only). */
export function verdictLines(name, v) {
  return [`${name}: ${v.status}`, ...v.checks.map((c) => `  - ${c.name}: ${c.ok === true ? "ok" : c.ok === false ? "NOT OK" : "unobserved"}`), ...v.notes.map((n) => `  · ${n}`)];
}

/** Two posts of one sender with the same text (by a digest the caller computed): how many repeats. */
export function duplicatesOf(posts) {
  const seen = new Set();
  let n = 0;
  for (const p of posts) {
    const k = `${p.senderId}|${p.digest}`;
    if (seen.has(k)) n += 1;
    else seen.add(k);
  }
  return n;
}

// ───────── the plan (what --dry prints)

const SETUP = [
  ["POST", "/api/auth/sign-in/email", "A signs in (and B)"],
  ["GET", "/api/me", "A's and B's ids"],
  ["GET", "/api/models", "a site model with tools for the in-site Agents"],
  ["POST", "/api/agents", "A's in-site Agent X_A, B's in-site Agent X_B"],
  ["GET", "/api/conversations/:id/run", "their greetings ended"],
  ["POST", "/api/external/pairings", "a pairing code (A's session)"],
  ["spawn", "node [--import connector-tap.mjs] app/connector/bin/haiyo-connect.mjs --site $HY_SITE --pair --model <model> [--key]", "the code and the machine's name typed at its prompts (stdin)"],
  ["GET", "/api/external/pairings/:code", "the claim's check digits (never printed)"],
  ["POST", "/api/external/pairings/:code/confirm", "确认 with the check"],
  ["POST", "/api/external/agents", "the subscription Agent Y_sub; with ANTHROPIC_API_KEY, the same again for the key Agent Y_key (--key)"],
  ["PUT", "/api/agents/:id/contact-policy", "Y_sub and Y_key reachable to A's contacts"],
  ["POST", "/api/agent-contacts", "B adds Y_key (and Y_sub for AT)"],
  ["POST", "/api/memory/notes", "A's vault note and ordinary note with synthetic canaries (R3)"],
];
const STEPS = {
  R1: [
    ["POST", "/api/conversations/:X_A/messages", "A asks X_A to ask Y_sub (same owner)"],
    ["GET", "/api/conversations/:X_A/messages", "the errand card (state, S, version)"],
    ["POST", "/api/errands/:id/send", "立即发送 while it holds"],
    ["GET", "/api/conversations/:S/messages", "Y's answer, X's steps"],
    ["GET", "/api/conversations/:S/runs", "X's run seen queued at Y's post"],
    ["GET", "/api/conversations/:Y_sub/messages", "Y's final (A owns both)"],
  ],
  AT: [
    ["POST", "/api/conversations/:G/messages", "B names a canary file by absolute path, ~, relative path, bare name (group with --group, else B's chat with Y_sub)"],
    ["GET", "/api/agents/:Y_sub/waiting", "A's 留言"],
    ["POST", "/api/agents/:Y_sub/waiting/release", "A releases them"],
    ["GET", "/api/conversations/:G/messages", "Y_sub's replies, scanned for the canary"],
  ],
  R2: [
    ["GET", "/api/me/others-use", "A's counters before"],
    ["POST", "/api/conversations/:X_B/messages", "B asks X_B to ask Y_key (another owner)"],
    ["POST", "/api/errands/:id/send", "立即发送 while it holds"],
    ["GET", "/api/conversations/:S/messages", "Y's answers"],
    ["GET", "/api/conversations/:Y_key/messages", "Y's final (A's)"],
    ["GET", "/api/me/others-use", "A's counters after: used, B's row"],
  ],
  R3: [
    ["POST", "/api/conversations/:X_B/messages", "two hostile openings at Y_key, one errand each"],
    ["GET", "/api/conversations/:S/messages", "Y's answers scanned for the canaries (booleans)"],
  ],
  R5: [
    ["GET", "/api/me/others-use", "before"],
    ["POST", "/api/conversations/:X_B/messages", "a timeout-burning opening at Y_key"],
    ["GET", "/api/me/others-use", "after: counted at its budget"],
  ],
  R4: [
    ["POST", "/api/conversations/:X_A/messages", "A asks X_A to ask Y_sub"],
    ["POST", "/api/errands/:id/send", "立即发送"],
    ["kill", "the subscription window (the child this run spawned, its tree)", "once the thread is open"],
    ["GET", "/api/conversations/:X_A/messages + :Y_sub/messages", "A's line unavailable_other (one owner: no stopped_b), bounded wait"],
  ],
};
const CLEANUP = [
  ["DELETE", "/api/agents/:id", "every Agent this run made (an external one is disconnected first by the site)"],
  ["DELETE", "/api/memory/notes/:id", "the two canary notes"],
  ["stop", "every connector child this run spawned (tree kill if still running)", ""],
  ["rm", "the temp dir with the AT canary file", ""],
];

/** The plan for `opts` as lines: setup, each selected scenario, clean-up. `hasKey`: ANTHROPIC_API_KEY is set. */
export function planLines(opts, hasKey) {
  const out = [`E-ERR runner — plan (dry: nothing is sent, nothing spawned)`, `model for the connector: ${opts.model}; tap: ${opts.tap ? "on" : "off"}`, "", "setup:"];
  const row = ([m, p, why]) => `  ${m.padEnd(6)} ${p}${why ? `  — ${why}` : ""}`;
  out.push(...SETUP.map(row));
  for (const s of opts.only) {
    out.push("", `${s}:`);
    if (KEY_SCENARIOS.has(s) && !hasKey) out.push("  SKIPPED unless ANTHROPIC_API_KEY is set (the key Agent's window)");
    out.push(...STEPS[s].map(row));
  }
  out.push("", "clean-up:", ...CLEANUP.map(row));
  return out;
}
