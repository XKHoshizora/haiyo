// What a message's menu offers (ui/BubbleMenu.jsx): only what the app already does, plus copy. Each action is `{id, label, icon, run}`.
import { agentDeleted, copiedTextOf, drawnTextOf, saidByAgent } from "../state/selectors.js";
import { isQuestionCard } from "../state/question.js";
import { PROPOSAL_ONLY, albumWords, withForwardLabel, withPictureLabel } from "../data/viewmodel.js";
import { ME } from "../data/identities.js";
import { serverNow } from "../api/serverClock.js";
import { CircleAlert, Copy, Download, Forward, ImageDown, Images, Link, ListChecks, Reply, TextSelect, Undo2, User } from "../icons.js";
import { shellOffers } from "../shell/bridge.js";
import { canCopyPictures, copyPicture } from "../ui/copyPicture.js";
import { previewOfMarkdown } from "../ui/markdownPreview.js";
import { savePicture } from "../ui/photoSave.js";

/** A message's text as drawn, as plain text (the one function: state/selectors.js `drawnTextOf`, ui/drawnText.js). */
export const plainText = drawnTextOf;
/** What 复制 puts on the clipboard: the text as drawn, but a mention by the name everyone else reads, never my 备注名 (`copiedTextOf`). */
export const copiedText = copiedTextOf;

/** Puts `text` on the clipboard (the async API, else a hidden field and `execCommand`); resolves with whether it worked. */
export async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // (Falls through to the old way.)
  }
  const field = document.createElement("textarea");
  field.value = text;
  field.setAttribute("readonly", "");
  field.style.cssText = "position:fixed;top:0;left:0;opacity:0";
  document.body.append(field);
  field.select();
  let done = false;
  try {
    done = document.execCommand?.("copy") ?? false;
  } catch {
    done = false;
  }
  field.remove();
  return done;
}

/** Says whether a copy worked (`copying`: resolves with that). */
const sayCopied = async (dispatch, copying) => dispatch({ type: "toast", text: (await copying) ? "已复制" : "没能复制，请再试一次" });

/** 复制 in a message's menu, and under an Agent's answer (Messages.jsx): puts `words` on the clipboard and says whether it worked. */
export const copyAction = (dispatch, words) => ({ id: "copy", label: "复制", icon: Copy, run: () => sayCopied(dispatch, copyText(words)) });

/**
 * What a menu offers for words: 复制 all of them (`copied`), and 选择文字 for a part of them — the store's layer (pages/PickWords.jsx
 * `PickWordsHost`) with these words as they are now: what is written or read after does not change them under the finger. `seq` of `conversationId`: the message they are of
 * (null: a reply still being written). `drawn`: `{by: "agent" | "person", text, mentions}`, as its bubble draws
 * them; without it they are plain text there too. `lines`: what the message's cards say, there to be selected with its words (ui/cardLines.js); 复制 is
 * the message's own words, so with none of its own (`copied` "") only 选择文字 is offered.
 */
export const wordActions = (dispatch, { conversationId, seq, copied, drawn = null, lines = { above: [], below: [] } }) => [
  ...(copied ? [copyAction(dispatch, copied)] : []),
  { id: "pick", label: "选择文字", icon: TextSelect, run: () => dispatch({ type: "words/open", words: { conversationId, seq, copied, drawn, ...lines } }) },
];

/**
 * How the bubble of `msg` draws its words (pages/Messages.jsx `Body`): an Agent's as Markdown; a person's, and what is said beside a file or a
 * picture, as typed; null, as plain text, for what an Agent only passes on (a report, a relayed line, an errand's question) and a tapped choice.
 */
const drawnBy = (state, conv, msg) => {
  if (msg.report || msg.relayed || msg.tap !== undefined || isQuestionCard(conv, msg)) return null;
  return msg.kind === "text" && saidByAgent(state, msg) ? "agent" : "person";
};

/** Downloads `url` as `name` ("": as the answer calls it): a link that is pressed, so nothing navigates and the page stays as it is. */
export function save(url, name) {
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
}

const MESSAGE_KINDS = new Set(["text", "image", "file", "album", "record"]);

/** Whether 回复 is offered for `msg` (the button under it and its menu alike). */
export const canReply = (msg) => MESSAGE_KINDS.has(msg.kind) && msg.seq !== null && msg.status !== "failed" && msg.status !== "sending" && !msg.removed;

/**
 * Whether `msg` of `conv` can be forwarded to other chats: what somebody said, once it is stored, wherever I can read it. Not a card, nor what an
 * Agent only passes on, nor a line of my computer's desk, nor a tapped choice, nor a reply that proposes something to me (the service's rule).
 */
export const canForward = (state, conv, msg) =>
  Boolean(conv?.id) && canReply(msg) && Number.isSafeInteger(msg.seq) && !msg.recalled && !msg.report && !msg.relayed && !msg.desk && !msg.proposal && msg.tap === undefined && !isQuestionCard(conv, msg) &&
  (msg.kind !== "text" || Boolean(msg.text?.trim() || msg.picture || msg.files));

/** In a file's bubble the name is text. In a quote the caption owns the mention ranges. */
export const replyTarget = (msg) => {
  if (msg.recalled) return { ...msg, from: null, text: "引用的消息已撤回" };
  if (msg.card?.preview) return { ...msg, text: msg.card.preview, picture: null, mentions: [] };
  if (msg.kind === "file" || msg.kind === "image") return { ...msg, kind: "file", text: msg.caption ?? "", attachmentName: msg.text };
  return msg;
};

/** `msg` as what it says: a text itself, of a file or a picture (there the name is `text`, the mentions are its caption's: `replyTarget`) what is said beside it; of a record nothing: its card says it. */
export const wordsOf = (msg) => (msg.kind === "text" ? msg : { ...msg, text: msg.caption ?? "" });

/** The reply chip and both pending and delivered quotes draw mentions before adding file labels. What was forwarded is never quoted as the words of who sent it on: 「[转发] …」 (a quote from the service has it in its words). */
export const quoteWords = (state, quote) => (quote.forwarded ? withForwardLabel(messageWords(state, quote)) : messageWords(state, quote));

/** What a message is, on one line: its words, and what stands with them. */
export function messageWords(state, quote) {
  const words = drawnTextOf(state, quote);
  if (quote.attachmentCount) return albumWords(words, quote.attachmentCount);
  const names = quote.fileNames ?? quote.files?.map((file) => file.name);
  const label = quote.kind === "file" ? quote.attachmentName : names?.length > 1 ? albumWords("", names.length) : names?.[0];
  const text = [words, label].filter(Boolean).join(" · ");
  if (quote.picture) return withPictureLabel(text);
  return text || (quote.proposal ? PROPOSAL_ONLY : "");
}

/** `msg` itself on one line, as the chat list says a last message: an Agent's words without their Markdown. */
export function lineOf(state, msg) {
  const words = messageWords(state, replyTarget(msg));
  return msg.kind === "text" && saidByAgent(state, msg) ? previewOfMarkdown(words) : words;
}

/** What 设为形象 says once the picture is the look (design 2026-12-10 slice 1), in the Agent's name. */
export const lookSetText = (name) => `已设为${name}的形象`;

/**
 * My own Agent whose drawing `msg` is, when 设为形象 is offered on it — only where the service takes it: a stored reply of the Agent in
 * its own conversation with me (`conv`), carrying its picture (`msg.picture`: on an Agent's reply only ever its drawing), the Agent not
 * deleted. Null everywhere else: a group, a person's picture, a reply in words alone.
 */
export function lookFromMessageAgent(state, conv, msg) {
  if (conv?.type !== "agent" || !conv.agentId || msg.from !== conv.agentId) return null;
  if (msg.kind !== "text" || !msg.picture?.url || msg.seq === null || msg.seq === undefined) return null;
  // (Review: the conversation can know of the deletion before the Agent's record does — the chat's own test, `agentDeleted`.)
  const agent = state.agents?.[conv.agentId];
  return agent && !agent.deleted && !agentDeleted(state, conv) ? agent : null;
}

/**
 * The actions of `msg`: 回复 (a stored text, picture, file or album), 复制 (a text, or what is said beside a picture or a file), 选择文字 (the same words, and
 * what its cards say: `lines`, ui/cardLines.js — a file's name, a poll), 转发 and 多选 (`onSelect(msg)`: the list can tick messages; null elsewhere) for what `canForward`, 复制链接 (`link`: the menu was opened on one), 复制图片 (a picture, where the browser can: ui/copyPicture.js), 保存图片 (a picture), 设为形象 (my own Agent's
 * drawing in its own conversation `conv`: `lookFromMessageAgent`), 下载原图 (an Agent's picture whose original the vendor made is kept:
 * `picture.original`), 下载 (a file that can be fetched; an album's each file, under its own name). `onReply(msg)` quotes it (null: nothing can be written here, so nothing is quoted); `dispatch`
 * shows the toast; `actions` is the store's (设为形象 is one).
 */
export function messageActions({ state, dispatch, actions, msg, conv, onReply, onSelect = null, link = null, lines = { above: [], below: [] } }) {
  const out = [];
  // Asked at the tap, too: a menu may have been open while hello answered. Only a picture (one of an album as well) and its original can go
  // to Photos; any other file's 下载 stays the browser's own download.
  const picture = (id, label, icon, url, name, type) => ({
    id, label, icon, photo: url,
    run: () => (shellOffers("photo.save") ? savePicture(url, name, type, dispatch) : save(url, name)),
  });
  if (onReply && canReply(msg)) out.push({ id: "reply", label: "回复", icon: Reply, run: () => onReply(replyTarget(msg)) });
  // (A message an operator removed has nothing left to quote or copy.)
  const said = wordsOf(msg);
  const spoken = plainText(state, said).trim() !== "";
  if (MESSAGE_KINDS.has(msg.kind) && !msg.removed && (spoken || lines.above.length + lines.below.length > 0)) {
    const by = drawnBy(state, conv, msg);
    out.push(...wordActions(dispatch, { conversationId: conv?.id, seq: msg.seq, copied: spoken ? copiedText(state, said) : "", drawn: spoken && by ? { by, text: said.text, mentions: said.mentions } : null, lines }));
  }
  if (canForward(state, conv, msg)) {
    out.push({ id: "forward", label: "转发", icon: Forward, run: () => dispatch({ type: "forward/open", forward: { from: conv.id, msgs: [msg], merged: false } }) });
    if (onSelect) out.push({ id: "select", label: "多选", icon: ListChecks, run: () => onSelect(msg) });
  }
  if (link) out.push({ ...copyAction(dispatch, link), id: "copy-link", label: "复制链接", icon: Link });
  const shown = msg.kind === "image" ? msg.src : msg.kind === "text" ? msg.picture?.url : null;
  if (shown && canCopyPictures()) out.push({ id: "copy-picture", label: "复制图片", icon: Images, run: () => sayCopied(dispatch, copyPicture(shown)) });
  if (msg.kind === "image" && msg.src) out.push(picture("save", "保存图片", Download, msg.src, msg.text, msg.attachment?.mime));
  // An Agent's reply that carries a picture keeps both: 复制 its words (above) and 保存图片 its picture.
  if (msg.kind === "text" && msg.picture?.url) out.push(picture("save", "保存图片", Download, msg.picture.url, msg.picture.name, msg.picture.mime));
  // Beside it, on my own Agent's drawing in its own conversation: 设为形象 — the message is sent, never the bytes; the toast says it is
  // saved (the description box then says what the writer is doing), a refusal says why.
  const lookAgent = actions && lookFromMessageAgent(state, conv, msg);
  if (lookAgent) {
    out.push({
      id: "look",
      label: "设为形象",
      icon: User,
      run: async () => {
        const res = await actions.setAgentLookFromMessage(conv.agentId, conv.id, msg.seq);
        dispatch({ type: "toast", text: res.ok ? lookSetText(lookAgent.name) : res.text });
      },
    });
  }
  // ... and, when the picture as the vendor made it is kept (round 6), 下载原图, beside 保存图片.
  if (msg.kind === "text" && msg.picture?.original) out.push(picture("original", "下载原图", ImageDown, msg.picture.original.url, msg.picture.original.name, msg.picture.original.type));
  if (msg.kind === "file" && msg.attachment?.url && !msg.upload) out.push({ id: "download", label: "下载", icon: Download, run: () => save(msg.attachment.url, msg.text) });
  if (msg.kind === "album") {
    for (const item of msg.attachments) {
      const [id, label] = [`download:${item.index}`, `下载 ${item.name}`];
      out.push(item.inline ? picture(id, label, Download, item.url, item.name, item.mime) : { id, label, icon: Download, run: () => save(item.url, item.name) });
    }
  }
  const expiresAt = Date.parse(msg.createdAt) + 120_000;
  if (conv?.id && msg.from === ME && canReply(msg) &&
      Number.isSafeInteger(msg.seq) && !msg.card && msg.tap === undefined && !msg.desk && serverNow() < expiresAt) {
    out.push({
      id: "recall", label: "撤回", icon: Undo2, expiresAt,
      run: async () => {
        const result = await actions.recallMessage(conv.id, msg.seq);
        if (!result.ok) dispatch({ type: "toast", text: result.text });
      },
    });
  }
  // 举报 (migration 150): any stored message but my own words, my own Agent's too, not one already removed — the store's report dialog
  // (pages/ReportModal.jsx `ReportHost`), which offers blocking the person who wrote it once it is reported.
  if (canReport(msg, conv)) {
    out.push({
      id: "report",
      label: "举报",
      icon: CircleAlert,
      run: () => dispatch({ type: "report/open", target: { kind: "message", conversationId: conv.id, seq: msg.seq, senderId: msg.from } }),
    });
  }
  return out;
}

/**
 * Whether 举报 is offered for `msg` in `conv`: a stored message somebody else wrote, not removed — my own Agent's as well, here and in my
 * own conversation with it: an AI's bad answer is reported where it stands.
 */
export const canReport = (msg, conv) =>
  Boolean(conv?.id) && MESSAGE_KINDS.has(msg.kind) && msg.tap === undefined && Number.isSafeInteger(msg.seq) && !msg.removed && typeof msg.from === "string" && msg.from !== ME;
