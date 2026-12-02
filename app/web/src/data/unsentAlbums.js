// My albums not stored yet, kept across a reload of this tab (design 2026-12-01 §4.3: the sender's lookup runs "for each failed album
// entry when the tab loads or signs in again"). Only what the lookup and a retry need: the clientTxn, the conversation, the frozen payload
// (caption, picked mentions, quote, the files' ids, names, sizes and types). Never a File, never a preview. sessionStorage, per account:
// this tab only (each tab stages for itself), gone when the tab closes. Nothing here is sent anywhere.

const KEY = "haiyo.unsentAlbums.";

/** The browser's sessionStorage, or null where there is none (or it refuses). */
export function defaultStorage() {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

/** What is kept of one unsent album entry (model.js `markSendingAlbum`). */
function keptOf(p) {
  return {
    clientTxn: p.clientTxn,
    conversationId: p.conversationId,
    text: typeof p.text === "string" ? p.text : "",
    replyToSeq: Number.isSafeInteger(p.replyToSeq) ? p.replyToSeq : null,
    mentions: Array.isArray(p.mentions) ? p.mentions.map(({ id, start, length }) => ({ id, start, length })) : [],
    attachments: p.attachments.map((a) => ({ id: a.id, name: a.name, size: a.size, inline: Boolean(a.inline), mime: a.mime ?? null })),
    at: p.at,
    afterSeq: p.afterSeq,
    status: p.status,
    error: p.error ?? null,
  };
}

/** Writes `owner`'s unsent albums of `pending` (none: the key goes). A storage that refuses is left alone. */
export function saveUnsentAlbums(storage, owner, pending) {
  if (!storage || typeof owner !== "string") return;
  const albums = Object.values(pending).filter((p) => Array.isArray(p.attachments)).map(keptOf);
  try {
    if (albums.length === 0) storage.removeItem(KEY + owner);
    else storage.setItem(KEY + owner, JSON.stringify(albums));
  } catch {
    /* full or refused: the albums are kept in memory as before */
  }
}

const isText = (v) => typeof v === "string";
const wellFormed = (e) =>
  e &&
  isText(e.clientTxn) &&
  e.clientTxn !== "" &&
  isText(e.conversationId) &&
  isText(e.text) &&
  Array.isArray(e.mentions) &&
  Array.isArray(e.attachments) &&
  e.attachments.length >= 2 &&
  e.attachments.every((a) => a && isText(a.id) && isText(a.name) && Number.isFinite(a.size));

/** `owner`'s unsent albums kept before the reload (only well-formed ones), or []. */
export function loadUnsentAlbums(storage, owner) {
  if (!storage || typeof owner !== "string") return [];
  try {
    const list = JSON.parse(storage.getItem(KEY + owner) ?? "[]");
    return Array.isArray(list) ? list.filter(wellFormed) : [];
  } catch {
    return [];
  }
}
