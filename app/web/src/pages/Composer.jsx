import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { namedIn } from "../../../shared/plain-name.mjs";
import { EVERYBODY } from "../../../shared/everybody.mjs";
import { useStore } from "../data/store.jsx";
import { ME } from "../data/identities.js";
import { byShownName } from "../state/nameOrder.js";
import { entity, isAgent, nameOf, openChatWith, ownerOf, senderName } from "../state/selectors.js";
import { pictureConv, speaksToAll, watchedAgent } from "../state/social.js";
import { externalOf } from "../data/viewmodel.js";
import { Avatar, Btn, ConvAvatar, ExternalMark, IconBtn } from "../ui/primitives.jsx";
import { composing, isEnter, isEscape } from "../ui/keys.js";
import { useStageFiles } from "./useSendFiles.js";
import { ANSWER_TEXT_ONLY, NOTHING_ASKED, QUESTION_ENDED, REPLY_TEXT_ONLY, askedNext, cardTo, replyChip, replyChipRemove } from "../data/errandCopy.js";
import { copyAction, quoteWords, replyTarget } from "./messageActions.js";
import { hasVisibleText, messageText } from "../auth/validation.js";
import { MENTION_LIMIT, afterEdit, capped, caretOutside, mentionName, mentionSegments, mentionsIn, rewritten, settleEdits, sharedName, tagEndingAt, tagStartingAt, typedAt, typedNames, withoutAddressed, withoutStale } from "../data/mentions.js";
import { formatSize } from "../data/viewmodel.js";
import { retryHopeless } from "../data/uploadErrors.js";
import { Smile, Image, Paperclip, AtSign, X, FileText } from "../icons.js";
import { useOnScreenKeyboard } from "../ui/pointer.js";
import { usePictureLoad } from "../ui/usePictureLoad.js";
import { keepsFocus, useComposerKeyboard } from "../ui/composerKeyboard.js";
import { useAbove } from "../ui/abovePlacement.js";
import { kbdMode, useKbdMode } from "../ui/kbdFlags.js";

/** The composer's own focus calls: `preventScroll` in design 3 (ui/kbdFlags.js: the keyboard never scrolls the document), plain in the other modes. */
const focusField = (el) => {
  if (!el) return;
  if (kbdMode() === "design3") el.focus({ preventScroll: true });
  else el.focus();
};

const EMOJI = {
  "表情": ["😀","😄","😁","😊","🥰","😍","🤩","😎","🤔","🤗","😂","🤣","🥹","😅","😉","😋","😴","😭","😮","😱","😤","🥳","🫡","🤖"],
  "手势与心情": ["👍","👎","👏","🙌","🤝","🙏","👌","✌️","👋","💪","❤️","🧡","💛","💚","💙","💜","🩷","💕","💯","✨","🎉","🎊","💡","✅"],
  "生活与出行": ["☀️","🌈","🌸","🌊","🌿","🍀","🐱","🐶","☕","🍵","🍰","🍜","🍱","🍕","🎂","🎁","📷","🎵","📚","💻","🚆","✈️","🏖️","🗺️"],
};

/** The service's limit for a message's text, in characters (code points) after trimming. */
export const TEXT_LIMIT = 8000;
/** Typing pauses this long before the draft is written to the data layer (and at once on leaving the chat). */
const DRAFT_SAVE_MS = 300;
/** What the @ list says once a message holds as many mentions as one may (it then inserts nothing). */
export const MENTIONS_FULL_TEXT = `一条消息最多 @ ${MENTION_LIMIT} 个。`;
/** The line under the box when picked mentions went stale (`@X 已不在这个群，已改成普通文字。`). */
const goneText = (texts) => `${texts.join("、")} 已不在这个群，已改成普通文字。`;
/** …and when the group went to somebody else meanwhile, whose word alone @所有人 is now. */
const staleText = (texts) => {
  const gone = texts.filter((t) => t !== EVERYBODY);
  return [...(gone.length < texts.length ? [`你现在不是群主，${EVERYBODY} 已改成普通文字。`] : []), ...(gone.length ? [goneText(gone)] : [])].join("");
};
/** What everybody is called in the list and the text: the name in `@所有人`. */
const ALL = EVERYBODY.slice(1);
/** …when a tag came to sit in an address (fix round 2, M-1). */
const addressedText = (texts) => `${texts.join("、")} 在网址里，已改成普通文字。`;
/** What the @ list says when 发送 found a name that several here are called. */
const sharedText = (n, name) => `这里有 ${n} 个“${name}”，选一个`;
/** …when more tags than a message may hold came back (改一下, an undo; fix round 2, M-7). */
const OVER_TEXT = `一条消息最多 @ ${MENTION_LIMIT} 个，多出的已改成普通文字。`;

/**
 * Under what I wrote where nothing can be sent any more: that it did not go. `ended`: it was the answer to a question that is over; `goesOn`: the
 * words can go on to another chat, which takes no files along.
 */
const unsentText = ({ ended, words, files, goesOn }) =>
  `${ended ? `${QUESTION_ENDED}，` : ""}${[words && "这段话", files && "文件"].filter(Boolean).join("和")}没有发出去。${words && files && goesOn ? "文件要到那边重新选。" : ""}`;

/**
 * A draft as the data layer keeps it (a text, or `{text, mentions}` while it holds tags: model.js `setDraft`), as the
 * composer holds it: `{text, tags, removals}`, the tags (`{id, start, length}`) those that still fit the text.
 */
const draftOf = (kept) => ({
  ...(typeof kept === "string" ? { text: kept, tags: [] } : kept && typeof kept.text === "string" ? { text: kept.text, tags: mentionsIn(kept.text, kept.mentions) } : { text: "", tags: [] }),
  removals: [],
});

/**
 * The composer: a textarea, and over its text a layer that draws each mention picked from the @ list as a tag (a
 * textarea cannot style a part of its text; the layer below it has the same text, transparent, with each tag's range
 * drawn as a tag behind it). Who a tag means is the id picked, kept with its range of the box's text (`{id, start,
 * length}`) and moved with every edit — typing, paste, cut, undo and redo, line breaks, IME composition — as each edit is
 * compared with the text before it (data/mentions.js `afterEdit`). **Tags are atomic** (fix round 1): the caret never
 * rests inside one (it goes to an edge, `caretOutside`); Backspace at its end or Delete at its start selects all of it
 * for the browser's own deletion (so undo brings it back), and any other edit that lands inside it takes all of it, so
 * no half of a tag is ever left as plain text to be read at send. A tag whose principal is no longer a member (they
 * left, it was taken out) turns into plain text without its `@`, and a line says so (`withoutStale`). A screen reader
 * is told the box's mentions (`提到 …`, the box's description) and each change of them. Picking from the list writes
 * `@` and the name the list shows — a person's name or an Agent's — at most MENTION_LIMIT of them; what is sent with the
 * text is the tags (`mentions`); a member's name typed in full is that member, too, and my 备注名 for one goes out as the name everyone
 * reads. Each name that several here are called is asked about once, by 发送: the @ list opens with those alone, and the next 发送 goes on, whether
 * one was chosen or not. Any other `@` typed and not picked is plain text, which the service reads once. A message the
 * service refused for a stale mention can be put back here, text and tags (`state.refills`, Messages.jsx 改一下).
 *
 * Files (design 2026-12-01 §5) wait as chips above the box until 发送 (`StagedChips`), each uploading at once; they and the quote
 * live in the data layer per conversation (`state.staged[conv.id]`: data/viewmodel.js `stagedView`), so a switch keeps them. 发送
 * takes the words, the picked mentions, the quote and the chips together (`actions.sendStaged`): no chip, today's text; one, today's
 * file message; two or more, one album where the site allows it. It waits, with the reason under it, while a chip uploads or has
 * failed, or while more chips are staged than the site allows (`staged.block`).
 *
 * `stageFiles(files)` stages what is picked or pasted (the chat's, which also hears drops; else the composer's own); `said`
 * (`{n, text}`) a line the chat asks the live region to say (what a pick or a drop staged); `note` is a line under the composer
 * (the image hint of an Agent conversation).
 *
 * `question` (an errand to a person; state/question.js `composerQuestion`): P's composer in S. The question its next message answers is a
 * card's id, chosen once and kept with the draft (`replyTo`, data/model.js `setReplyTo`): put on by itself when a card opens over an empty
 * box or over words for a card that has ended (never over ordinary words already begun, never twice for the same card), or by
 * 「回复这个问题」 on the card; taken off by the chip's ×. While that card is open (state/questionOpen.js, the card's own rule) the chip 「回复 {A} 的问题」 is above the box and the send carries
 * `errandReplyOf` (text only: 发送 waits while files are staged with it). Once it is not, the chip is gone and the send is ordinary; with
 * words in the box 「这个问题已经结束」 is said under it (a reply refused `errand_closed` comes back so, its words and its card) until
 * another card is open, and an empty box lets the closed card go. `answerOnly`: the conversation is closed to ordinary messages but P's card is
 * open — only text, and always with the chip, which has no × there. Null everywhere else: nothing of it is drawn.
 */
export function Composer({ conv, block, stageFiles: stageThrough = null, said = null, note = null, question = null, answerOnly = false }) {
  const { state, dispatch, actions } = useStore();
  const staged = state.staged?.[conv.id] ?? null;
  const chips = staged?.items ?? [];
  const quoteSeq = staged?.quoteSeq ?? null;
  // The message replied to, as the list shows it (its name for a file, its caption or 「N 个附件」 for an album).
  const replyTo = quoteSeq === null ? null : staged.quote ? replyTarget(staged.quote) : { seq: quoteSeq, from: null, text: "一条较早的消息", mentions: [] };
  const setReplyTo = (msg) => actions.setQuote(conv.id, msg?.seq ?? null);
  const onScreen = useOnScreenKeyboard();
  const [draft, setDraftState] = useState(() => draftOf(state.drafts?.[conv.id]));
  const { text } = draft;
  /** The tags that are mentions (not what is left of one an IME composition cut into, `broken`). */
  const tags = draft.tags.filter(t => !t.broken);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [category, setCategory] = useState("表情");
  const [mention, setMention] = useState(null);
  const [active, setActive] = useState(0);
  /** The least height of the box, in px: it grows with its words and is back here without them. The box's upper edge, dragged, sets it. */
  const [height, setHeight] = useState(64);
  // What the live region says now; each line a new node (`n`), so the same words said twice are heard twice (fix round 1, F5).
  const [told, setToldState] = useState({ n: 0, text: "" });
  const setTold = (text) => setToldState((was) => ({ n: was.n + 1, text }));
  /** The conversation shown now (a send's 已发送 is said only where it was sent: fix round 1, F4). */
  const shown = useRef(conv.id);
  shown.current = conv.id;
  const [staleNote, setStaleNote] = useState("");
  /** The card the next message answers is open (the chip is on, the send carries it), or it has ended. */
  const chipOn = question !== null && question.replyTo !== null && question.status === "open";
  const replyEnded = question !== null && question.replyTo !== null && question.status === "closed";
  const inputRef = useRef(null);
  const mirrorRef = useRef(null);
  const imagePicker = useRef(null);
  const filePicker = useRef(null);
  const rootRef = useRef(null);
  const emojiButton = useRef(null);
  const emojiPicker = useRef(null);
  const emojiAnchor = useRef(null);
  const mentionPicker = useRef(null);
  const inputBox = useRef(null);
  /** The emoji picker closes; the focus that was inside it goes back to its 表情 button, never to the page. */
  const closeEmoji = () => {
    const inside = emojiPicker.current?.contains(document.activeElement);
    setEmojiOpen(false);
    if (inside) emojiButton.current?.focus();
  };
  /** The caret or selection before the next edit: where an ambiguous edit is taken to be (`editOf`). */
  const selection = useRef({ start: 0, end: 0 });
  /** The draft as last set (the next edit is compared with it, whatever React has rendered yet). */
  const current = useRef(draft);
  /** A tag being inserted by a pick: added once the text holds it. */
  const picking = useRef(null);
  /** The names in this draft of which 发送 has asked which of several is meant: pressed again it passes over them, chosen or not. */
  const asked = useRef(new Set());
  /** Whether an IME composition is under way (nothing is rewritten meanwhile). */
  const composition = useRef(false);
  /** Where the caret goes once the text set by the composer itself is shown. */
  const caretAfter = useRef(null);
  const drag = useRef(null);
  const unsaved = useRef(null);
  const disabled = Boolean(block);
  // What the service would store, and whether it would take it: something visible, at most TEXT_LIMIT characters.
  const body = messageText(text);
  const length = [...body].length;
  const tooLong = length > TEXT_LIMIT;
  const invisible = text.trim() !== "" && !hasVisibleText(body);
  // @ suggestions: the conversation's current members, nobody else — none once the message holds as many as it may. Each listed by the
  // name I am shown (my 备注名 for them when I gave one), found by that, by their own name or by their account name: first whoever is
  // called exactly what is typed, then those whose name begins with it; among equals as 通讯录 orders them.
  const people = conv.members.filter(id => id !== ME);
  const full = tags.length >= MENTION_LIMIT;
  const typed = mention?.query.toLowerCase();
  // (First of all @所有人, for whom it is: the mention of the group itself, by its own id.)
  const all = speaksToAll(state, conv);
  const allFits = !mention ? false : mention.among ? mention.among.includes(conv.id) : !full && namedIn(ALL, typed);
  const fits = id => {
    const names = [nameOf(state,id), entity(state,id)?.displayName].flatMap(name => name ? [name.toLowerCase()] : []);
    if (names.includes(typed) || entity(state,id)?.handle?.toLowerCase() === `@${typed}`) return 2;
    return names.some(name => name.startsWith(typed)) ? 1 : 0;
  };
  const named = mention?.among ? people.filter(id => mention.among.includes(id)) : mention && !full ? people.filter(id => namedIn(`${nameOf(state,id)} ${entity(state,id)?.displayName || ""} ${entity(state,id)?.handle || ""}`.toLowerCase(), typed)) : [];
  const matches = [...(all && allFits ? [conv.id] : []), ...byShownName(state, named).sort((a,b) => fits(b) - fits(a))];
  // (-1: none, until a key or a press chooses. Of several of one name none is the likelier.)
  const selected = Math.min(active, Math.max(0, matches.length - 1));
  const maxHeight = () => Math.max(64, Math.min(360, Math.floor(window.innerHeight * 0.42)));
  const clampHeight = value => Math.max(56, Math.min(maxHeight(), value));
  /** The box's upper edge as it is taken hold of: where it is drawn, which its words may have pushed above the least height. */
  const edge = () => ({ drawn: inputRef.current?.getBoundingClientRect().height || height, least: height });
  /** …and moved `up` px from there (down: less than 0). What the words alone hold up is not left behind as the least height. */
  const moveEdge = ({ drawn, least }, up) => setHeight(clampHeight(up > 0 ? drawn + up : Math.min(least, drawn + up)));
  const tagsId = `composer-mentions-${conv.id}`;
  const memberKey = conv.members.join(",");
  const refill = state.refills?.[conv.id] ?? null;

  // Drafts live in the data layer per conversation: written after a pause, and at once when the chat changes or closes, or the page
  // goes or is hidden (it may be loaded again: data/unsent.js) — and at
  // once when the box goes from empty to holding words or back, so the data layer always knows whether the composer is occupied
  // (an album refused meanwhile is given back only to an empty one: data/model.js `composerEmpty`; fix round 1, F1).
  const publishedEmpty = useRef(draft.text === "");
  const saveDraft = useCallback(() => {
    const kept = unsaved.current;
    if (!kept) return;
    clearTimeout(kept.timer);
    unsaved.current = null;
    publishedEmpty.current = kept.text === "";
    actions.setDraft(kept.convId, kept.text, kept.tags);
  }, [actions]);
  const setDraft = next => {
    const held = { text: next.text, tags: next.tags, removals: next.removals ?? [] };
    current.current = held;
    setDraftState(held);
    if (unsaved.current) clearTimeout(unsaved.current.timer);
    unsaved.current = { convId: conv.id, text: held.text, tags: held.tags.filter(t => !t.broken), timer: setTimeout(saveDraft, DRAFT_SAVE_MS) };
    if ((held.text === "") !== publishedEmpty.current) saveDraft();
  };
  useEffect(() => saveDraft, [conv.id, saveDraft]);
  useEffect(() => {
    window.addEventListener("pagehide", saveDraft);
    document.addEventListener("visibilitychange", saveDraft); // (Coming back finds nothing left to save.)
    return () => {
      window.removeEventListener("pagehide", saveDraft);
      document.removeEventListener("visibilitychange", saveDraft);
    };
  }, [saveDraft]);

  useEffect(() => {
    const next = draftOf(state.drafts?.[conv.id]);
    current.current = next;
    publishedEmpty.current = next.text === "";
    setDraftState(next);
    picking.current = null;
    asked.current.clear();
    setTold("");
    setStaleNote("");
    // (The quote and the chips stay with their conversation, as its words do: design 2026-12-01 §5.)
    setMention(null); setEmojiOpen(false); selection.current={start:0,end:0};
    // (A composition the browser never ended does not carry over to another chat: tidy round, m-9.)
    composition.current = false;
  }, [conv.id]);
  // The box's tags kept to what can be sent: one whose principal is no longer a member here turns into plain text without
  // its @ (so nothing reads it at send); one that came to sit in an address stays as that text, no tag (the service
  // would refuse it; it reads that text as the address); those over MENTION_LIMIT lose their @. Each says so below the box.
  useEffect(() => {
    // (I am one of them under the id the service knows me by, too: words put back may name my own account.)
    const members = new Set([...conv.members, state.account?.id, ...(all ? [conv.id] : [])]);
    const stale = withoutStale(current.current, id => members.has(id));
    const addressed = withoutAddressed(stale);
    const after = capped(addressed);
    if (after === current.current) return;
    const lines = [
      ...(stale !== current.current ? [staleText(stale.stale)] : []),
      ...(addressed !== stale ? [addressedText(addressed.addressed)] : []),
      ...(after !== addressed ? [OVER_TEXT] : []),
    ];
    setDraft(after);
    setStaleNote(lines.join(" "));
    setTold(lines.join(" "));
  }, [memberKey, all, text]);
  // A message the service refused for a stale mention, put back here (Messages.jsx 改一下): after what the box holds.
  useEffect(() => {
    if (!refill) return;
    actions.takeRefill(conv.id);
    const held = current.current;
    const gap = held.text === "" ? "" : "\n";
    const shift = held.text.length + gap.length;
    setDraft({
      text: held.text + gap + refill.text,
      tags: [...held.tags, ...mentionsIn(refill.text, refill.mentions).map(t => ({ ...t, start: t.start + shift }))],
      removals: [],
    });
    caretAfter.current = shift + refill.text.length;
    focusField(inputRef.current);
  }, [refill?.n]);
  // The question the next message answers (an errand to a person), after what the box holds now (the effects above ran first: a refill's
  // words are in it). An open card is answered by writing and 发送: it takes the place of one that has ended, words and all; where nothing else can
  // be written it is always on; else it is put on by itself over an empty box — never over words begun for ordinary chat, never twice (its × is
  // kept). A card that has ended goes once the box is empty (nothing was meant for it any more).
  const boxEmpty = () => current.current.text === "" && !refill;
  useEffect(() => {
    if (question === null) return;
    const { openId, replyTo, offered } = question;
    if (openId !== null && (replyEnded || (replyTo === null && (answerOnly || (offered !== openId && boxEmpty()))))) actions.setReplyTo(conv.id, openId, { offered: true });
    else if (replyEnded && boxEmpty()) actions.setReplyTo(conv.id, null);
  }, [conv.id, question?.replyTo, question?.status, question?.openId, question?.offered, answerOnly, text === "", refill?.n]);
  // 「回复这个问题」 pressed on a card: the box takes the focus (never when a chip goes on by itself).
  const pressedSeen = useRef({ convId: conv.id, n: question?.pressed ?? 0 });
  useEffect(() => {
    const was = pressedSeen.current;
    pressedSeen.current = { convId: conv.id, n: question?.pressed ?? 0 };
    if (was.convId === conv.id && (question?.pressed ?? 0) > was.n) focusField(inputRef.current);
  }, [conv.id, question?.pressed]);
  // A message chosen to reply to here puts the caret in the box (not a quote found again on coming back to the conversation).
  const quoted = useRef({ convId: conv.id, seq: quoteSeq });
  useEffect(() => {
    const was = quoted.current;
    quoted.current = { convId: conv.id, seq: quoteSeq };
    if (was.convId === conv.id && quoteSeq !== null && quoteSeq !== was.seq) focusField(inputRef.current);
  }, [conv.id, quoteSeq]);
  // What the live region says of the chips: what a pick or a drop staged (`said`, the chat's), the line of the staging (more than
  // a message may carry, a refused album given back), and each chip whose upload failed — never on coming back to a conversation.
  const heard = useRef({ convId: null, said: said?.n ?? null, notice: null, failed: new Set() });
  const noticeKey = staged?.notice ? `${staged.notice.n}:${staged.notice.text}` : null;
  const failedKeys = chips.filter((c) => c.status === "failed").map((c) => c.key).join(",");
  useEffect(() => {
    const was = heard.current;
    const failedNow = new Set(chips.filter((c) => c.status === "failed").map((c) => c.key));
    heard.current = { convId: conv.id, said: said?.n ?? null, notice: noticeKey, failed: failedNow };
    if (was.convId !== conv.id) return;
    const lines = [];
    if (said && said.n !== was.said) lines.push(said.text);
    if (noticeKey !== null && noticeKey !== was.notice) lines.push(staged.notice.text);
    for (const c of chips) if (c.status === "failed" && !was.failed.has(c.key)) lines.push(`${c.name} 上传失败：${c.text}`);
    // (The last that failed is on its way again, or taken away: what was said of it is over.)
    if (lines.length > 0) setTold(lines.join("。"));
    else if (was.failed.size > 0 && failedNow.size === 0) setTold("");
  }, [conv.id, said?.n, noticeKey, failedKeys]);
  useEffect(() => { if(disabled) { setEmojiOpen(false); setMention(null); } }, [disabled]);
  useEffect(() => {
    const close = e => { if (!rootRef.current?.contains(e.target)) { setEmojiOpen(false); setMention(null); } };
    document.addEventListener("pointerdown",close);
    return () => document.removeEventListener("pointerdown",close);
  },[]);
  useEffect(() => { rootRef.current?.querySelector('[role="option"][aria-selected="true"]')?.scrollIntoView({block:"nearest"}); },[selected, mention?.query]);
  // The layer of tags scrolls with the box; the caret goes where the composer's own change of the text left it.
  useLayoutEffect(() => {
    if (mirrorRef.current && inputRef.current) mirrorRef.current.scrollTop = inputRef.current.scrollTop;
    const caret = caretAfter.current;
    if (caret !== null && inputRef.current) {
      caretAfter.current = null;
      inputRef.current.setSelectionRange(caret, caret);
      selection.current = { start: caret, end: caret };
    }
  }, [text]);

  const detect = (value, start, end = start, held = current.current.tags) => {
    selection.current = {start,end};
    // (A tag's own @ opens nothing: the caret is only at the end of a tag.)
    const typed = start === end ? typedAt(value, start, held) : null;
    if (typed) {
      setMention({start:typed.start,end:start,query:typed.query});
      // (The key that chose another row comes up here too: the same words keep the row chosen.)
      if (mention?.start !== typed.start || mention.query !== typed.query) setActive(0);
      setEmojiOpen(false);
    }
    else setMention(null);
  };

  /**
   * The caret never rests inside a tag (`caretOutside`): moved by the keys from one side, it goes to the other edge; put
   * there by a click, to the nearer one. Then the @ list is looked for as before.
   */
  const settleCaret = (el, from = null) => {
    if (el.selectionStart === el.selectionEnd) {
      const to = caretOutside(current.current.tags, el.selectionStart, from);
      if (to !== null) el.setSelectionRange(to, to);
    }
    // (While whom a name means is asked, the list stays, wherever the caret goes.)
    if (mention?.among) selection.current = { start: el.selectionStart, end: el.selectionEnd };
    else detect(el.value, el.selectionStart, el.selectionEnd);
  };
  // Design 3 is iOS Safari's keyboard mode (ui/kbdFlags.js); in "old" and "plain" the composer is as before it: another field, its pickers absolute above
  // the footer.
  const design3 = useKbdMode() === "design3";
  // With design 3, the on-screen keyboard (ui/composerKeyboard.js): the opening tap focuses this one field where the keyboard will not cover it, and the
  // shell keeps its top while its height follows the visible part. The platform's own click of that tap lands beside the lifted field, so the caret is
  // settled here, as the click would have (a draft ending in `@…` opens the @ list: fix round 1, #1). Every focus the composer gives itself is `preventScroll`.
  useComposerKeyboard(inputRef, rootRef, { enabled: design3 && !disabled, resetKey: conv.id, onOpen: (el) => settleCaret(el) });
  // With design 3 the pickers stand above their anchors, under the header (ui/abovePlacement.js: the footer scrolls what does not fit, so they are not drawn inside it).
  useAbove(emojiPicker, emojiAnchor, design3 && emojiOpen && !disabled, category);
  useAbove(mentionPicker, inputBox, design3 && Boolean(mention) && !disabled, `${matches.length}:${full}`);

  /**
   * The box's text became `value` (by the browser, or by the composer itself): `afterEdit`; `inputType` the browser's
   * (its own undo and redo are never rewritten). Returns the text kept.
   */
  const changed = (value, inputType = "") => {
    const before = current.current;
    const history = inputType === "historyUndo" || inputType === "historyRedo";
    const after = afterEdit(before, value, { hint: selection.current, composing: composition.current, history, picking: picking.current });
    if (after.picked) picking.current = null;
    if (after.caret !== null) caretAfter.current = after.caret;
    if (after.text === "") asked.current.clear();
    setDraft(after);
    if (after.added.length > 0) setTold(`已提到 ${after.added.join("、")}`);
    else if (after.removed.length > 0) setTold(`已去掉提到 ${after.removed.join("、")}`);
    return after.text;
  };
  /** An IME composition ended: what is left of a tag it cut into goes (`settleEdits`), the caret kept where it was. */
  const compositionEnded = () => {
    composition.current = false;
    const after = settleEdits(current.current, inputRef.current?.selectionStart ?? null);
    if (after.caret === null) return;
    caretAfter.current = after.caret;
    setDraft(after);
  };

  /** Puts `snippet` in place of `range` of the box: as the browser's own edit when it can (undo knows it), else as the composer's. */
  const insert = (snippet, range) => {
    const el = inputRef.current;
    selection.current = { start: range.start, end: range.end };
    if (el && typeof document.execCommand === "function") {
      focusField(el);
      el.setSelectionRange(range.start, range.end);
      let done = false;
      try {
        done = document.execCommand("insertText", false, snippet);
      } catch {
        done = false;
      }
      if (done) return;
    }
    const value = current.current.text.slice(0, range.start) + snippet + current.current.text.slice(range.end);
    changed(value);
    caretAfter.current = range.start + snippet.length;
    requestAnimationFrame(() => focusField(inputRef.current));
  };
  const replace = (snippet, range=selection.current) => {
    if(disabled) return;
    insert(snippet, range);
    setMention(null); setEmojiOpen(false);
  };
  // What a mention's text says: their own name, never my 备注名 for them: the text is what everyone else reads (and an Agent, and the search).
  // Who it means is the tag's id; my own copy draws it as my 备注名 once it is sent (ui/MentionText.jsx). One held without its own name: by its
  // account name (never `name`, which may be my 备注名); one with neither is not picked.
  const ownName = id => id === conv.id ? ALL : entity(state, id)?.displayName || String(entity(state, id)?.handle ?? "").replace(/^@/, "");
  const chooseMention = id => {
    if (disabled || !mention || full) return;
    const name = ownName(id);
    if (!name) return;
    if (mention.among) {
      // The name is written already: it becomes that one's tag where it stands, and the caret stays where the words go on.
      const { end } = selection.current;
      // (The same name once more in the text is another question; the other names asked about stay asked about.)
      asked.current.delete(mention.query);
      if (name === mention.query) {
        const { text: was, tags: held, removals } = current.current;
        setDraft({ text: was, tags: [...held, { id, start: mention.start, length: name.length + 1 }].sort((a, b) => a.start - b.start), removals });
        setTold(`已提到 ${name}`);
      } else {
        // (What is written was my 备注名 for them: their own name in its place is an edit like any, and undo gives back what I typed.)
        picking.current = { id, start: mention.start, length: name.length + 1, text: `@${name}` };
        insert(`@${name}`, mention);
        caretAfter.current = end >= mention.end ? end + name.length - mention.query.length : end;
      }
      setMention(null);
      return;
    }
    picking.current = { id, start: mention.start, length: name.length + 1, text: `@${name}` };
    replace(`@${name} `, mention);
  };
  const openMentions = () => {
    if (mention) { setMention(null); return; }
    const range=selection.current;
    const prefix = range.start > 0 && !/\s/.test(text[range.start-1]) ? " @" : "@";
    insert(prefix, range);
    const cursor=range.start+prefix.length;
    detect(current.current.text,cursor); setEmojiOpen(false);
    requestAnimationFrame(()=>{focusField(inputRef.current);inputRef.current?.setSelectionRange(cursor,cursor);});
  };
  /** A press on a button of the footer leaves the focus in the box I write in: several go off or away as they are pressed (发送, an ×), and the focus
      with them. (In design 3 ui/composerKeyboard.js holds a press anywhere on the footer.) */
  const holdFocus = e => {
    if (e.target.closest?.("button") && keepsFocus(e, inputRef.current)) e.preventDefault();
  };
  const send = () => {
    if(!canSend) return;
    // With an IME composition still open (a tap on 发送): what is left of a tag it cut into goes first (fix round 2, M-3).
    const ready = settleEdits(current.current);
    // The words, their picked mentions, the quote and the chips: one message (the chips and the quote clear at once, in the data layer).
    // (The card chosen for it, while it is open; else an ordinary message — and a card that has ended lets go of the composer.)
    const errandReplyOf = chipOn ? question.replyTo : null;
    // (A member's name typed in full is that member, as one picked from the list is: also my 备注名 for them, which goes out as their own name.)
    const picked = ready.tags.filter(t => !t.broken);
    const names = people.filter(ownName).flatMap(id => [{ id, name: entity(state, id).displayName }, { id, name: entity(state, id).remark }]).concat(all ? [{ id: conv.id, name: ALL }] : []);
    const shared = picked.length >= MENTION_LIMIT ? null : sharedName(ready.text, picked, names, asked.current);
    if (shared) {
      const { ids, start, length } = shared;
      const name = ready.text.slice(start + 1, start + length);
      asked.current.add(name);
      if (ready.caret !== null) caretAfter.current = ready.caret;
      setDraft(ready);
      setActive(-1);
      setEmojiOpen(false);
      setMention({ start, end: start + length, query: name, among: ids });
      setTold(sharedText(ids.length, name));
      return;
    }
    const typed = typedNames(ready.text, picked, names);
    const { text: going, tags: mentions } = rewritten(ready.text, [...picked, ...typed], t => typed.includes(t) ? `@${ownName(t.id)}` : ready.text.slice(t.start, t.start + t.length));
    const sending = actions.sendStaged(conv.id, going, { mentions, ...(errandReplyOf ? { errandReplyOf } : {}) });
    if (replyEnded) actions.setReplyTo(conv.id, null);
    const from = conv.id;
    if (chips.length > 0) Promise.resolve(sending).then((res) => { if (res?.ok && shown.current === from) setTold("已发送"); });
    picking.current = null;
    asked.current.clear();
    // (The box is empty now: whatever composition was open is over, whether or not the browser says so. m-9.)
    composition.current = false;
    setDraft({ text: "", tags: [], removals: [] }); saveDraft();
    setStaleNote("");
    selection.current={start:0,end:0};
    setMention(null);setEmojiOpen(false);
  };
  /** Where the caret was when a key that moves it went down (`settleCaret` takes it to the far edge of a tag it entered). */
  const keyFrom = useRef(null);
  const keyDown = e => {
    // (Words that only stand here to be read: the keys are the page's.)
    if(composing(e) || disabled) return;
    // Leave Return to the textarea, even with the mention picker open: on a phone there is no Shift+Return to
    // fall back on. The browser inserts the break at the selection and keeps its own history for Undo.
    if(onScreen && isEnter(e)) return;
    if(["ArrowLeft","ArrowRight","ArrowUp","ArrowDown","Home","End","PageUp","PageDown"].includes(e.key)) keyFrom.current = e.currentTarget.selectionStart;
    if(isEscape(e)) {setMention(null);setEmojiOpen(false);return;}
    if(mention && !e.shiftKey && ((isEnter(e) && matches[selected]) || ["ArrowDown","ArrowUp","Tab"].includes(e.key))) {
      if(e.key==="Tab" && !matches[selected]) {setMention(null);return;}
      e.preventDefault();
      if(e.key==="ArrowDown") setActive((selected+1)%Math.max(1,matches.length));
      else if(e.key==="ArrowUp") setActive((Math.max(selected,0)-1+matches.length)%Math.max(1,matches.length));
      else if(matches[selected]) chooseMention(matches[selected]);
      return;
    }
    // (Return held down sends nothing: it may be the one that opened this chat, over a draft, or brought words here.)
    if(isEnter(e) && !e.shiftKey) {e.preventDefault();if(!e.repeat) send();return;}
    // A tag deletes as a unit: the browser's own Backspace (Delete) takes the selection, so all of the tag is selected first.
    if((e.key==="Backspace" || e.key==="Delete") && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const el = e.currentTarget;
      if (el.selectionStart !== el.selectionEnd) return;
      const tag = e.key==="Backspace" ? tagEndingAt(tags, el.selectionStart) : tagStartingAt(tags, el.selectionStart);
      if (!tag) return;
      el.setSelectionRange(tag.start, tag.start + tag.length);
      selection.current = { start: tag.start, end: tag.start + tag.length };
    }
  };
  const ownStage = useStageFiles(conv, block);
  const stageFiles = stageThrough ?? ownStage;
  // The same file input can pick the same file again; the pick is handed over and forgotten.
  const picked = e => { const list = [...e.target.files]; e.target.value = ""; stageFiles(list); };
  const paste = e => {
    // Any file on the clipboard is staged, not only pictures and videos (design 2026-12-01 §5).
    const files = [...(e.clipboardData?.files ?? [])];
    if (files.length === 0) return;
    // Text on the clipboard as well (copied from a page or a document): it still pastes into the box.
    const words = e.clipboardData.getData?.("text/plain");
    if (!words) e.preventDefault();
    stageFiles(files);
  };
  const sendNote = tooLong ? `消息最多 ${TEXT_LIMIT} 字，当前 ${length} 字，请删减后再发送` : invisible ? "消息里没有看得见的文字，无法发送" : null;
  // Why the chips hold 发送 back (still uploading, failed, more than the site allows a message), or null.
  const chipsHold = staged?.block ?? null;
  // (A reply to a person's question is text: with its chip on, staged files hold 发送 until the chip or the files go.)
  const replyHold = chipOn && chips.length > 0 ? (answerOnly ? ANSWER_TEXT_ONLY : REPLY_TEXT_ONLY) : null;
  const canSend = !disabled && !tooLong && !invisible && chipsHold === null && replyHold === null && (!answerOnly || chipOn) && (Boolean(body) || Boolean(staged?.ready));
  const removeChip = () => {
    actions.setReplyTo(conv.id, null);
    // (Its × is gone: the box takes the focus, never the page.)
    focusField(inputRef.current);
  };
  const removeQuote = e => {
    // (The same, but a finger's press, a click with a `detail`, brings no keyboard up.)
    if (!onScreen || e.detail === 0) focusField(inputRef.current);
    setReplyTo(null);
  };
  // Sending is impossible (a deleted Agent, a group left, a block, a question over, ...: `block`): the reason is said once, by the notice above the
  // messages (or by the question's card: `saidThere`), and nothing here is offered — no tools, no box, no send button (one rule for every reason; the hooks above all ran). But what I wrote
  // before I knew stands where I wrote it, to read and to take along: an answer to a person's question goes on to our own chat (under what already
  // stands in its box, and not sent), what an owner wrote in the thread of an errand that is over to the chat with their own Agent, anything else,
  // or where that chat is shut too, to the clipboard.
  const words = text.trim() !== "";
  /** Who to go on with where this chat is over: who asked me, or my own Agent whose errand I watched. */
  const nextId = !disabled ? null : question !== null ? (question.replyTo !== null || block.saidThere ? conv.errand.ownerId : null) : block.over ? watchedAgent(state, conv) : null;
  const next = openChatWith(state, nextId);
  const openNext = () => dispatch({ type: "nav/openConv", convId: next.id });
  if (disabled && !words && chips.length === 0) {
    // (The question, or the errand, was all there was here: what to do next stands where the box was, whatever the notice above says besides.)
    const line = !block.saidThere && !block.over ? null : next ? askedNext({ a: nameOf(state, nextId) }) : question !== null ? NOTHING_ASKED(question.names) : null;
    if (line === null) return null;
    return <footer className="composer"><div className="errand-foot">
      <p className="errand-foot-state">{line}</p>
      {next && <Btn onClick={openNext}>发消息</Btn>}
    </div></footer>;
  }
  const copy = copyAction(dispatch, text);
  const dropWords = () => {
    setDraft({ text: "", tags: [], removals: [] }); saveDraft();
    setReplyTo(null);
  };
  const handOn = () => {
    actions.handWords(next.id, { text });
    dropWords();
    openNext();
  };
  // (The box is only to be read here: without this the row in the list would say 草稿 for good.)
  const deleteWords = () => {
    const deleted = { text, mentions: tags, replyToSeq: quoteSeq, errandReplyOf: question?.replyTo };
    dropWords();
    dispatch({ type: "toast", text: "已删除", undo: () => actions.handWords(conv.id, deleted) });
  };
  return <footer className="composer" ref={rootRef} onMouseDown={holdFocus} onKeyDown={e=>{if(isEscape(e)){closeEmoji();setMention(null);}}}>
    {!disabled && replyTo && <div className="reply-chip"><span>{replyTo.from===null?"回复":`回复 ${senderName(state,replyTo.from)}`}：{quoteWords(state,replyTo)}</span><IconBtn label="取消回复" onClick={removeQuote}><X size={14}/></IconBtn></div>}
    {chipOn && <div className="reply-chip errand-reply-chip"><span>{replyChip(question.names)}</span>{!answerOnly && <IconBtn label={replyChipRemove(question.names)} onClick={removeChip}><X size={14}/></IconBtn>}</div>}
    {chips.length > 0 && <StagedChips conv={conv} items={chips} inputRef={inputRef} />}
    {!disabled && <div className="composer-tools">
      <div className="menu-anchor" ref={emojiAnchor}>
        <IconBtn ref={emojiButton} label="表情" data-takes-focus="" aria-expanded={emojiOpen} aria-controls="emoji-picker" onClick={()=>{setEmojiOpen(!emojiOpen);setMention(null);}}><Smile size={22}/></IconBtn>
        {emojiOpen && <div className="emoji-picker" id="emoji-picker" role="dialog" aria-label="选择表情" ref={emojiPicker}>
          <div className="emoji-heading"><strong>表情</strong><IconBtn label="关闭表情" onClick={closeEmoji}><X size={16}/></IconBtn></div>
          <div className="emoji-tabs" role="tablist" aria-label="表情分类">{Object.keys(EMOJI).map(c=><button key={c} type="button" role="tab" aria-selected={category===c} onClick={()=>setCategory(c)}>{c}</button>)}</div>
          <div className="emoji-grid">{EMOJI[category].map(emoji=><button key={emoji} type="button" aria-label={`插入表情 ${emoji}`} onClick={()=>replace(emoji)}>{emoji}</button>)}</div>
        </div>}
      </div>
      {/* (Only an answer to an open card may be sent here: it is text, so no file is offered.) */}
      {!answerOnly && <>
      <IconBtn label="发送图片或视频" data-takes-focus="" onClick={()=>imagePicker.current?.click()}><Image size={22}/></IconBtn>
      <IconBtn label="发送文件" data-takes-focus="" onClick={()=>filePicker.current?.click()}><Paperclip size={22}/></IconBtn>
      <input ref={imagePicker} type="file" accept="image/*,video/*" multiple hidden tabIndex={-1} aria-label="选择图片或视频" onChange={picked}/>
      <input ref={filePicker} type="file" multiple hidden tabIndex={-1} aria-label="选择文件" onChange={picked}/>
      </>}
      {people.length>0 && <IconBtn label="@ 会话成员" aria-expanded={Boolean(mention)} onClick={openMentions}><AtSign size={22}/></IconBtn>}
    </div>}
    {(!disabled || words) && <div className="composer-row">
      <div className="composer-input" ref={inputBox}>
        {!disabled && <div className="composer-resize" role="separator" aria-label="拖拽输入框上边框调整高度" aria-orientation="horizontal" aria-valuemin={56} aria-valuemax={maxHeight()} aria-valuenow={height} tabIndex={0} title="拖拽输入框上边框调整高度；双击恢复"
          onPointerDown={e=>{if(e.button!==0)return;e.preventDefault();setMention(null);setEmojiOpen(false);e.currentTarget.setPointerCapture(e.pointerId);drag.current={y:e.clientY,from:edge()};}}
          onPointerMove={e=>{if(drag.current)moveEdge(drag.current.from,drag.current.y-e.clientY);}}
          onPointerUp={e=>{drag.current=null;if(e.currentTarget.hasPointerCapture(e.pointerId))e.currentTarget.releasePointerCapture(e.pointerId);}}
          onPointerCancel={()=>{drag.current=null;}}
          onDoubleClick={()=>setHeight(64)}
          onKeyDown={e=>{if(["ArrowUp","ArrowDown","Home","End"].includes(e.key)){e.preventDefault();if(e.key==="Home")setHeight(56);else if(e.key==="End")setHeight(maxHeight());else moveEdge(edge(),e.key==="ArrowUp"?20:-20);}}} />}
        {mention && !disabled && <div className="mention-picker" ref={mentionPicker} id="mention-picker" role="listbox" aria-label="选择要提及的成员">
          <div className="mention-heading">{mention.among ? sharedText(matches.length, mention.query) : <>提及会话中的成员 {!onScreen && <small>↑↓ 选择 · Enter 确认</small>}</>}</div>
          {full ? <p className="mention-empty">{MENTIONS_FULL_TEXT}</p> : !matches.length && <p className="mention-empty">没有匹配的成员</p>}
          {matches.map((id,i)=><button key={id} id={`mention-${id}`} role="option" aria-selected={i===selected} type="button" onMouseDown={e=>e.preventDefault()} onClick={()=>chooseMention(id)}>
            {id===conv.id ? <><ConvAvatar conv={pictureConv(state,conv)} size={28}/><span><strong>{ALL}</strong><small>提醒群里每个人</small></span></> : <><Avatar id={id} size={28}/><span><strong>{nameOf(state,id)}</strong><small>{isAgent(state,id)?<>{`${entity(state,id).handle} · Agent`}{externalOf(state,id)&&<>{" · "}<ExternalMark id={id}/></>}{` · 主人：${nameOf(state,ownerOf(state,id))}${state.agents[id].paused?" · 已暂停":""}`}</>:entity(state,id)?.handle}</small></span></>}
          </button>)}
        </div>}
        <div className={`composer-field${disabled ? " composer-field-off" : ""}`} style={{"--least":`${height}px`}}>
          {/* The tags, drawn behind the box's own text: the same text, transparent, with each tag's range as a tag. The box is as high as this
              layer's words are (styles.css `.composer-field`), so it grows and shrinks with them, in every browser and without being measured. */}
          <div className="composer-mirror" ref={mirrorRef} aria-hidden="true">
            {mentionSegments(text, tags).map((part, i) => part.mention ? <span key={i} className="mention-chip">{part.text}</span> : <React.Fragment key={i}>{part.text}</React.Fragment>)}
            {/* A textarea keeps a line for its caret after a final line break and a div does not: that line, and only then
                (after a final space that hangs past the edge, the character would start a line the textarea does not have). */}
            {text.endsWith("\n") && "\u200b"}
          </div>
          <textarea ref={inputRef} rows={1} enterKeyHint={onScreen ? "enter" : undefined}
            value={text} readOnly={disabled} placeholder={conv.myRole==="observer"?"以主人的身份发言":conv.type==="group"?"发送消息，或 @ 会话成员":"发送消息"} aria-label={disabled?"没有发出去的话":"消息内容"} aria-autocomplete="list" aria-controls={mention&&!disabled?"mention-picker":undefined} aria-expanded={Boolean(mention)&&!disabled} aria-activedescendant={mention&&matches[selected]?`mention-${matches[selected]}`:undefined} aria-describedby={tags.length>0?tagsId:undefined}
            onChange={e=>{const kept=changed(e.target.value,e.nativeEvent?.inputType);const caret=kept===e.target.value?e.target.selectionStart:caretAfter.current;const end=kept===e.target.value?e.target.selectionEnd:caret;detect(kept,caret,end,current.current.tags);}}
            onSelect={e=>{selection.current={start:e.target.selectionStart,end:e.target.selectionEnd};}}
            onMouseUp={e=>settleCaret(e.currentTarget)}
            onScroll={e=>{if(mirrorRef.current)mirrorRef.current.scrollTop=e.currentTarget.scrollTop;}}
            onCompositionStart={()=>{composition.current=true;}}
            onCompositionEnd={compositionEnded}
            onBlur={()=>{if(composition.current)compositionEnded();}}
            onClick={e=>settleCaret(e.currentTarget)} onKeyDown={keyDown} onPaste={paste}
            onKeyUp={e=>{const from=keyFrom.current;keyFrom.current=null;if(!composing(e) && ["ArrowLeft","ArrowRight","ArrowUp","ArrowDown","Home","End","PageUp","PageDown"].includes(e.key))settleCaret(e.currentTarget,from);}}/>
        </div>
        <ul className="sr-only" id={tagsId}>{tags.map(t=><li key={`${t.start}:${t.id}`}>{`提到 ${mentionName(text.slice(t.start,t.start+t.length))}`}</li>)}</ul>
        <p className="sr-only" aria-live="polite"><span key={told.n}>{told.text}</span></p>
      </div>
      {/* Unavailable as `aria-disabled` (a screen reader hears it so), not `disabled`: a disabled button gets no mousedown to hold, and a press on it took the
          focus from the box and closed a phone's keyboard; its click is refused by `send`. Pressed by a key, the focus was on it: the next words are for the box. */}
      {!disabled && <Btn variant="primary" className="send" aria-disabled={!canSend || undefined} reason={sendNote ?? chipsHold ?? replyHold} onClick={()=>send()}
        onKeyDown={e=>{if(isEnter(e)||e.key===" "){e.preventDefault();if(!e.repeat){send();focusField(inputRef.current);}}}}>发送</Btn>}
    </div>}
    {disabled ? <div className="errand-foot">
      <p className="errand-foot-state" role="status">{unsentText({ ended: replyEnded, words, files: chips.length > 0, goesOn: next !== null })}</p>
      {words && <div className="errand-foot-actions">
        <Btn onClick={deleteWords}>删除</Btn>
        <Btn onClick={next ? handOn : copy.run}>{next ? cardTo({ y: nameOf(state, nextId) }) : copy.label}</Btn>
      </div>}
    </div> : <>
      {chipsHold && <p className="composer-hint">{chipsHold}</p>}
      {replyHold && <p className="composer-hint">{replyHold}</p>}
      {replyEnded && question.openId === null && (text !== "" || refill) && <p className="composer-hint" role="status">{QUESTION_ENDED}</p>}
      {staged?.notice && <p className="composer-hint">{staged.notice.text}</p>}
      {staleNote && <p className="composer-hint">{staleNote}</p>}
      {(sendNote || !onScreen) && <p className="composer-hint">{sendNote?<span className="failed">{sendNote}</span>:"Enter 发送 · Shift+Enter 换行"}</p>}
      {note && <p className="composer-hint" role="status">{note}</p>}
    </>}
  </footer>;
}

/** What a staged file is, as its chip names it. */
const chipKind = (mime) => (mime?.startsWith("image/") ? "图片" : mime?.startsWith("video/") ? "视频" : "文件");
/** Where a chip's upload is, in words: waiting, uploading with its percent, uploaded, or failed and why. */
function chipState(item) {
  if (item.status === "failed") return `上传失败：${item.text}`;
  if (item.status === "done") return "已上传";
  if (item.status === "uploading") return `上传中 ${Math.round((item.progress ?? 0) * 100)}%`;
  return "等待上传";
}
/** The picture, or a file's mark: also for one that cannot be drawn. */
function ChipThumb({ src }) {
  const { fault, onError } = usePictureLoad(src);
  return src && !fault ? <img src={src} alt="" onError={onError} /> : <FileText className="staging-icon" size={24} />;
}
const chipRetries = (item) => item.status === "failed" && !retryHopeless(item.error);

/**
 * The staged files of `conv` (design 2026-12-01 §5): a row of chips above the box, in order, scrolling sideways (styles/staging.css).
 * Each is a picture's thumbnail or a file's mark, its name and where its upload is; a failed one in the error colour, with its reason,
 * 重试 (when it can help) and ×. A screen reader hears the row as 「待发送的附件，共 N 个」 and each chip whole (「图片 photo.jpg，2.1 MB，
 * 上传中 40%」). × removes it (its upload in flight is aborted) and hands the focus to the next ×, else to the box.
 */
function StagedChips({ conv, items, inputRef }) {
  const { actions } = useStore();
  /** The chip whose × takes the focus once a removed chip has gone (null: nothing to move). */
  const focusNext = useRef(null);
  const row = useRef(null);
  useLayoutEffect(() => {
    const next = focusNext.current;
    if (next === null) return;
    focusNext.current = null;
    focusField(row.current?.querySelector(`[data-chip="${CSS.escape(next)}"] .staging-remove`) ?? inputRef.current);
  });
  const remove = (key) => {
    const next = items[items.findIndex((i) => i.key === key) + 1]?.key ?? null;
    // (After the last chip the row goes with it: the box takes the focus now.)
    if (next === null) focusField(inputRef.current);
    focusNext.current = next;
    actions.unstage(conv.id, key);
  };
  return (
    <ul className="staging-chips" ref={row} aria-label={`待发送的附件，共 ${items.length} 个`}>
      {items.map((item) => (
        <li key={item.key} className={`staging-chip ${item.status}`} data-chip={item.key}>
          <span className="sr-only">{`${chipKind(item.mime)} ${item.name}，${formatSize(item.size)}，${chipState(item)}`}</span>
          <span className="staging-thumb" aria-hidden="true">
            <ChipThumb key={item.thumb} src={item.thumb} />
          </span>
          <span className="staging-text" aria-hidden="true">
            <span className="staging-name">{item.name}</span>
            <span className="staging-state">{item.status === "failed" ? item.text : item.status === "uploading" ? `${Math.round((item.progress ?? 0) * 100)}%` : item.status === "done" ? "已上传" : "等待上传"}</span>
          </span>
          {item.status === "uploading" && <progress className="staging-progress" max={100} value={Math.round((item.progress ?? 0) * 100)} aria-hidden="true" />}
          {chipRetries(item) && (
            <button type="button" className="staging-retry" aria-label={`重试 ${item.name}`} onClick={() => actions.retryStaged(conv.id, item.key)}>
              重试
            </button>
          )}
          <button type="button" className="staging-remove" aria-label={`移除 ${item.name}`} title={`移除 ${item.name}`} onClick={() => remove(item.key)}>
            <X size={14} aria-hidden="true" />
          </button>
        </li>
      ))}
    </ul>
  );
}
