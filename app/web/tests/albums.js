// Albums for the web's tests (several attachments in one message, design 2026-12-01 §2, §4.4), built the way the service builds them:
// a STORED body (refused as `insertMessage` refuses it), then its wire projection for one reader (`attachments`, `caption`, `text` =
// caption + the hint, compatibility `attachment` = the first file), checked by a shape check that says what T0's `wireAlbumSchema` says.
// Nothing here is written by hand on the wire, and NOTHING HERE IMPORTS app/service (the web's job installs only app/web): the rules
// below are copies of T0's (app/service/src/messages/model.ts), held to T0's own output by tests/album-pairs.test.js, which replays
// every stored → wire pair T0 produced (tests/album-pairs.generated.json — regenerate it when T0's projection changes).
import { wire } from "./fixtures.js";

/** The fewest and the most files an album holds (T0 `ALBUM_MIN`, `ATTACHMENTS_MAX`). */
const ALBUM_MIN = 2;
const ATTACHMENTS_MAX = 10;

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/** A FILE (T0 `isFile`): `id`, `name` strings, `size` a finite number, `inline` a boolean, `mime` absent or a string. */
export const isFile = (v) =>
  isObject(v) &&
  typeof v.id === "string" &&
  typeof v.name === "string" &&
  typeof v.size === "number" &&
  Number.isFinite(v.size) &&
  typeof v.inline === "boolean" &&
  (v.mime === undefined || typeof v.mime === "string");

/** A body's files in the sender's order (T0 `attachmentsOf`): `attachments` alone decides when present, else `attachment`. */
export function attachmentsOf(body) {
  if (!isObject(body)) return [];
  if (body.attachments !== undefined) return Array.isArray(body.attachments) ? body.attachments.filter(isFile) : [];
  return isFile(body.attachment) ? [body.attachment] : [];
}

/** Why `body` may not be stored, or null (T0 `storedFilesProblem`). */
export function storedFilesProblem(body) {
  if (!isObject(body) || body.attachments === undefined) return null;
  if (body.attachment !== undefined) return "a body holds attachment or attachments, never both";
  const a = body.attachments;
  if (!Array.isArray(a) || a.length < ALBUM_MIN || a.length > ATTACHMENTS_MAX || !a.every(isFile)) return `attachments must be ${ALBUM_MIN} to ${ATTACHMENTS_MAX} files`;
  return null;
}

/** An album's wire `text` (T0 `albumText`): the caption, then the hint for a reader that knows only `attachment`. */
export const albumText = (caption, n) => `${caption}（共 ${n} 个附件，刷新页面查看全部）`;

/** The album fields of the wire of a stored album body (what T0's pairs hold under `wire`). */
export function albumFieldsOf(body) {
  const files = attachmentsOf(body);
  const caption = typeof body.text === "string" ? body.text : "";
  return { kind: "file", text: albumText(caption, files.length), attachment: files[0], attachments: files, caption };
}

const sameFile = (a, b) => a.id === b.id && a.name === b.name && a.size === b.size && a.inline === b.inline && a.mime === b.mime;

/** What T0's `wireAlbumSchema` would refuse in `m`, or null: the album's fields and the message fields every wire carries. */
export function wireAlbumProblem(m) {
  if (!isObject(m)) return "not an object";
  if (typeof m.conversationId !== "string" || typeof m.seq !== "number" || typeof m.createdAt !== "string") return "conversationId, seq, createdAt";
  if (!(m.senderId === null || typeof m.senderId === "string")) return "senderId";
  if (m.kind !== "file") return "kind must be file";
  if (typeof m.caption !== "string") return "caption must be a string";
  const a = m.attachments;
  if (!Array.isArray(a) || a.length < ALBUM_MIN || a.length > ATTACHMENTS_MAX || !a.every(isFile)) return `attachments must be ${ALBUM_MIN} to ${ATTACHMENTS_MAX} files`;
  if (!isFile(m.attachment) || !sameFile(m.attachment, a[0])) return "attachment must be the album's first file";
  if (m.text !== albumText(m.caption, a.length)) return "text must be albumText(caption, n)";
  return null;
}

/** A file as stored (`AttachmentRef`), its id the `n`th of the album fixtures (a UUID whose last group has 12 hex digits). */
export const albumFileId = (n) => `00000000-0000-4000-8000-${(0xa1b000000000 + n).toString(16)}`;
export const storedFile = (n, name, fields = {}) => ({ id: albumFileId(n), name, size: 1000 * n, inline: false, ...fields });
export const storedPng = (n, name = `图${n}.png`) => storedFile(n, name, { inline: true, mime: "image/png" });
export const storedPdf = (n, name = `文${n}.pdf`) => storedFile(n, name, { mime: "application/pdf" });

/** An album's stored body (`messages.body`): its caption in `text`, its 2-10 files in `attachments`. Throws for one T0 refuses. */
export function storedAlbum(files, caption = "") {
  const body = { text: caption, attachments: files };
  const problem = storedFilesProblem(body);
  if (problem !== null) throw new Error(`not an album T0 stores: ${problem}`);
  return body;
}

/**
 * The wire of the stored album `body` (§4.4, S2), as one reader receives it in conversation `conversationId` at `seq` from
 * `senderId`; `extra` the message's other wire fields (`mentions`, `replyTo`, …). Throws when the shape check refuses it.
 */
export function albumWire(conversationId, seq, senderId, body, extra = {}) {
  const { text, ...fields } = albumFieldsOf(body);
  const m = wire(conversationId, seq, senderId, text, { ...fields, ...extra });
  const problem = wireAlbumProblem(m);
  if (problem !== null) throw new Error(`T0's wireAlbumSchema would refuse the fixture: ${problem}`);
  return m;
}

/** `albumWire` of `storedAlbum(files, caption)`. */
export const album = (conversationId, seq, senderId, files, caption = "", extra = {}) => albumWire(conversationId, seq, senderId, storedAlbum(files, caption), extra);

/**
 * A well-formed album's wire with its `attachments` replaced by `attachments` (anything at all): what a reader must survive although
 * no service sends it (`wireAlbumSchema` refuses it). The compatibility `text` keeps the hint, as it would.
 */
export const malformedAlbum = (conversationId, seq, senderId, caption, attachments, extra = {}) => ({
  ...album(conversationId, seq, senderId, [storedPdf(90, "兼容.pdf"), storedPdf(91)], caption, extra),
  attachments,
});
