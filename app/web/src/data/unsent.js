// What I have not sent yet, kept across a reload of this tab: the words and the uploaded files in each composer, and my messages not
// stored (a text, one file, an album: design 2026-12-01 §4.3, the sender's lookup says what became of each). A phone drops a tab in the
// background, and the page reloads itself after a deploy: neither may take what was typed. Only words and ids: never a File, never a
// preview (what is typed in a form that is a page of its own: data/drafts.js). sessionStorage, per account: this tab only, gone when the
// tab closes or the session ends (`forget`). Nothing here is sent anywhere.
import { interrupted, keptDrafts, stagedOf } from "./model.js";
import { retryHopeless } from "./uploadErrors.js";

// (The name says albums, which were kept alone at first; it stays, so that a page loaded anew over an older one finds what that one kept.)
const KEY = "haiyo.unsentAlbums.";

/** The browser's sessionStorage, or null where there is none (or it refuses). */
export function defaultStorage() {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

const mentionsOf = (list) => (Array.isArray(list) ? list.map(({ id, start, length }) => ({ id, start, length })) : []);
const fileOf = ({ id, name, size, inline }) => ({ id, name, size, inline: Boolean(inline) });
const filesOf = (list) => list.map((a) => ({ ...fileOf(a), mime: a.mime ?? null }));

/** What is kept of an unsent message: what the lookup and a retry need, as it stands if the page goes now (`interrupted`). */
function keptMessage(entry, joinedSeq) {
  const p = interrupted(entry);
  return {
    clientTxn: p.clientTxn,
    conversationId: p.conversationId,
    joinedSeq,
    text: typeof p.text === "string" ? p.text : "",
    replyToSeq: Number.isSafeInteger(p.replyToSeq) ? p.replyToSeq : null,
    mentions: mentionsOf(p.mentions),
    ...(p.attachments ? { attachments: filesOf(p.attachments) } : {}),
    ...(p.file ? { file: { name: p.file.name, size: p.file.size } } : {}),
    ...(p.attachment ? { attachment: fileOf(p.attachment) } : {}),
    ...(p.errandReplyOf ? { errandReplyOf: p.errandReplyOf } : {}),
    ...(p.lost ? { lost: p.lost } : {}),
    at: p.at,
    afterSeq: p.afterSeq,
    error: p.error,
  };
}

/**
 * The words of one composer, with what they answer: a reply that came back without its quote or its question would go out as something else.
 * So would a caption without its files: those the service has are kept by their ids (it holds an upload nobody sent for an hour; whether each
 * is still there is asked once the page is back: data/actions.js `askKept`), and of the others, whose File goes with the page, how many there were (`lostFiles`), with those an
 * earlier reload took and that have not been picked again.
 */
function keptDraft(model, conversationId, draft = "") {
  const { text, mentions } = typeof draft === "string" ? { text: draft, mentions: [] } : draft;
  const { quote, items, notice } = stagedOf(model, conversationId);
  const files = filesOf(items.filter((i) => i.status === "done"));
  const lostFiles = items.filter((i) => i.status !== "done" && !retryHopeless(i.error)).length + (notice?.lost ?? 0);
  const question = model.replyTo?.[conversationId];
  return {
    joinedSeq: model.conversations[conversationId].joinedSeq,
    text,
    mentions: mentionsOf(mentions),
    ...(files.length > 0 ? { files } : {}),
    ...(lostFiles > 0 ? { lostFiles } : {}),
    ...(quote === null ? {} : { quote }),
    ...(question ? { question } : {}),
  };
}

/** All that is kept of `model`, as it is written; null when there is nothing. */
function writtenOf(model) {
  const held = (id) => id in model.conversations;
  const pending = Object.values(model.pending)
    .filter((p) => held(p.conversationId))
    .map((p) => keptMessage(p, model.conversations[p.conversationId].joinedSeq));
  const words = keptDrafts(model);
  const withFiles = Object.keys(model.staged ?? {}).filter((id) => stagedOf(model, id).items.length > 0);
  const drafts = [...new Set([...Object.keys(words), ...withFiles])].filter(held);
  if (pending.length === 0 && drafts.length === 0) return null;
  return JSON.stringify({ pending, drafts: Object.fromEntries(drafts.map((id) => [id, keptDraft(model, id, words[id])])) });
}

const isText = (v) => typeof v === "string";
const isFile = (a) => a && isText(a.name) && Number.isFinite(a.size);
const isUploaded = (a) => isFile(a) && isText(a.id);
const isMessage = (e) =>
  e &&
  isText(e.clientTxn) &&
  e.clientTxn !== "" &&
  isText(e.conversationId) &&
  isText(e.text) &&
  Array.isArray(e.mentions) &&
  (e.attachments === undefined || (Array.isArray(e.attachments) && e.attachments.length >= 2 && e.attachments.every(isUploaded))) &&
  (e.file === undefined || isFile(e.file)) &&
  (e.attachment === undefined || isUploaded(e.attachment)) &&
  (e.attachments !== undefined || e.file !== undefined || e.text !== "");

const isDraft = (d) =>
  d && isText(d.text) && (d.files === undefined || (Array.isArray(d.files) && d.files.every(isUploaded))) && (d.text !== "" || d.files?.length > 0 || d.lostFiles > 0);

const NOTHING = { pending: [], drafts: {} };
/** What was kept, whatever wrote it; only what is well formed. */
function readUnsent(raw) {
  const kept = JSON.parse(raw ?? "null");
  // (An older page kept my albums alone, in a list: failed ones and ones still being sent. What became of either has to be asked.)
  if (Array.isArray(kept)) return { ...NOTHING, pending: kept.filter((e) => isMessage(e) && e.attachments).map((e) => ({ ...e, lost: "unknown" })) };
  if (!kept || typeof kept !== "object") return NOTHING;
  return {
    pending: Array.isArray(kept.pending) ? kept.pending.filter(isMessage) : [],
    drafts: Object.fromEntries(Object.entries(kept.drafts ?? {}).filter(([, d]) => isDraft(d))),
  };
}

/** The one place of a tab where what is unsent is kept. A storage that is not there, is full or refuses changes nothing else: it is then in memory alone. */
export function createUnsentStore(storage) {
  /** What was last written, and for whom: the same is not written twice (every keystroke's pause, every push comes by here). */
  let last = { owner: null, written: null };
  const remove = (owner) => {
    try {
      storage?.removeItem(KEY + owner);
    } catch {
      /* refused: nothing was kept there either */
    }
  };
  return {
    /** `owner`'s, kept before the reload: `{pending, drafts}` for `restoreUnsent` (data/model.js). */
    load(owner) {
      try {
        return readUnsent(storage?.getItem(KEY + owner));
      } catch {
        return NOTHING;
      }
    },
    /** Whether anything of `owner`'s is kept. */
    holds(owner) {
      const { pending, drafts } = this.load(owner);
      return pending.length > 0 || Object.keys(drafts).length > 0;
    },
    save(model) {
      const written = writtenOf(model);
      if (!storage || (last.owner === model.owner && last.written === written)) return;
      last = { owner: model.owner, written };
      if (written === null) return remove(model.owner);
      try {
        storage.setItem(KEY + model.owner, written);
      } catch {
        remove(model.owner); // (full: older words must not come back as if they were these)
      }
    },
    /** Everything kept in this tab goes, whoever's it is: a page told at its first request that the session is over never learnt whose. */
    forget() {
      last = { owner: null, written: null };
      try {
        const keys = Array.from({ length: storage?.length ?? 0 }, (_, i) => storage.key(i));
        for (const key of keys) if (key?.startsWith(KEY)) storage.removeItem(key);
      } catch {
        /* refused: nothing was kept there either */
      }
    },
  };
}
