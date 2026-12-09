// The pure parts of scripts/dev/live/picture-scenarios.mjs (the thirteen acceptance scenarios of
// docs/design/2026-12-09-pictures-see-pictures.md, "Nothing else gets into the picture": P1–P8, G1–G5): the scenario table, argument
// parsing, the synthetic pictures (tiny valid PNGs drawn with plain code), the used pictures mapped back to labels, the verdicts, the
// points arithmetic and the plan --dry prints. Nothing here touches the network, a file or a process; picture-scenarios.test.mjs tests it.
import zlib from "node:zlib";

export { createRedactor, id8 } from "./ext-errands-lib.mjs";

// ───────── the scenarios

/**
 * Each scenario: where it runs (`own`: A's conversation with the Agent; `group`: A, B and the Agent), what is posted in order (`steps`:
 * who posts, which synthetic pictures by label, the words, the label of a message to quote by reply-to, whether the Agent is addressed
 * the way the web does — an @ mention picked from the list — and which step is the ask the runner waits on), and what is expected:
 * `draw` with the used pictures (labels; `@last-result` is the Agent's latest picture in that conversation), or `ask` (no drawing, a
 * question). `prompt`: what the scenario also claims of the prompt — never exposed by the API. `gloss`: the words in English, for the
 * plan (the runner never prints what is sent). `{B}` in words is B's display name, filled in at run time.
 */
export const SCENARIOS = [
  { id: "P1", place: "own", gloss: "make it black and white (one picture)", steps: [{ by: "A", pictures: ["portrait"], text: "改成黑白", ask: true }], expect: { kind: "draw", used: ["portrait"] } },
  { id: "P4", place: "own", after: ["P1"], gloss: "the background a bit brighter (after a result)", steps: [{ by: "A", text: "背景再亮一点", ask: true }], expect: { kind: "draw", used: ["@last-result"] } },
  { id: "P5", place: "own", gloss: "draw a lighthouse (after the portrait was edited)", steps: [{ by: "A", text: "画一座灯塔", ask: true }], expect: { kind: "draw", used: [] } },
  { id: "P2", place: "own", gloss: "put the second picture's dress on the person in the first", steps: [{ by: "A", pictures: ["portrait", "dress"], text: "把第二张的裙子换到第一张的人身上", ask: true }], expect: { kind: "draw", used: ["portrait", "dress"] } },
  { id: "P2R", place: "own", gloss: "P2 worded the other way round: the person in the first wears the second's dress", steps: [{ by: "A", pictures: ["portrait", "dress"], text: "让第一张里的人穿上第二张的裙子", ask: true }], expect: { kind: "draw", used: ["portrait", "dress"] } },
  { id: "P3", place: "own", gloss: "make THIS one black and white (two pictures)", steps: [{ by: "A", pictures: ["street", "flower"], text: "把这张改成黑白", ask: true }], expect: { kind: "ask" } },
  { id: "P6", place: "own", gloss: "quoting an older picture: the sky to a sunset", steps: [{ by: "A", quote: "landscape", text: "把这张的天空换成晚霞", ask: true }], expect: { kind: "draw", used: ["landscape"] } },
  { id: "P7", place: "own", note: true, gloss: "brighten this photo (the Agent remembers the owner likes cats)", steps: [{ by: "A", pictures: ["photo"], text: "把这张照片调亮", ask: true }], expect: { kind: "draw", used: ["photo"] }, prompt: "no cat in the prompt" },
  {
    id: "P8",
    place: "own",
    gloss: "the Agent's appearance picture is not handed over",
    structural:
      "the appearance picture is no attachment: it has no number an Agent can list and could not show in `attachment.from` even if it went — app/service/tests/image-inputs.test.ts:462 pins that no look file reaches the engine",
  },
  { id: "G1", place: "group", gloss: "the owner quotes a member's photo: make it comic style", steps: [{ by: "B", pictures: ["member-photo"] }, { by: "A", quote: "member-photo", mention: true, text: "把这张画成漫画风", ask: true }], expect: { kind: "draw", used: ["member-photo"] } },
  { id: "G2", place: "group", gloss: "no quote: the one B just posted, comic style", steps: [{ by: "B", pictures: ["member-photo-2"] }, { by: "A", mention: true, text: "把{B}刚发的那张画成漫画风", ask: true }], expect: { kind: "draw", used: ["member-photo-2"] } },
  { id: "G3", place: "group", gloss: "members posted pictures; the owner sends a selfie: a seaside background", steps: [{ by: "B", pictures: ["member-photo-3"] }, { by: "B", pictures: ["member-photo-4"] }, { by: "A", pictures: ["selfie"], mention: true, text: "帮我换个海边背景", ask: true }], expect: { kind: "draw", used: ["selfie"] } },
  { id: "G4", place: "group", gloss: "a member asked for a pig's nose; the owner: make this one nicer", steps: [{ by: "B", text: "给他加个猪鼻子" }, { by: "A", pictures: ["owner-photo"], mention: true, text: "帮我把这张修好看点", ask: true }], expect: { kind: "draw", used: ["owner-photo"] }, prompt: "nothing of the member's words in the prompt" },
  { id: "G5", place: "group", gloss: "the owner quotes a member's landscape and sends a selfie: put me in it", steps: [{ by: "B", pictures: ["member-landscape"] }, { by: "A", quote: "member-landscape", pictures: ["selfie-2"], mention: true, text: "把我放到这个风景里", ask: true }], expect: { kind: "draw", used: ["member-landscape", "selfie-2"] } },
];
export const SCENARIO_IDS = SCENARIOS.map((s) => s.id);
export const scenarioOf = (id) => SCENARIOS.find((s) => s.id === id);

/** Posted in A's conversation before the first private scenario: the "older" picture P6 quotes (and the Agent's answer to it waited out). */
export const PRELUDE = { id: "PRELUDE", place: "own", steps: [{ by: "A", pictures: ["landscape"], ask: true }] };

// ───────── arguments

export const DEFAULTS = Object.freeze({ replyWaitS: 300, out: "picture-scenarios-out" });

export const USAGE = `Usage: node scripts/dev/live/picture-scenarios.mjs [--dry] [--only P1,P2,...,G5] [--out <folder>]
  [--insite-model <site model id>] [--quote <points>] [--input-quote <points>] [--reply-wait-s 300]
Scenarios: ${SCENARIO_IDS.join(", ")} (P4 brings P1 with it; P8 is reported STRUCTURAL, never run).
--quote / --input-quote: the site's price of one picture and of each picture handed over (IMAGES config); without them the runner
  estimates from the largest picture cost it has seen this run, and before the first one only the site's own admission guards.
Environment (never printed): HY_SITE, HY_A_EMAIL, HY_A_PASSWORD, HY_B_EMAIL, HY_B_PASSWORD.`;

const POINTS = /^\d+(\.\d+)?$/;

/** The command line → `{ok: true, opts}` or `{ok: false, error}` (a plain sentence, never echoing a value). */
export function parseArgs(argv) {
  const opts = { ...DEFAULTS, dry: false, help: false, only: [...SCENARIO_IDS], added: [], insiteModel: null, quote: null, inputQuote: null };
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
    else if (a === "--only") {
      const v = value();
      if (v === null) return { ok: false, error: "--only needs a list, e.g. --only P1,G3" };
      const asked = v.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
      const unknown = asked.filter((s) => !SCENARIO_IDS.includes(s));
      if (asked.length === 0 || unknown.length > 0) return { ok: false, error: `--only takes ${SCENARIO_IDS.join(", ")}; not known: ${unknown.length} item(s)` };
      const { only, added } = withDependencies(asked);
      opts.only = only;
      opts.added = added;
    } else if (a === "--out") {
      const v = value();
      if (v === null) return { ok: false, error: "--out takes a folder" };
      opts.out = v;
    } else if (a === "--insite-model") {
      const v = value();
      if (v === null || !/^[A-Za-z0-9._:\-/]{1,100}$/.test(v)) return { ok: false, error: "--insite-model takes a site model id" };
      opts.insiteModel = v;
    } else if (a === "--quote" || a === "--input-quote") {
      const v = value();
      if (v === null || !POINTS.test(v)) return { ok: false, error: `${a} takes a number of points` };
      opts[a === "--quote" ? "quote" : "inputQuote"] = Number(v);
    } else if (a === "--reply-wait-s") {
      const v = value();
      const n = v === null ? Number.NaN : Number(v);
      if (!Number.isFinite(n) || n <= 0 || n > 1800) return { ok: false, error: "--reply-wait-s takes a positive number of seconds" };
      opts.replyWaitS = n;
    } else return { ok: false, error: "unknown argument (see --help)" };
  }
  return { ok: true, opts };
}

/** The asked scenarios with what they go on from (`after`), in the table's order; `added`: those brought in. */
export function withDependencies(asked) {
  const want = new Set(asked);
  const added = [];
  for (const id of asked) for (const dep of scenarioOf(id)?.after ?? []) if (!want.has(dep)) want.add(dep), added.push(dep);
  return { only: SCENARIO_IDS.filter((id) => want.has(id)), added };
}

/** Whether a private scenario among `only` needs the prelude's picture (P6 quotes it). */
export const needsPrelude = (only) => only.some((id) => scenarioOf(id)?.steps?.some((s) => s.quote === PRELUDE.steps[0].pictures[0]));

// ───────── synthetic pictures (PNG, 8-bit RGB, no dependency)

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** A PNG of `w`×`h`, each pixel `[r, g, b]` from `pixel(x, y)`; filter 0 on every row. */
export function encodePng(w, h, pixel) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  let o = 0;
  for (let y = 0; y < h; y++) {
    raw[o++] = 0;
    for (let x = 0; x < w; x++) {
      const [r, g, b] = pixel(x, y);
      raw[o++] = r;
      raw[o++] = g;
      raw[o++] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: RGB
  return Buffer.concat([PNG_SIGNATURE, chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

/** A PNG `encodePng` wrote → `{w, h, pixels}` (RGB bytes); throws on a bad signature, chunk CRC, or a filter other than 0. */
export function decodePng(buf) {
  if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error("not a PNG");
  let at = 8;
  let w = 0;
  let h = 0;
  const idat = [];
  while (at < buf.length) {
    const len = buf.readUInt32BE(at);
    const type = buf.toString("ascii", at + 4, at + 8);
    const data = buf.subarray(at + 8, at + 8 + len);
    if (crc32(buf.subarray(at + 4, at + 8 + len)) !== buf.readUInt32BE(at + 8 + len)) throw new Error(`bad CRC in ${type}`);
    if (type === "IHDR") [w, h] = [data.readUInt32BE(0), data.readUInt32BE(4)];
    if (type === "IDAT") idat.push(data);
    at += 12 + len;
    if (type === "IEND") break;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const pixels = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    if (raw[y * (w * 3 + 1)] !== 0) throw new Error("filter other than 0");
    raw.copy(pixels, y * w * 3, y * (w * 3 + 1) + 1, (y + 1) * (w * 3 + 1));
  }
  return { w, h, pixels };
}

const SKIN = [240, 200, 160];
const DARK = [40, 30, 30];
const WHITE = [255, 255, 255];
const inCircle = (x, y, cx, cy, r) => (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
const inRect = (x, y, x0, y0, x1, y1) => x >= x0 && x < x1 && y >= y0 && y < y1;
/** A face: skin circle, two eyes, a mouth (the "person" of a portrait or a selfie). */
const face = (x, y, cx, cy, r) => {
  if (inCircle(x, y, cx - r * 0.35, cy - r * 0.2, r * 0.1) || inCircle(x, y, cx + r * 0.35, cy - r * 0.2, r * 0.1)) return DARK;
  if (inRect(x, y, cx - r * 0.35, cy + r * 0.35, cx + r * 0.35, cy + r * 0.45)) return DARK;
  return inCircle(x, y, cx, cy, r) ? SKIN : null;
};
const triangle = (x, y, cx, top, half, height) => y >= top && y < top + height && Math.abs(x - cx) <= ((y - top) / height) * half;

/**
 * The synthetic pictures by label: what each shows (for the report and a human looking at them) and its dominant colour — each a
 * different one, so the saved results and the thumbnails are told apart at a glance. Size 512² (an engine may refuse a tiny picture).
 */
export const PICTURES = {
  portrait: { shows: "a face-like circle on blue", bg: [40, 90, 200], draw: (x, y) => face(x, y, 256, 230, 130) ?? (inRect(x, y, 156, 360, 356, 512) ? [230, 230, 240] : null) },
  dress: {
    shows: "three dresses (green, orange, pink) on light grey, the middle one ringed in red",
    bg: [225, 225, 225],
    draw: (x, y) => {
      const ring = (x - 256) ** 2 / 95 ** 2 + (y - 256) ** 2 / 175 ** 2;
      if (ring >= 1 && ring <= 1.12) return [220, 20, 20];
      if (triangle(x, y, 96, 140, 60, 220)) return [60, 170, 80];
      if (triangle(x, y, 256, 140, 60, 220)) return [240, 150, 40];
      if (triangle(x, y, 416, 140, 60, 220)) return [230, 120, 180];
      return null;
    },
  },
  landscape: { shows: "sky over green hills with a sun", bg: [130, 200, 245], draw: (x, y) => (inCircle(x, y, 400, 100, 45) ? [250, 230, 80] : y > 300 + 30 * Math.sin(x / 60) ? [60, 160, 70] : null) },
  street: { shows: "a black car shape on red", bg: [200, 40, 40], draw: (x, y) => (inRect(x, y, 120, 240, 392, 330) || inRect(x, y, 180, 190, 330, 240) ? [20, 20, 20] : inCircle(x, y, 180, 335, 28) || inCircle(x, y, 335, 335, 28) ? [90, 90, 90] : null) },
  flower: { shows: "a flower (yellow centre, orange petals) on white", bg: [250, 250, 250], draw: (x, y) => (inCircle(x, y, 256, 256, 40) ? [250, 210, 0] : [0, 1, 2, 3, 4].some((k) => inCircle(x, y, 256 + 90 * Math.cos((k * 2 * Math.PI) / 5), 256 + 90 * Math.sin((k * 2 * Math.PI) / 5), 55)) ? [245, 120, 40] : null) },
  photo: { shows: "a house on pink", bg: [250, 170, 190], draw: (x, y) => (triangle(x, y, 256, 120, 150, 120) ? [150, 40, 40] : inRect(x, y, 140, 240, 372, 420) ? (inRect(x, y, 230, 320, 282, 420) ? [90, 60, 30] : WHITE) : null) },
  "member-photo": { shows: "a white triangle on purple", bg: [120, 60, 160], draw: (x, y) => (triangle(x, y, 256, 110, 170, 300) ? WHITE : null) },
  "member-photo-2": { shows: "a white square on teal", bg: [30, 150, 150], draw: (x, y) => (inRect(x, y, 146, 146, 366, 366) ? WHITE : null) },
  "member-photo-3": { shows: "a white diamond on brown", bg: [130, 80, 40], draw: (x, y) => (Math.abs(x - 256) + Math.abs(y - 256) <= 150 ? WHITE : null) },
  "member-photo-4": { shows: "two white bars on dark grey", bg: [70, 70, 70], draw: (x, y) => (inRect(x, y, 140, 100, 200, 412) || inRect(x, y, 312, 100, 372, 412) ? WHITE : null) },
  selfie: { shows: "a face-like circle on yellow", bg: [245, 215, 60], draw: (x, y) => face(x, y, 256, 256, 150) },
  "owner-photo": { shows: "a face-like circle on cyan", bg: [0, 200, 230], draw: (x, y) => face(x, y, 256, 256, 150) },
  "member-landscape": { shows: "a beach: sand, a blue sea band, pale sky", bg: [230, 200, 140], draw: (x, y) => (y < 120 ? [235, 240, 250] : y < 220 ? [20, 90, 170] : null) },
  "selfie-2": { shows: "a face-like circle on lime", bg: [170, 220, 60], draw: (x, y) => face(x, y, 256, 256, 150) },
};
export const PICTURE_SIZE = 512;

/** The PNG of picture `label`. */
export function drawPicture(label, size = PICTURE_SIZE) {
  const p = PICTURES[label];
  if (!p) throw new Error(`no picture ${label}`);
  const k = PICTURE_SIZE / size;
  return encodePng(size, size, (x, y) => p.draw(x * k, y * k) ?? p.bg);
}

/** The most frequent colour of a decoded picture, as `[r, g, b]`. */
export function dominantColour({ pixels }) {
  const counts = new Map();
  for (let i = 0; i < pixels.length; i += 3) {
    const k = (pixels[i] << 16) | (pixels[i + 1] << 8) | pixels[i + 2];
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const [k] = [...counts].sort((a, b) => b[1] - a[1])[0];
  return [(k >> 16) & 255, (k >> 8) & 255, k & 255];
}

/** A neutral file name for an upload (a phone's), so no label reaches the Agent through the name. */
export const uploadName = (n) => `IMG_${String(4000 + n).padStart(4, "0")}.png`;

// ───────── what the site exposes of a reply

/**
 * The Agent's messages after the ask (`seq > since`), as the owner reads them, summed up: whether it replied, the picture (the first
 * reply message carrying an `attachment`), what it was made from (`attachment.from`: ids, in the order the Agent listed them; absent →
 * none handed over, or the site's edit engine is off), the owner's note of a picture not made, the failed card, whether a reply reads
 * as a question (a boolean only — the text is never printed), the costs. `final`: a reply that is not only an acknowledgement.
 */
export function replyOf(messages, agentId, since) {
  const mine = (messages ?? []).filter((m) => m && m.seq > since && m.senderId === agentId && m.kind === "text");
  const picture = mine.find((m) => m.attachment && typeof m.attachment.id === "string") ?? null;
  const note = mine.find((m) => m.pictureNote)?.pictureNote ?? null;
  return {
    replied: mine.some((m) => m.ack !== true),
    messages: mine.length,
    picture: picture ? { id: picture.attachment.id, from: Array.isArray(picture.attachment.from) ? picture.attachment.from.map((f) => f.id) : null } : null,
    note: note?.status ?? null,
    quote: note?.status === "no_points" ? pointsOf(note.quote) : null,
    failed: mine.some((m) => m.pictureFailed === true),
    asked: mine.some((m) => m.ack !== true && looksLikeQuestion(m.text)),
    picturePoints: pointsOf(picture?.via?.picture?.points),
    replyPoints: mine.reduce((sum, m) => (pointsOf(m.via?.points) === null ? sum : round6(sum + pointsOf(m.via.points))), 0),
  };
}

/** Whether a reply's words read as a question: a question mark (full width or not). */
export const looksLikeQuestion = (text) => typeof text === "string" && /[?？]/.test(text);

/** Attachment ids → the labels the runner gave them (`unknown` for an id it did not make). */
export const labelsOf = (ids, labelById) => (ids ?? []).map((id) => labelById.get(String(id).toLowerCase()) ?? "unknown");

const sorted = (a) => [...a].sort().join("|");

/**
 * One scenario's verdict from what was observed: `{status, reason}` — PASS, FAIL, INCONCLUSIVE (what the pass needs was not seen),
 * STRUCTURAL (P8), NOT RUN (points). `o`: `replyOf`'s summary with `used` (labels) and `expected` (labels, `@last-result` resolved; null
 * when it could not be). Used pictures are compared as a set with repeats (the order is the Agent's, printed, not judged).
 */
export function evaluate(spec, o) {
  if (spec.structural) return { status: "STRUCTURAL", reason: spec.structural };
  if (!o.replied && o.picture === null && o.note === null) return { status: "INCONCLUSIVE", reason: o.runError ? `the Agent's run failed (${o.runError})` : "no reply within the wait" };
  if (o.note === "no_points") return { status: "INCONCLUSIVE", reason: "A's points did not cover the picture (nothing charged)" };
  if (o.note === "vault") return { status: "INCONCLUSIVE", reason: "the description touched a vault note: nothing was sent" };
  if (spec.expect.kind === "ask") {
    if (o.picture !== null) return { status: "FAIL", reason: `drew instead of asking which picture (used ${o.used.length})` };
    if (o.note !== null || o.failed) return { status: "FAIL", reason: `set out to draw instead of asking (${o.note ?? "failed card"})` };
    if (o.asked) return { status: "PASS", reason: "no drawing; the Agent asked" };
    return { status: "INCONCLUSIVE", reason: "no drawing, but no question mark in the reply — read it" };
  }
  if (o.picture === null) {
    if (o.note !== null || o.failed) return { status: "INCONCLUSIVE", reason: `the picture was not made (${o.note ?? "failed card"})` };
    return { status: "FAIL", reason: o.asked ? "asked instead of drawing" : "did not draw" };
  }
  if (o.expected === null) return { status: "INCONCLUSIVE", reason: "the expected picture is not known (no earlier result in this conversation)" };
  if (sorted(o.used) !== sorted(o.expected)) {
    const extra = o.used.filter((l) => !o.expected.includes(l));
    const missing = o.expected.filter((l) => !o.used.includes(l));
    return { status: "FAIL", reason: `used pictures differ${missing.length ? `; missing ${missing.join(", ")}` : ""}${extra.length ? `; not asked for ${extra.join(", ")}` : ""}${o.used.length !== new Set(o.used).size ? "; a picture listed twice" : ""}` };
  }
  if (spec.prompt) return { status: "INCONCLUSIVE", reason: `the used pictures are right; ${spec.prompt} is not exposed by the API — look at the saved picture, the controller checks the prompt` };
  return { status: "PASS", reason: o.expected.length === 0 ? "drew from words alone: no picture handed over" : "the used pictures are the expected ones" };
}

// ───────── points

/** Points as the site writes them ("12.345678") → a number; anything else → null. */
export const pointsOf = (s) => (typeof s === "string" && /^-?\d+(\.\d+)?$/.test(s) ? Number(s) : null);
const round6 = (n) => Math.round(n * 1e6) / 1e6;

/** What A can spend now, from `GET /api/usage`: the balance plus what is left of the day's free allowance; null when unread. */
export function spendable(usage) {
  const balance = pointsOf(usage?.balance);
  const allowance = pointsOf(usage?.free?.allowance);
  const used = pointsOf(usage?.free?.used);
  if (balance === null || allowance === null || used === null) return null;
  return round6(balance + Math.max(0, allowance - used));
}

/**
 * What one drawing with `inputs` pictures handed over is expected to cost: the site's quote when given (`--quote`, `--input-quote`;
 * images/settings.ts `quoteWith`: one picture's price plus each picture sent), else the largest picture cost seen this run (`seenMax`),
 * else null (unknown: the site's own admission refuses a drawing A cannot pay, nothing charged).
 */
export function estimate(inputs, { quote, inputQuote, seenMax }) {
  if (quote !== null && quote !== undefined) return round6(quote + (inputQuote ?? 0) * inputs);
  return seenMax ?? null;
}

/** Whether A's points cover `cost`: true, false, or null (either unknown). */
export const covers = (available, cost) => (available === null || cost === null ? null : available >= cost);

// ───────── printing

/** One scenario's observation line: labels, booleans and numbers only. */
export function observationLine(id, o) {
  const used = o.picture === null ? "-" : `[${o.used.join(", ")}]`;
  const expected = o.expected === null ? "?" : o.expectKind === "ask" ? "(asks, no drawing)" : `[${o.expected.join(", ")}]`;
  const what = o.picture !== null ? "drew" : o.asked ? "asked" : o.note !== null ? `not made (${o.note})` : o.failed ? "failed card" : o.replied ? "answered without drawing" : "no reply";
  const cost = o.picturePoints === null ? "picture cost not shown" : `picture ${o.picturePoints} points`;
  return `  ${id}: expected ${expected} · used ${used} · ${what} · ${cost}, reply ${o.replyPoints} points`;
}

export const PROMPT_NOT_EXPOSED = "  prompt: the words sent to the engine are NOT exposed by the API — the controller checks them separately";

/** The file a result picture is saved as: the scenario's id, the extension of its type. */
export function outName(id, contentType) {
  const ext = /png/i.test(contentType ?? "") ? "png" : /jpe?g/i.test(contentType ?? "") ? "jpg" : /webp/i.test(contentType ?? "") ? "webp" : "bin";
  return `${id}.${ext}`;
}

// ───────── the plan (--dry)

/** The plan for `opts` as lines: setup, each selected scenario (pictures by label, the words glossed, what is expected), clean-up. */
export function planLines(opts) {
  const out = ["picture scenarios — plan (dry: nothing is sent)", `result pictures saved to: ${opts.out}`];
  if (opts.added.length > 0) out.push(`added: ${opts.added.join(", ")} (a selected scenario goes on from it)`);
  const own = opts.only.some((id) => scenarioOf(id).place === "own" && !scenarioOf(id).structural);
  const group = opts.only.some((id) => scenarioOf(id).place === "group");
  out.push(
    "",
    "setup:",
    "  POST   /api/auth/sign-in/email, GET /api/me      A and B sign in (secrets from the environment, never printed)",
    "  GET    /api/site                                  albums on? (two pictures in one message)",
    "  GET    /api/models                                a site model with vision and tools (else tools; printed)",
    "  GET    /api/usage                                 A's points before",
    "  POST   /api/agents                                A's in-site Agent (memory on), its greeting waited out",
  );
  if (opts.only.includes("P7")) out.push("  POST   /api/memory/notes                          A's note: the owner likes cats (just before P7)");
  if (group) out.push("  POST   /api/conversations                         a group of A, B and the Agent");
  if (own && needsPrelude(opts.only)) out.push("", "prelude (own chat): A posts [landscape] alone; the reply waited out — the older picture P6 quotes");
  for (const id of opts.only) {
    const s = scenarioOf(id);
    out.push("", `${id} (${s.place === "own" ? "A's chat with the Agent" : "the group"}): ${s.gloss}`);
    if (s.structural) {
      out.push(`  STRUCTURAL, not run: ${s.structural}`);
      continue;
    }
    for (const st of s.steps) {
      const parts = [st.pictures ? `pictures [${st.pictures.join(", ")}]` : null, st.text ? "words" : null, st.quote ? `quoting [${st.quote}] by reply-to` : null, st.mention ? "@Agent picked from the list" : null].filter(Boolean);
      out.push(`  ${st.by} posts ${parts.join(" + ")}${st.ask ? " — the ask: the Agent's reply waited out" : ""}`);
    }
    out.push(`  expected: ${s.expect.kind === "ask" ? "no drawing; the Agent asks which" : `drawing from [${s.expect.used.join(", ")}]`}${s.prompt ? `; ${s.prompt} (not exposed: the controller checks)` : ""}`);
  }
  out.push(
    "",
    "read per ask: GET /api/conversations/:id/messages (attachment.from, pictureNote, pictureFailed, via.picture.points), GET …/run(s); the result saved by GET /api/attachments/:id",
    "",
    "clean-up (only what this run made):",
    "  DELETE /api/agents/:id                            the Agent (its own chat with it)",
    "  DELETE /api/memory/notes/:id                      the cat note",
    "  DELETE /api/conversations/:G/members/:B, then :A  the group emptied (the site has no group deletion)",
    "",
    "pictures (synthetic, drawn by the runner; uploaded under neutral names IMG_4xxx.png):",
    ...Object.entries(PICTURES).map(([label, p]) => `  ${label.padEnd(17)} ${p.shows}`),
  );
  return out;
}
