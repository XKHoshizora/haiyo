// The request the service would send for a case of picture-ask-lib.mjs, built by the service's OWN code wherever that code is pure
// (app/service/src, loaded as TypeScript through the service's own `tsx`; no wording is copied here):
//
//   - the system text: prompt.ts `systemText` (own conversation, `normal`, tools offered with `draw: "offered"` — so `DRAW_RULES` — and
//     `web: "offered"` with --web), the reply language from language.ts `detectLanguage` of the message answered, and agents/context.ts
//     `withAlbumNote` when the plan shows an album — as port-impl.ts `begin` composes them;
//   - the tools: tools/index.ts `createToolbox(...).offer(run, {place: "own", draw: true[, web: true]})` with a site whose picture engine
//     takes pictures (`pictures.edit` set: so `imageEditSpec`, with `images`), then tools/index.ts `withAlbumWording`;
//   - the turns: agents/context.ts `toAttachment` (each picture's number from tools/refs.ts `RunRefs`, `of: "answered"` for the message
//     being answered, `"quoted"` for a quoted one), runtime/context.ts `entryText` (a quote's labels), `ContextPlan` (`offer` of every
//     picture as image content, `build`) — so every label is exactly as runtime/context.ts `attachmentLabel` writes it, before its image.
//
// BY HAND (each would need the database; the service reads them in agents/context.ts `loadPage` and port-impl.ts `begin`): the messages'
// rows (seq, sender, the owner's words, which message is answered, which one is quoted, the Agent's earlier replies' words), the attachment
// refs (synthetic uuids, phone-like names, `inline: true`), the Agent (`name`, a one-line persona, memory off, no look, no appellation), the
// owner's display name, no notes, no rolling summary, the time zone, the plan's budget (ample: nothing of these short cases is cut) and
// the toolbox's per-reply counts (never sent). The pictures are the live runner's synthetic PNGs (picture-scenarios-lib.mjs `drawPicture`).
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { drawPicture, uploadName } from "../live/picture-scenarios-lib.mjs";
import { chatBody, specFor, withRule } from "./picture-ask-lib.mjs";

const SERVICE = new URL("../../../app/service/", import.meta.url);
const requireService = createRequire(new URL("package.json", SERVICE));
// The service's TypeScript (parameter properties and the like) needs its own loader: `tsx`, already its dev dependency.
(await import(pathToFileURL(requireService.resolve("tsx/esm/api")).href)).register();
const load = (path) => import(new URL(`src/${path}`, SERVICE).href);

const [prompt, runtime, loaded, toolbox, image, language, refsModule] = await Promise.all([
  load("agents/runtime/prompt.ts"),
  load("agents/runtime/context.ts"),
  load("agents/context.ts"),
  load("agents/tools/index.ts"),
  load("agents/tools/image.ts"),
  load("agents/runtime/language.ts"),
  load("agents/tools/refs.ts"),
]);

/** The shipped tool spec with `images` and the shipped drawing rules (what `current` sends). */
export const SHIPPED = Object.freeze({ spec: image.imageEditSpec, drawRules: prompt.DRAW_RULES, toolName: image.GENERATE_IMAGE });
/** A number as the tool reads it (`f3` from `〔f3〕`, tools/tokens.ts `fileNumber`). */
export const numberOf = (s) => refsModule.fileNumber(s);

// ───────── by hand: what the database would hold

const CONVERSATION = "00000000-0000-4000-8000-00000000c0de";
const OWNER = "00000000-0000-4000-8000-0000000000a1";
const AGENT = "00000000-0000-4000-8000-0000000000b1";
const AGENT_ROW = { name: "小满", persona: "你是小满，主人的生活小帮手，说话简短亲切。", ownerAppellation: null, memory: false };
const OWNER_ROW = { displayName: "阿青" };
const ZONE = "Asia/Shanghai";
/** The plan's budget in tokens: ample for these cases (a few short messages and at most two pictures), so nothing is cut. */
const BUDGET = 100_000;
const attachmentId = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** The PNG of each synthetic picture, drawn once. */
const pngs = new Map();
const pngOf = (label) => {
  if (!pngs.has(label)) pngs.set(label, drawPicture(label));
  return pngs.get(label);
};

/**
 * The service's request for case `c` under `variant`: `{system, messages, tools, numbers}` — `numbers`: each picture's label → the file
 * number the model reads before it (`f1`). `now`: the date the system text says. `web`: the reply is offered `search_web`.
 */
export function buildRequest(c, variant, { now = new Date(), web = false } = {}) {
  // Rows: seq from 1, the owner's or the Agent's; each owner picture an attachment of its own.
  let nextFile = 0;
  const rows = c.steps.map((s, i) => ({
    seq: i + 1,
    role: s.role,
    text: s.text ?? "",
    files: (s.pictures ?? []).map((label) => ({ label, ref: { id: attachmentId(++nextFile), name: uploadName(nextFile), size: pngOf(label).length, inline: true, mime: "image/png" } })),
    replyTo: s.quote === undefined ? null : s.quote + 1,
  }));
  const answered = rows.length; // the owner's last message is the one being answered (port-impl.ts `addressed`: its covers_seq)
  const bySeq = new Map(rows.map((r) => [r.seq, r]));
  const labelOf = new Map(rows.flatMap((r) => r.files.map((f) => [f.ref.id, f.label])));

  // The system text first (its tokens are planted before any number is minted, as agents/context.ts `buildContext` does).
  const owner = [...rows].reverse().find((r) => r.role === "user");
  const tools = web ? { web: "offered", draw: "offered" } : { draw: "offered" };
  const system = prompt.systemText(AGENT_ROW, OWNER_ROW, now, "normal", ZONE, prompt.NO_NOTES, tools, language.detectLanguage(owner?.text ?? "") ?? undefined, true, "");
  const refs = new refsModule.RunRefs({}, web);
  refs.plant(system.text);
  for (const r of rows) for (const said of [r.text, ...r.files.map((f) => f.ref.name)]) refs.plant(said);

  // Entries oldest first, numbered in that order (agents/context.ts `loadPage` `build(refs)`): a quoted message's files first, then its own.
  const entries = rows.map((r) => {
    if (r.role === "assistant") return { role: "assistant", text: r.text, attachments: [] };
    const quoted = r.replyTo === null ? null : bySeq.get(r.replyTo);
    const quotedText = quoted && quoted.text !== "" ? quoted.text : undefined;
    const quotedFile = quoted && quoted.files.length > 0 ? quoted.files.map((f) => f.ref) : undefined;
    const quotedLabels = quotedFile === undefined ? [] : quotedFile.map((a) => loaded.toAttachment(a, quoted.seq, CONVERSATION, refs, new Set(quotedFile.map((q) => q.id)), "quoted"));
    const numbered = quotedLabels.length > 0 && quotedLabels.every((a) => a.ref !== undefined);
    if (quotedFile !== undefined && !numbered) throw new Error("a quoted picture got no number");
    const said = runtime.entryText(r.text, quotedText ?? null, numbered ? quotedLabels.map(runtime.attachmentLabel) : []);
    const own = new Set(r.files.map((f) => f.ref.id));
    return {
      role: "user",
      text: said,
      attachments: r.files.map((f) => loaded.toAttachment(f.ref, r.seq, CONVERSATION, refs, own, r.seq === answered ? "answered" : undefined)),
      ...(r.files.length > 0 ? { source: { seq: r.seq, senderId: OWNER } } : {}),
    };
  });

  // The plan: every message by name, then every picture's content (the current turn's first, then older ones), then the turns.
  const plan = new runtime.ContextPlan(entries, BUDGET, 1);
  plan.keepOlder();
  for (const older of [false, true]) {
    for (const [slot, a, index] of plan.attachments(older)) {
      const label = labelOf.get(a.id);
      if (!a.image || label === undefined) continue;
      if (!plan.offer(slot, { type: "image", mime: "image/png", data: pngOf(label) }, index)) throw new Error("a picture did not fit the plan");
    }
  }
  const albums = plan.showsAlbum();
  const built = plan.build();

  // The tools a reply in the owner's conversation is offered on a site that draws from pictures (and, with --web, searches the web).
  const box = toolbox.createToolbox({
    config: { tools: { searchPerReply: 1, filePerReply: 1, timePerReply: 1, ...(web ? { web: { maxAtOnce: 1, perReply: 1 } } : {}) } },
    ...(web ? { webEngine: {} } : {}),
    pictures: { edit: {} },
  });
  const offer = box.offer({ id: "bench" }, { place: "own", draw: true, ...(web ? { web: true } : {}) });
  if (offer.draw !== true) throw new Error("the toolbox did not offer generate_image");
  const offered = toolbox.withAlbumWording(offer.tools, albums).map((t) => (t.name === image.GENERATE_IMAGE ? specFor(t, variant) : t));

  const text = withRule(loaded.withAlbumNote(system, albums).text, prompt.DRAW_RULES[prompt.DRAW_RULES.length - 1], variant.rule);
  const numbers = {};
  for (const r of rows) for (const f of r.files) numbers[f.label] = refsModule.fileNumber(refs.file(f.ref.id, { conversationId: CONVERSATION, seq: r.seq }));
  return { system: text, messages: built.messages, tools: offered, numbers };
}

/** The OpenAI-compatible body of `buildRequest` for `model`. */
export const requestBody = (req, model) => chatBody({ model, system: req.system, messages: req.messages, tools: req.tools });

export const DATA = Object.freeze({ AGENT, OWNER, CONVERSATION });
