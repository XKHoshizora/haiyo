// What a message's menu offers (ui/BubbleMenu.jsx): only what the app already does, plus copy. Each action is `{id, label, icon, run}`.
import { copiedTextOf, drawnTextOf } from "../state/selectors.js";
import { Copy, Download, ImageDown, Reply } from "../icons.js";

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

/** Downloads `url` as `name`: a link that is pressed, so nothing navigates and the page stays as it is. */
function save(url, name) {
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
}

/** The kinds of message 回复 is offered for, once stored: a text, a picture, a file, several files (design 2026-12-01 §7.1). */
const REPLIABLE = new Set(["text", "image", "file", "album"]);

/** Whether 回复 is offered for `msg` (the button under it and its menu alike). */
export const canReply = (msg) => REPLIABLE.has(msg.kind) && msg.seq !== null && msg.status !== "failed" && msg.status !== "sending";

/**
 * What 回复 hands the composer for `msg`: the message itself; a file's without its caption's mentions, since what the reply chip
 * shows of it is its name (`text`), whose characters those ranges are not.
 */
export const replyTarget = (msg) => (msg.kind === "file" || msg.kind === "image" ? { ...msg, mentions: [] } : msg);

/**
 * The actions of `msg`: 回复 (a stored text, picture, file or album), 复制 (a text), 保存图片 (a picture), 下载原图 (an Agent's picture
 * whose original the vendor made is kept: `picture.original`), 下载 (a file that can be fetched; an album's each file, under its own name). `onReply(msg)` quotes it; `dispatch` shows the toast.
 */
export function messageActions({ state, dispatch, msg, onReply }) {
  const out = [];
  if (canReply(msg)) out.push({ id: "reply", label: "回复", icon: Reply, run: () => onReply(replyTarget(msg)) });
  if (msg.kind === "text" && plainText(state, msg).trim() !== "") {
    out.push({
      id: "copy",
      label: "复制",
      icon: Copy,
      run: async () => dispatch({ type: "toast", text: (await copyText(copiedText(state, msg))) ? "已复制" : "没能复制，请再试一次" }),
    });
  }
  if (msg.kind === "image" && msg.src) out.push({ id: "save", label: "保存图片", icon: Download, run: () => save(msg.src, msg.text) });
  // An Agent's reply that carries a picture keeps both: 复制 its words (above) and 保存图片 its picture.
  if (msg.kind === "text" && msg.picture?.url) out.push({ id: "save", label: "保存图片", icon: Download, run: () => save(msg.picture.url, msg.picture.name) });
  // ... and, when the picture as the vendor made it is kept (round 6), 下载原图: the browser's own download of it, as 保存图片's.
  if (msg.kind === "text" && msg.picture?.original) out.push({ id: "original", label: "下载原图", icon: ImageDown, run: () => save(msg.picture.original.url, msg.picture.original.name) });
  if (msg.kind === "file" && msg.attachment?.url && !msg.upload) out.push({ id: "download", label: "下载", icon: Download, run: () => save(msg.attachment.url, msg.text) });
  if (msg.kind === "album") {
    for (const item of msg.attachments) out.push({ id: `download:${item.index}`, label: `下载 ${item.name}`, icon: Download, run: () => save(item.url, item.name) });
  }
  return out;
}
