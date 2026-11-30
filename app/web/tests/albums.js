// Albums for the web's tests (several attachments in one message, design 2026-12-01 §2, §4.4), built the way the service builds them:
// a STORED body through T0's shapes (app/service/src/messages/model.ts — refused as `insertMessage` refuses it), then its wire
// projection for one reader (`attachments`, `caption`, `text` = `albumText`, compatibility `attachment` = the first file), checked
// against T0's `wireAlbumSchema`, the schema the service's response is serialised with. Nothing here is written by hand on the wire.
import { albumText, attachmentsOf, isAlbum, storedFilesProblem, wireAlbumSchema } from "../../service/src/messages/model.ts";
import { wire } from "./fixtures.js";

/** A file as stored (`AttachmentRef`), its id the `n`th of the album fixtures (a UUID whose last group has 12 hex digits). */
export const albumFileId = (n) => `00000000-0000-4000-8000-${(0xa1b000000000 + n).toString(16)}`;
export const storedFile = (n, name, fields = {}) => ({ id: albumFileId(n), name, size: 1000 * n, inline: false, ...fields });
export const storedPng = (n, name = `图${n}.png`) => storedFile(n, name, { inline: true, mime: "image/png" });
export const storedPdf = (n, name = `文${n}.pdf`) => storedFile(n, name, { mime: "application/pdf" });

/** An album's stored body (`messages.body`): its caption in `text`, its 2-10 files in `attachments`. Throws for one T0 refuses. */
export function storedAlbum(files, caption = "") {
  const body = { text: caption, attachments: files };
  const problem = storedFilesProblem(body);
  if (problem !== null || !isAlbum(body)) throw new Error(`not an album T0 stores: ${problem ?? "not isAlbum"}`);
  return body;
}

/**
 * The wire of the stored album `body` (§4.4, S2), as one reader receives it in conversation `conversationId` at `seq` from
 * `senderId`; `extra` the message's other wire fields (`mentions`, `replyTo`, …). Throws when `wireAlbumSchema` refuses it.
 */
export function albumWire(conversationId, seq, senderId, body, extra = {}) {
  const files = attachmentsOf(body);
  const caption = typeof body.text === "string" ? body.text : "";
  const m = wire(conversationId, seq, senderId, albumText(caption, files.length), { kind: "file", attachment: files[0], attachments: files, caption, ...extra });
  const checked = wireAlbumSchema.safeParse(m);
  if (!checked.success) throw new Error(`wireAlbumSchema refuses the fixture: ${checked.error.message}`);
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
