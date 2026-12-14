import { describe, expect, it } from "vitest";
import * as M from "../src/data/model.js";
import { ME } from "../src/data/identities.js";
import { mentionsIn } from "../src/data/mentions.js";
import { formatAt, hitText, PROPOSAL_ONLY, rowMessage, searchHitView, toView } from "../src/data/viewmodel.js";
import { Copy, Download, Reply } from "../src/icons.js";
import { messageActions } from "../src/pages/messageActions.js";
import { drawnTextOf, isAgent, lastPreview, senderName } from "../src/state/selectors.js";
import { previewOfMarkdown } from "../src/ui/markdownPreview.js";
import { A1, AG1, ANN, BO, D1, G1, ME_ID, PRINCIPALS, agentConv, agentOf, agentPrincipal, direct, emptySocial, group, notice, syncOf, wire } from "./fixtures.js";

/**
 * Several attachments in one message, step-0 acceptance (T4 part 2, item 3): the web readers this feature touched, compared with the
 * code BEFORE the feature — de3c6525 (`git merge-base HEAD de3c6525`). For every EXISTING shape (a text, a legacy one-file message with
 * and without a quote, a picture, hidden and visible quotes, notices, a persona-proposal card), the expected values are literals;
 * each was produced by the function as de3c6525 had it, copied here VERBATIM (marked so) and run in this file, and the current code
 * must return the same — but where the design changed it on purpose, which is pinned as such. The helpers the copies call
 * (data/mentions.js, data/identities.js, `formatAt`, `drawnTextOf`, `isAgent`, `senderName`, ui/markdownPreview.js, icons.js,
 * `PROPOSAL_ONLY`) are unchanged since de3c6525.
 */

// ───────── verbatim from de3c6525:app/web/src/pages/messageActions.js (plainText, copyText, save, messageActions)
const plainText = drawnTextOf;
async function copyText(text) {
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
function save(url, name) {
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
}
function messageActionsAtBase({ state, dispatch, msg, onReply }) {
  const out = [];
  const stored = msg.seq !== null && msg.status !== "failed" && msg.status !== "sending";
  if ((msg.kind === "text" || msg.kind === "image") && stored) out.push({ id: "reply", label: "回复", icon: Reply, run: () => onReply(msg) });
  if (msg.kind === "text" && plainText(state, msg).trim() !== "") {
    out.push({
      id: "copy",
      label: "复制",
      icon: Copy,
      run: async () => dispatch({ type: "toast", text: (await copyText(plainText(state, msg))) ? "已复制" : "没能复制，请再试一次" }),
    });
  }
  if (msg.kind === "image" && msg.src) out.push({ id: "save", label: "保存图片", icon: Download, run: () => save(msg.src, msg.text) });
  if (msg.kind === "file" && msg.attachment?.url && !msg.upload) out.push({ id: "download", label: "下载", icon: Download, run: () => save(msg.attachment.url, msg.text) });
  return out;
}
// ───────── end of the verbatim copy

// ───────── verbatim from de3c6525:app/web/src/state/selectors.js (ERRAND_WAITING, lastPreview)
const ERRAND_WAITING = new Set(["drafting", "holding"]);
function lastPreviewAtBase(state, conv) {
  // (A notice of an event this client does not know shows nothing: it is never the preview either.)
  const shown = conv.messages.filter((x) => !x.hidden && !x.ack);
  // (One notice is the line while it is the newest thing there: the persona aid's card still waiting for my answer, a question to me; an
  // errand's card while its opening is being written or held before it leaves, something I may still withdraw.)
  const newest = shown[shown.length - 1];
  const waitingCard =
    newest?.kind === "system" &&
    ((newest.system?.event === "persona_fact" && newest.system.card?.answer == null && newest.system.card?.expired !== true) ||
      (newest.system?.event === "errand" && ERRAND_WAITING.has(newest.system.card?.state)));
  const last = waitingCard ? newest : [...shown].reverse().find((x) => x.kind !== "system") || newest;
  if (!last) return "暂无消息";
  // (Its words as drawn, a mention as @name; an Agent's text is Markdown: its markers are taken out too.)
  const drawn = last.kind !== "system" && typeof last.text === "string" ? drawnTextOf(state, last) : last.text;
  let body = last.kind !== "system" && isAgent(state, last.from) && typeof drawn === "string" ? previewOfMarkdown(drawn) : drawn;
  if (last.kind === "image") body = "[图片]";
  if (last.kind === "file") body = "[文件]";
  // A reply that is only a persona proposal has no text of its own.
  if (last.kind === "text" && last.proposal && !body) body = PROPOSAL_ONLY;
  const group = conv.type === "group" || conv.type === "social";
  if (group && last.from === ME) return `你：${body}`;
  if (group && last.from) return `${senderName(state, last.from)}：${body}`;
  return body;
}
// ───────── end of the verbatim copy

// ───────── verbatim from de3c6525:app/web/src/data/viewmodel.js (timeOf, searchHitView)
const timeOf = (iso) => {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
};
function searchHitViewAtBase(m, { meId, now }) {
  const attachment = m.kind === "file" ? m.attachment : null;
  const text = attachment ? [attachment.name, m.text].filter(Boolean).join(" · ") : m.text ?? "";
  return {
    key: `${m.conversationId}:${m.seq}`,
    conversationId: m.conversationId,
    seq: m.seq,
    from: m.senderId === null || m.senderId === undefined ? null : m.senderId === meId ? ME : m.senderId,
    file: Boolean(attachment),
    text,
    // (Its stored mentions, so that the list can draw the words as the bubble does: a mention is @name, not the handle typed.)
    mentions: attachment ? [] : mentionsIn(m.text ?? "", m.mentions).map((x) => ({ ...x, id: x.id === meId ? ME : x.id })),
    at: formatAt(timeOf(m.createdAt), now),
  };
}
// ───────── end of the verbatim copy

const NOW = new Date(2026, 10, 16, 12, 0).getTime();
const FILE = "00000000-0000-4000-8000-0000000000f1";
const IMG = "00000000-0000-4000-8000-0000000000f2";
const P1 = "00000000-0000-4000-8000-0000000000f7";
const pdf = { id: FILE, name: "报告.pdf", size: 1234, inline: false, mime: "application/pdf" };
const png = { id: IMG, name: "a.png", size: 99, inline: true, mime: "image/png" };
const mention = (id, start, length) => ({ id, start, length });

/** Every old shape, in a group, a direct chat and an Agent's conversation. */
function world() {
  const groupMessages = [
    notice(G1, 1, "Mei创建了群聊「周末小组」", { event: "group_created", actorId: ME_ID, title: "周末小组", memberIds: [ANN, BO] }),
    wire(G1, 2, ANN, "@Mei 早上好", { mentions: [mention(ME_ID, 0, 4)] }),
    wire(G1, 3, BO, "", { kind: "file", attachment: pdf }),
    wire(G1, 4, ME_ID, "看这个", { kind: "file", attachment: png, replyTo: { seq: 2, visible: true, senderId: ANN, text: "@Mei 早上好", kind: "text", mentions: [mention(ME_ID, 0, 4)] } }),
    wire(G1, 5, ANN, "这份？", { replyTo: { seq: 3, visible: true, senderId: BO, text: "", kind: "file", attachmentName: "报告.pdf" } }),
    wire(G1, 6, BO, "回你", { kind: "file", attachment: pdf, replyTo: { seq: 1, visible: false } }),
  ];
  const directMessages = [wire(D1, 1, ANN, "在吗"), wire(D1, 2, ME_ID, "说明", { kind: "file", attachment: pdf })];
  const agentMessages = [wire(A1, 1, ME_ID, "写一首诗"), wire(A1, 2, AG1, "", { proposal: { id: P1, status: "open", persona: "你是诗人。", intro: "写诗" } })];
  const sync = syncOf(
    [group(G1, { lastSeq: 6 }), direct(D1, ANN, { lastSeq: 2 }), agentConv(A1, AG1, { lastSeq: 2, readSeq: 2 })],
    [...groupMessages, ...directMessages, ...agentMessages],
    [...PRINCIPALS, agentPrincipal(AG1)],
  );
  const model = M.applyAgents(M.applySocial(M.applySync(M.initial(), sync), emptySocial()), [agentOf(AG1)]);
  return { view: toView(model, { now: NOW }), groupMessages, directMessages };
}

describe("a message's menu (pages/messageActions.js), every old kind", () => {
  it("as de3c6525 had it, and now — the one intended change: 回复 for a stored file (design 2026-12-01 §7.1), the rest the same", () => {
    const { view } = world();
    const state = view;
    const msgs = view.convs[G1].messages;
    const cases = [
      ["a text", msgs[1]],
      ["a file", msgs[2]],
      ["a picture quoting a text", msgs[3]],
      ["a text quoting a file", msgs[4]],
      ["a text being sent", { ...msgs[1], seq: null, status: "sending" }],
      ["a text that failed", { ...msgs[1], status: "failed" }],
      ["a file still uploading", { ...msgs[2], upload: { progress: 0.5 } }],
      ["a notice", msgs[0]],
    ];
    const ids = (f) => cases.map(([what, msg]) => [what, f({ state, dispatch: () => undefined, msg, onReply: () => undefined }).map((a) => `${a.id}:${a.label}`)]);
    const atBase = [
      ["a text", ["reply:回复", "copy:复制"]],
      ["a file", ["download:下载"]],
      ["a picture quoting a text", ["reply:回复", "save:保存图片"]],
      ["a text quoting a file", ["reply:回复", "copy:复制"]],
      ["a text being sent", ["copy:复制"]],
      ["a text that failed", ["copy:复制"]],
      ["a file still uploading", []],
      ["a notice", []],
    ];
    expect(ids(messageActionsAtBase)).toEqual(atBase);
    // Now: the same, but a stored file (with an upload under way or not) is also offered 回复 (T3's intended bubble-menu change, listed
    // in the design's acceptance).
    expect(ids(messageActions)).toEqual(atBase.map(([what, list]) => [what, what.startsWith("a file") ? ["reply:回复", ...list] : list]));
  });

  it("回复 hands the composer the message as de3c6525 did — a picture's caption mentions excepted (T3 fix round 1: the reply chip shows its name)", () => {
    const { view } = world();
    const msgs = view.convs[G1].messages;
    const target = (f, msg) => {
      let got = null;
      f({ state: view, dispatch: () => undefined, msg, onReply: (m) => (got = m) }).find((a) => a.id === "reply").run();
      return got;
    };
    expect(target(messageActionsAtBase, msgs[1])).toBe(msgs[1]);
    expect(target(messageActions, msgs[1])).toBe(msgs[1]);
    expect(target(messageActions, msgs[4])).toBe(msgs[4]);
    const picture = { ...msgs[3], mentions: [mention(ANN, 0, 1)] };
    expect(target(messageActionsAtBase, picture)).toBe(picture);
    expect(target(messageActions, picture)).toEqual({ ...picture, mentions: [] });
  });
});

describe("the chat list's line (state/selectors.js lastPreview), every old last message", () => {
  it("as de3c6525 had it, and now the same", () => {
    const { view } = world();
    const conv = (id, messages) => ({ ...view.convs[id], messages, rowMessage: rowMessage(messages) });
    const g = view.convs[G1].messages;
    const cases = [
      ["a group: a notice alone", conv(G1, g.slice(0, 1))],
      ["a group: a text with a mention", conv(G1, g.slice(0, 2))],
      ["a group: a captionless file", conv(G1, g.slice(0, 3))],
      ["a group: my picture quoting a text", conv(G1, g.slice(0, 4))],
      ["a group: a text quoting a file", conv(G1, g.slice(0, 5))],
      ["a group: a file with a hidden quote", conv(G1, g)],
      ["a direct chat: my captioned file", view.convs[D1]],
      ["an Agent's conversation: a proposal card alone", view.convs[A1]],
      ["empty", conv(D1, [])],
    ];
    const want = [
      ["a group: a notice alone", "你创建了群聊「周末小组」，并邀请小安、阿波加入"],
      ["a group: a text with a mention", "小安：@Mei 早上好"],
      ["a group: a captionless file", "阿波：[文件]"],
      ["a group: my picture quoting a text", "你：[图片]"],
      ["a group: a text quoting a file", "小安：这份？"],
      ["a group: a file with a hidden quote", "阿波：[文件]"],
      ["a direct chat: my captioned file", "[文件]"],
      ["an Agent's conversation: a proposal card alone", "[设定提议]"],
      ["empty", "暂无消息"],
    ];
    expect(cases.map(([what, c]) => [what, lastPreviewAtBase(view, c)])).toEqual(want);
    expect(cases.map(([what, c]) => [what, lastPreview(view, c)])).toEqual(want);
  });
});

describe("a search hit (data/viewmodel.js searchHitView; pages/SearchHits.jsx hitLine via hitText), every old shape", () => {
  it("as de3c6525 had it, and now the same; the line a hit draws is its text as before (hitText of a hit with no files)", () => {
    const { groupMessages, directMessages } = world();
    const all = [...groupMessages.slice(1), ...directMessages];
    const want = [
      { key: `${G1}:2`, conversationId: G1, seq: 2, from: ANN, file: false, text: "@Mei 早上好", mentions: [{ id: ME, start: 0, length: 4 }], at: "09:02" },
      { key: `${G1}:3`, conversationId: G1, seq: 3, from: BO, file: true, text: "报告.pdf", mentions: [], at: "09:03" },
      { key: `${G1}:4`, conversationId: G1, seq: 4, from: ME, file: true, text: "a.png · 看这个", mentions: [], at: "09:04" },
      { key: `${G1}:5`, conversationId: G1, seq: 5, from: ANN, file: false, text: "这份？", mentions: [], at: "09:05" },
      { key: `${G1}:6`, conversationId: G1, seq: 6, from: BO, file: true, text: "报告.pdf · 回你", mentions: [], at: "09:06" },
      { key: `${D1}:1`, conversationId: D1, seq: 1, from: ANN, file: false, text: "在吗", mentions: [], at: "09:01" },
      { key: `${D1}:2`, conversationId: D1, seq: 2, from: ME, file: true, text: "报告.pdf · 说明", mentions: [], at: "09:02" },
    ];
    expect(all.map((m) => searchHitViewAtBase(m, { meId: ME_ID, now: NOW }))).toEqual(want);
    const now = all.map((m) => searchHitView(m, { meId: ME_ID, now: NOW }));
    expect(now).toEqual(want);
    expect(now.map((hit) => hitText(hit, "报告"))).toEqual(want.map((hit) => hit.text));
  });
});
