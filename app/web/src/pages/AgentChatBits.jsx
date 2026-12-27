// The parts of a conversation with one of my Agents that a human chat does not have: its text (ui/AgentText.jsx, for
// stored and streaming replies), the folded thinking, the reply being written, the failed reply's status line, the persona
// proposal card, the new-topic confirmation and divider, and the image hint. In a group (batch 2C): each Agent's reply
// being written (never streamed), my Agent's status line, someone else's Agent's 暂时无法回复, and 让 Agent 停下. Each
// shows what the view model says (`conv.run`, `conv.stream`, `conv.agentRuns`, `msg.proposal`…); none of them derives it
// again from the model.
import { useMounted } from "../ui/lifecycle.js";
import React, { useEffect, useReducer, useRef, useState } from "react";
import { useStore } from "../data/store.jsx";
import { ANOTHER_MODEL_HELPS, MODEL_GONE, ON_ITS_PROVIDER, OVER_ONCE_RETRYABLE, noQuotaText, runFailureText } from "../data/errorTexts.js";
import { isPast } from "../data/deadline.js";
import { providerAbilities } from "../data/model.js";
import { ENDED_IN_GROUP, externalFailureText, retryOffered } from "../data/viewmodel.js";
import { ACTIVITY_ASK } from "../data/errandCopy.js";
import { notKeptLine } from "../data/memoryPhrases.js";
import { agentDeleted, nameOf, ownerOf, publishBlock } from "../state/selectors.js";
import { useUp } from "../state/appHistory.js";
import { GrowingText, StreamingAgentText } from "../ui/AgentText.jsx";
import { CitesContext } from "../ui/cites.jsx";
import { PictureWaitBox } from "../ui/PictureWait.jsx";
import { TypingStatus } from "../ui/AiTypingIndicator.jsx";
import { useBubbleMenu } from "../ui/BubbleMenu.jsx";
import { DRAWING_LINE, PICTURE_BOX_AFTER_MS, PICTURE_USUAL_MS, pictureArrives, pictureStage } from "../ui/pictureTiming.js";
import { firstChars } from "../ui/graphemes.js";
import { REVEAL_END_MS, REVEAL_FINISH_MS } from "../ui/reveal.js";
import { useGrowOnOpen } from "../ui/useGrowOnSize.js";
import { Avatar, Btn, Field, IconBtn, Modal, Notice, Reason, Tag, focusInvalid } from "../ui/primitives.jsx";
import { refusalText, settled, useAction, useNow } from "./useAction.js";
import { useJumpTo } from "./useJumpTo.js";
import { copiedText, wordActions } from "./messageActions.js";
import { PROVIDERS_PAGE, agentLevel, hasBalance, modelKey, openModelChoice, siteModelOf } from "./ModelPicker.jsx";
import { MessageCirclePlus, RotateCw, Sparkles, Square, X } from "../icons.js";
import { PERSONA_MAX, chars, profileProblems } from "./agentProfile.js";

/** What a paused Agent's owner is told, in its chat and on its page: whom the pause covers, and that what came meanwhile stays unanswered. */
export const AGENT_PAUSED_TEXT = "已暂停全部会话，这期间的消息不会补回复。";

/** Over the composer of my paused Agent's chat: that it is paused, and the way back, by what its page's button uses. */
export function PausedNotice({ agentId }) {
  const { actions } = useStore();
  const { busy, run } = useAction();
  const resume = () => run("pause", () => settled(actions.resumeAgent(agentId)), refusalText);
  return (
    <Notice tone="pause" action={<Btn small variant="primary" disabled={busy !== null} onClick={resume}>{busy ? "处理中…" : "恢复"}</Btn>}>
      {AGENT_PAUSED_TEXT}
    </Notice>
  );
}
/** Under the composer when an image goes to an Agent whose model cannot see images. */
export const IMAGE_HINT = "当前模型看不到图片，只会知道文件名";

/** A proposal's 称呼 (the form's 怎么称呼你) and each of its 关于你 items, as the service checks them. */
const APPELLATION_MAX = 20;
const ABOUT_ITEM_MAX = 100;

/** Whether the Agent's model sees images: true or false, or null when that is not known here (no model, not loaded). */
export function seesImages(state, model) {
  if (!model) return null;
  if (model.source === "site") return siteModelOf(state, model.id)?.vision ?? null;
  const listed = state.providers[model.providerId]?.models.find((m) => m.name === model.model);
  return listed ? providerAbilities(listed).vision : null;
}


export { AgentText, StreamingAgentText } from "../ui/AgentText.jsx";

/**
 * Ends a reply being written (or its thinking) of which only the first part is kept and shown (model.js STREAM_CHARS).
 * It promises nothing about the stored reply: the service keeps a reply's first part only, too.
 */
export const STREAM_CUT_NOTE = "（内容较长，仅显示开头部分）";
const StreamCutNote = () => <span className="md-note">{STREAM_CUT_NOTE}</span>;

/**
 * A stored reply's thinking, under 思考过程: folded above the answer, opened only by the reader. `startOpen` (read once,
 * when it is first shown): it takes the place of a bubble whose thinking the reader had open, and stays open — the
 * reader keeps their place; shown again later (the conversation left and opened again, a reload) it is folded.
 */
export function Thinking({ text, startOpen = false }) {
  const [open, setOpen] = useState(startOpen);
  if (!text) return null;
  return (
    <ThinkingFold open={open} onOpen={setOpen} summary="思考过程">
      {text}
    </ThinkingFold>
  );
}
/** A thinking under its `summary`; `onOpen(open)`: the reader opened it, or folded it again. */
function ThinkingFold({ open, onOpen, summary, children }) {
  const [box] = useGrowOnOpen(open);
  // (Every toggle that differs from what is rendered is the reader's; the one a fold made again open fires matches it.)
  return (
    <details className="thinking" open={open} ref={box} onToggle={(event) => onOpen(event.currentTarget.open)}>
      <summary>{summary}</summary>
      <div className="thinking-text">{children}</div>
    </details>
  );
}

export const Dots = () => (
  <span className="dots" aria-hidden="true">
    <i />
    <i />
    <i />
  </span>
);

/**
 * A reply's status before any of its text, or under it while its tool runs: what it is doing (`status`: `{ label, icon, after }` — the
 * status line, ui/AiTypingIndicator.jsx), 正在回复… when nothing else is said; null — the dots alone (what it does is said above it).
 */
function Writing({ status = REPLYING }) {
  if (!status) return <Dots />;
  return <TypingStatus label={status.label} icon={status.icon} after={status.after} />;
}

/** What a reply says while its tool runs, by the kind of the tool's work (a run's `activity`; `ask`: an errand, 托办, data/errandCopy.js). */
const ACTIVITY_LINES = { search: "正在查聊天记录…", file: "正在看文件…", time: "正在看时间…", web: "正在上网查找…", ask: ACTIVITY_ASK, image: DRAWING_LINE, table: "正在做表格…", document: "正在写文档…", pdf: "正在排 PDF…" };
/**
 * The icon its status line shows for each kind (the indicator's: think | search | read | write | code), chosen here rather than guessed
 * from the words: looking something up is `search`, a file `read`, an errand's request being drafted, a picture or a table being made `write`; the
 * time is no work of its own to picture, so the plain `think`.
 */
const ACTIVITY_ICONS = { search: "search", file: "read", time: "think", web: "search", ask: "write", image: "write", table: "write", document: "write", pdf: "write" };
/** The line for `activity` (`search`, `file`, `time`, `web`, `ask`, `image`: a picture being made, `table` / `document` / `pdf`: a file), or null for none — or for a kind this page does not know. */
export const activityLine = (activity) => (typeof activity === "string" && Object.hasOwn(ACTIVITY_LINES, activity) ? ACTIVITY_LINES[activity] : null);
/** The status line for `activity` (`{ label, icon }`), or null for none. */
const activityStatus = (activity) => {
  const label = activityLine(activity);
  return label === null ? null : { label, icon: ACTIVITY_ICONS[activity] };
};
/** A reply that writes, before its first piece of text (and with nothing else to say). */
const REPLYING = Object.freeze({ label: "正在回复…", icon: "write" });
/** The same while it is tried again by itself, no answer having come the time before (`run.again`: its owner's page alone is told). */
const TRYING_AGAIN = Object.freeze({ label: "没等到模型的回应，正在重试…", icon: "think" });
// Thinking back belongs to the owner alone. It is a choice on the bubble in the Agent's own chat (`activity="gist"`),
// deliberately absent from ACTIVITY_LINES: those are the activities a run can say to everyone, in a group too.
const THINKING_BACK = Object.freeze({ label: "正在整理前面的对话…", icon: "think" });

/**
 * What the waiting box of a picture being drawn says under it, by how long it has been drawing (ui/pictureTiming.js `pictureStage`): what
 * is true of it — it is drawing, and how long that usually takes; past the usual time, that it is taking longer. The page's own status,
 * never the Agent's words.
 */
const PICTURE_STAGE_LINES = { usual: `${ACTIVITY_LINES.image} 一般十几秒到半分钟`, long: "比平时久一点，还在画" };
export const pictureStageLine = (elapsedMs) => PICTURE_STAGE_LINES[pictureStage(elapsedMs)];
/** The box's stage `line` and the whole `seconds` it has drawn as the line under the box (`12 秒`, as 正在思考… counts), or null for none. */
const drawingStatus = (line, seconds) => (line ? { label: line, after: seconds > 0 ? ` ${secondsText(seconds)}` : "" } : null);

/** Whole seconds as the thinking lines say them: `59 秒`, and from a minute on `2 分 05 秒` (a model may think for many). */
const secondsText = (seconds) => (seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${String(seconds % 60).padStart(2, "0")} 秒`);

const THINKING = "正在思考…";
/** What a reply that thinks says before its text: 正在思考…, then how long it has been thinking (`secondsText`). */
export const thinkingLine = (seconds) => (seconds > 0 ? `${THINKING} ${secondsText(seconds)}` : THINKING);
/** The same as a status line: its words, and the count after them (plain text: the words do not change every second). */
const thinkingStatus = (seconds) => ({ label: THINKING, icon: "think", after: seconds > 0 ? ` ${secondsText(seconds)}` : "" });

/**
 * The whole seconds since `since` (a time, ms), kept current once a second (at each whole second) while `counting`;
 * no timer otherwise, nor once the component has gone.
 */
export function useThinkingSeconds(since, counting) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!counting) return undefined;
    let timer = null;
    const tick = () => {
      const t = Date.now();
      setNow(t);
      const into = (((t - since) % 1000) + 1000) % 1000;
      timer = setTimeout(tick, 1000 - into);
    };
    tick();
    return () => clearTimeout(timer);
  }, [since, counting]);
  return Math.max(0, Math.floor((now - since) / 1000));
}

/** What the thinking section of a reply that is done thinking says: 思考了 and how long (`secondsText`; at least 1 秒). */
export const thoughtFor = (ms) => `思考了 ${secondsText(Math.max(1, Math.floor(ms / 1000)))}`;

/**
 * When this page saw each reply's moments (by run id), for its thinking seconds — one clock a reply, from its start to
 * its text: `start` (first seen, queued or thinking) and `textAt` (its first piece of text: a time, null before it, or
 * false when it came while its bubble was not shown — a time this page did not see). The service's run carries no
 * times; these survive leaving the conversation and coming back (the bubble is made again), for the newest
 * RUN_CLOCKS_KEPT replies. With them, `thinkingOpen`: whether the reader has that reply's thinking open (folded until
 * the reader opens it, LiveThinking), and its picture's waiting box (`usePictureWait`: `drawFrom`, `boxAt`, `since`, `leftAt`, `madeAt`).
 */
const runClocks = new Map();
const RUN_CLOCKS_KEPT = 50;
function runClock(runId) {
  let clock = runClocks.get(runId);
  if (clock === undefined) {
    clock = { start: Date.now(), textAt: null, thinkingOpen: false, drawFrom: null, boxAt: null, since: null, leftAt: null, madeAt: null };
    runClocks.set(runId, clock);
    if (runClocks.size > RUN_CLOCKS_KEPT) runClocks.delete(runClocks.keys().next().value);
  }
  return clock;
}

/** Whether the reader has (or had, when its bubble gave way) that reply's thinking open. Makes no record. */
export const thinkingLeftOpen = (runId) => runClocks.get(runId)?.thinkingOpen === true;

/**
 * Notes the first piece of a reply's text as this bubble sees it: at the moment it sees it, if it saw the reply without
 * it before (in this showing); otherwise it came while the bubble was not shown (false).
 */
function useRunClock(runId, text) {
  const clock = runClock(runId);
  const watched = useRef({ runId, text: false });
  if (watched.current.runId !== runId) watched.current = { runId, text: false };
  const seen = watched.current;
  if (!text) seen.text = true;
  else if (clock.textAt === null) clock.textAt = seen.text ? Date.now() : false;
  return clock;
}

/**
 * The waiting box of a reply's picture (pictures in chat; ui/PictureWait.jsx) — one rule for the reply being written in an Agent's own
 * conversation (StreamBubble: `key` its run id) and an Agent's row in a group (GroupReplying: its `reply.key`; null for a reply that never
 * drew: nothing; the same key names the drawing's loader, ui/AiImageLoader.jsx) — kept on the reply's record (`runClock` by `key`: a
 * bubble or row made again keeps it): `drawFrom` — when this page first saw its tool drawing (`drawing`: `activity` image); `boxAt` —
 * when the box first showed, once it had been drawing PICTURE_BOX_AFTER_MS (a quick refusal never shows one), with the reply's `since`
 * (where it began) to know its reply by; `madeAt` — when the run first said `picture` (the picture is stored, the reply not posted
 * yet): from then on the box keeps its place, whatever the run says next, until the bubble gives way to the stored reply, whose picture
 * lands in it (ChatView, `arrivingPicture`); `leftAt` — when the drawing explicitly ended without it (`picture_failed`):
 * the box stays, its loader failed (`failed`: its dots fall back, 创作失败 — the owner's wording of 2026-12-15), until the
 * bubble gives way to the stored reply, which carries the failed card in its place (`pictureFailed`; ChatView hands the loader over). A
 * bubble made again later shows the box failed from the start. `activity`: the run's (null while the bubble finishes). `line`: the
 * drawing's stage (`pictureStageLine`), only while it draws — none once it is made or failed (the bubble's own 正在回复… says what
 * follows). Renders again at the moments that change what it shows, and at no other.
 */
export function usePictureWait(key, since, activity) {
  const [, rerender] = useReducer((n) => n + 1, 0);
  // (No key: nothing of a picture is kept for this reply — it never drew. The hooks above and below run all the same.)
  const clock = key === null ? NO_PICTURE : runClock(key);
  const drawing = key !== null && activity === "image";
  const now = Date.now();
  if (drawing && clock.drawFrom === null) clock.drawFrom = now;
  if (drawing && clock.boxAt === null && now - clock.drawFrom >= PICTURE_BOX_AFTER_MS) {
    clock.boxAt = now;
    clock.since = typeof since === "number" ? since : null;
  }
  // A reconnect drops activity, and a render may miss a push altogether. Neither tells how the call ended.
  // Wait for its result or the stored reply's own card. Another attempt in this reply can still succeed.
  if (key !== null && (drawing || activity === "picture")) clock.leftAt = null;
  if (key !== null && activity === "picture" && clock.madeAt === null) clock.madeAt = now;
  if (activity === "picture_failed" && clock.madeAt === null && clock.boxAt !== null && clock.leftAt === null) clock.leftAt = now;
  const failed = clock.leftAt !== null;
  const shown = clock.boxAt !== null;
  const elapsed = drawing ? now - clock.drawFrom : 0;
  let due = null;
  if (drawing && clock.boxAt === null) due = clock.drawFrom + PICTURE_BOX_AFTER_MS;
  else if (drawing && !failed && elapsed < PICTURE_USUAL_MS) due = clock.drawFrom + PICTURE_USUAL_MS;
  useEffect(() => {
    if (due === null) return undefined;
    const timer = setTimeout(rerender, Math.max(0, due - Date.now()));
    return () => clearTimeout(timer);
  }, [due]);
  const line = shown && drawing && !failed ? pictureStageLine(elapsed) : null;
  // How long it has drawn (from when this page first saw it draw), kept current once a second while its line shows.
  const seconds = useThinkingSeconds(clock.drawFrom ?? now, line !== null);
  return { shown, failed, line, seconds };
}

/** What a reply that never drew reads as: no box, ever (never written to). */
const NO_PICTURE = Object.freeze({ drawFrom: null, boxAt: null, since: null, leftAt: null, madeAt: null });

/**
 * The stored reply (`reply`, the newest of the Agent's) that takes the place of `runId`'s bubble (or group row: its `reply.key`), when it
 * takes over the waiting box's loader (ui/pictureTiming.js `pictureArrives`): its picture develops in it, or it is its failed card. Its
 * id, or null — the picture (or the failed card) is then simply there. Makes no record.
 */
export function arrivingPicture(runId, reply, now = Date.now()) {
  const clock = runClocks.get(runId);
  if (!clock || !reply) return null;
  const drawn = { picture: Boolean(reply.picture), failed: reply.pictureFailed === true, seq: reply.seq, since: clock.since, boxAt: clock.boxAt, now };
  return pictureArrives(drawn) ? reply.id : null;
}

/**
 * How much of each reply's text its bubble has shown (by run id), so that a bubble made again — its conversation left
 * and opened again, or a detached window closed, while the reply is written — goes on from there instead of revealing
 * it all again. Forgotten when the reply's bubble gives way to its stored message, its end or a newer reply (ChatView:
 * `forgetRevealed`); the newest REVEALED_KEPT at most. A run id is never used twice, and its text only grows.
 */
const revealedSoFar = new Map();
/**
 * What a reply being written hands its text (ui/cites.jsx `CitesContext`): no citation, and no link to open until it is stored — only
 * then is it said what its run had read, and so which of its links can be opened.
 */
const WRITING_LINKS = Object.freeze({ cites: [], onJump: null, plainLinks: true, writing: true });
const REVEALED_KEPT = 20;
function noteRevealed(runId, upTo) {
  if (!revealedSoFar.has(runId) && revealedSoFar.size >= REVEALED_KEPT) revealedSoFar.delete(revealedSoFar.keys().next().value);
  revealedSoFar.set(runId, upTo);
}
/** The reply's bubble gave way: what it had shown is not kept any more. */
export function forgetRevealed(runId) {
  revealedSoFar.delete(runId);
}

/**
 * The thinking of a reply being written, under `summary`: folded from its first piece, like a stored reply's — also
 * while it still thinks (its header then counts, 正在思考… N 秒). Only the reader opens it, and it stays as the reader
 * left it for that reply: through its text starting, and through this bubble being made again (`kept`: the reply's
 * record, `runClock`). Each piece is appended to its text (GrowingText), opened or not: work for what came, not for
 * all of it.
 */
function LiveThinking({ text, cut, summary, kept }) {
  const [open, setOpen] = useState(kept.thinkingOpen);
  if (!text) return null;
  const toggled = (now) => {
    kept.thinkingOpen = now;
    setOpen(now);
  };
  return (
    <ThinkingFold open={open} onOpen={toggled} summary={summary}>
      <GrowingText text={text} />
      {cut && <StreamCutNote />}
    </ThinkingFold>
  );
}

/**
 * 停止生成 for a reply of mine: the reply of an Agent conversation, or (`agentId`) of my Agent in a group, or somebody else's Agent's answer to
 * what I asked it. The button stays
 * disabled from the press until that run ends (a new run has its own button); a stop that could not be sent says why.
 * `onStopping(true)` at the press, `onStopping(false)` when the stop could not be sent; `disabled`: nothing to stop any more.
 */
function StopButton({ conversationId, agentId = null, runId, disabled = false, onStopping = null }) {
  const { dispatch, actions } = useStore();
  const [stopping, setStopping] = useState(null);
  const stop = async () => {
    setStopping(runId);
    onStopping?.(true);
    const res = await (agentId ? actions.stopRun(conversationId, agentId) : actions.stopRun(conversationId));
    if (res.ok) return;
    // The reply ended meanwhile (nothing to stop), or it is not there any more: nothing to say.
    if (res.error?.code === "no_run" || res.error?.status === 404) return;
    setStopping(null);
    onStopping?.(false);
    dispatch({ type: "toast", text: res.text });
  };
  return (
    <Btn small disabled={disabled || stopping === runId} onClick={stop}>
      <Square size={12} aria-hidden="true" /> 停止生成
    </Btn>
  );
}

/**
 * The reply being written, at the end of the list: its text so far, revealed a little at every frame (ui/reveal.js;
 * the text received is kept as it comes, model.js), its thinking, and 停止生成. Before the first piece of its text it says
 * 正在回复…, or for an Agent that thinks (its reasoning level is not none) 正在思考… and the whole seconds since this page first saw
 * the reply (queued or thinking); while it is tried again by itself, that (`TRYING_AGAIN`). While such a reply's thinking
 * streams, that line heads its thinking instead (the same
 * count, from the same start); once its text starts the header reads 思考了 N 秒 — from that start to its first piece of
 * text; 思考过程 when this page did not see when its text started. The thinking is folded all along, while it thinks
 * too: only the reader opens it, and it stays as the reader left it for that reply (LiveThinking). The stored reply's
 * thinking reads 思考过程 as ever, folded — but open when it takes the place of a bubble whose thinking the reader had
 * open (ChatView, `thinkingLeftOpen`), until the conversation is left. A bubble made again while the reply is written (its
 * conversation left and opened again) shows at once what it had shown, and goes on from there. A press of
 * 停止生成 (until a stop that could not be sent) and a run that is not running any more show everything received at
 * once. A very long reply shows its first part only, and says so under it (what is left of that part is revealed
 * within a moment); the stored reply shows what the service kept, and replaces the bubble the moment it arrives,
 * revealed or not — unless `finishing` (ChatView): its stored message came while some of what it had received was still
 * unrevealed, so the bubble shows that stream (`finishing.stream`, `finishing.run`) to its end within REVEAL_FINISH_MS,
 * 停止生成 disabled, and calls `onFinished()` then. `onReveal(runId, done)` tells ChatView, whenever it changes, whether
 * all the text received is shown. Busy for assistive technology while it grows: the stored reply that replaces it is
 * announced instead (ChatView). While its tool runs (`run.activity`) it says what kind of thing it looks at
 * (`activityLine`: 正在查聊天记录…, 正在看文件…, 正在看时间…) — in place of 正在回复… / 正在思考… before any text, under the
 * text written so far after it. Each of these lines is the reply's status line (`Writing`: an icon for the kind of work, a sheen
 * across its words when they change); the dots alone where what it does is said above it. A picture being drawn (`image`) gets its
 * waiting box above the words, where the stored reply has its picture (`usePictureWait`, ui/PictureWait.jsx): the box's own line then
 * says it is drawing, and with nothing written yet there is no bubble under it — the box is the one sign of the wait (owner, round 5);
 * words written before it stay in their bubble. Its menu (a finger can select nothing in a bubble) has 复制 and 选择文字 for the words that came
 * by the time it opens. A picture made (`picture`) keeps the box until the reply lands in it; a drawing that
 * ends without one fails its loader, and the box stays: the failed card, until the stored reply carries it on.
 */
export function StreamBubble({ conv, finishing = null, onReveal = null, onFinished = null, activity = null }) {
  const { state, dispatch } = useStore();
  const run = finishing ? finishing.run : conv.run;
  const stream = finishing ? finishing.stream : conv.stream;
  const text = stream?.text ?? "";
  const reasoning = stream?.reasoning ?? "";
  // Whether this reply thinks: by the level it runs at (what its model lists, `agentLevel`), not the saved one.
  const agent = state.agents[conv.agentId];
  const thinks = (agent ? agentLevel(state, agent) : "none") !== "none";
  const thinking = thinks && !text;
  const clock = useRunClock(run.id, text);
  const seconds = useThinkingSeconds(clock.start, thinking);
  const [stopped, setStopped] = useState(null);
  const line = thinking ? thinkingLine(seconds) : null;
  let summary = "思考过程";
  if (thinking) summary = line;
  else if (thinks && clock.textAt) summary = thoughtFor(clock.textAt - clock.start);
  // A picture being drawn: its waiting box, the stage said under it — but for a picture drawn again (重新生成, `redraws`): its failed card
  // above waits for it, and the picture comes in this reply's message. A reply known only from a read (a page loaded while it draws) has
  // no place of its own: what is held now is before it.
  const picture = usePictureWait(run.redraws ? null : run.id, run.since ?? conv.lastSeq, finishing ? null : run.activity ?? null);
  // What its tool looks at now, while one runs (a picture's box says it itself).
  const doing = finishing || picture.line ? null : activity === "gist" ? THINKING_BACK : activityStatus(run.activity);
  // (While its thinking streams, the line heads it, folded: the bubble keeps the dots only; so it does for the frame before
  // the first characters of the text of a reply that thought, and — under words written before a drawing — while a picture's box
  // says it is drawing.)
  let status = REPLYING;
  if (doing) status = doing;
  else if (picture.line || (thinking && reasoning)) status = null;
  else if (run.again && !reasoning) status = TRYING_AGAIN;
  else if (thinking) status = thinkingStatus(seconds);
  const waiting = <Writing status={status} />;
  const menu = useBubbleMenu(() =>
    text.trim() ? wordActions(dispatch, { conversationId: conv.id, seq: null, copied: copiedText(state, { text, from: conv.agentId }), drawn: { by: "agent", text } }) : [],
  );
  return (
    <li className="msg theirs streaming" aria-busy="true">
      {/* (No name over it, as over the Agent's messages in its own conversation, a chat between two — state/social.js `isPairChat`: the
          message that takes its place sits where it is. A screen reader hears whose it is.) */}
      <span className="sr-only">{nameOf(state, conv.agentId)}</span>
      <Avatar id={conv.agentId} size={40} />
      <div className="msg-main" {...menu.bind}>
        <LiveThinking key={run.id} text={reasoning} cut={stream?.reasoningCut} summary={summary} kept={clock} />
        {picture.shown && <PictureWaitBox drawKey={run.id} shape={state.pictureSize} status={drawingStatus(picture.line, picture.seconds)} progress={run.progress ?? null} failed={picture.failed} canRetry />}
        {/* (While the box's line says it is drawing and nothing is written yet, the box is the one sign of the wait: no bubble.) */}
        {!(picture.line && !text) && (
          <div className="bubble">
            {text ? (
              <>
                <CitesContext.Provider value={WRITING_LINKS}>
                  <StreamingAgentText
                    key={run.id}
                    text={text}
                    paced
                    ended={Boolean(stream.cut) || Boolean(finishing)}
                    endWithin={stream.cut ? REVEAL_END_MS : REVEAL_FINISH_MS}
                    all={stopped === run.id || (!finishing && run.status !== "running")}
                    resumeAt={revealedSoFar.get(run.id) ?? 0}
                    placeholder={thinks ? <Writing status={null} /> : waiting}
                    onShown={(upTo, length) => {
                      noteRevealed(run.id, upTo);
                      onReveal?.(run.id, upTo >= length);
                      if (finishing && upTo >= length) onFinished?.();
                    }}
                  />
                </CitesContext.Provider>
                {stream.cut && <StreamCutNote />}
                {doing && (
                  <p className="muted">
                    <Writing status={doing} />
                  </p>
                )}
              </>
            ) : (
              waiting
            )}
          </div>
        )}
        <div className="msg-foot">
          <StopButton key={run.id} conversationId={conv.id} runId={run.id} disabled={Boolean(finishing)} onStopping={(on) => setStopped(on ? run.id : null)} />
        </div>
      </div>
      {menu.element}
    </li>
  );
}

/**
 * An Agent's reply being written in a group (`row` of `conv.agentRuns`): its identity line as a finished Agent message has it
 * (name, Agent tag, 主人：<name>), then 正在回复… only — or, while its tool runs (`row.activity`), what kind of thing it
 * looks at (`activityLine`), or, for its owner alone, that it is tried again (`TRYING_AGAIN`) — nothing streams in a group,
 * nor is any thinking shown. Its owner may stop it, and whoever asked for it in their chat with it (`row.run`); nobody else has a control. A reply that draws (`row.reply`) gets the same waiting box as in an Agent's own conversation, under its name
 * line where its stored reply has its picture (`usePictureWait`): every member who sees the row sees it — and while its line says it
 * is drawing, no bubble under it.
 */
export function GroupReplying({ conv, row }) {
  const { state } = useStore();
  const picture = usePictureWait(row.run?.redraws ? null : row.reply?.key ?? null, row.reply?.since ?? null, row.activity ?? null);
  return (
    <li className="msg theirs streaming" aria-busy="true">
      <Avatar id={row.agentId} size={40} />
      <div className="msg-main">
        <div className="msg-meta">
          <strong>{nameOf(state, row.agentId)}</strong>
          <Tag>Agent</Tag>
          <span className="owner">主人：{nameOf(state, ownerOf(state, row.agentId))}</span>
        </div>
        {picture.shown && <PictureWaitBox drawKey={row.reply.key} shape={state.pictureSize} status={drawingStatus(picture.line, picture.seconds)} progress={row.progress ?? null} failed={picture.failed} canRetry={row.mine} />}
        {/* (While the box's line says it is drawing, the box is the one sign of the wait: no bubble.) */}
        {!picture.line && (
          <div className="bubble">
            <Writing status={activityStatus(row.activity) ?? (row.run?.again ? TRYING_AGAIN : REPLYING)} />
          </div>
        )}
        {row.run && (
          <div className="msg-foot">
            <StopButton key={row.run.id} conversationId={conv.id} agentId={row.agentId} runId={row.run.id} />
          </div>
        )}
      </div>
    </li>
  );
}

/** Someone else's Agent could not reply in a group: one muted line, no reason (that is its owner's to know). */
export function GroupUnavailable({ agentId }) {
  const { state } = useStore();
  return (
    <li className="msg-system run-unavailable">
      <span>{nameOf(state, agentId)}暂时无法回复</span>
    </li>
  );
}

/** A reply of my Agent's, or one I asked for, that was stopped before its first word: one quiet line where it would stand, or the page would say nothing of it. */
export function ReplyStopped({ agentId }) {
  const { state } = useStore();
  return (
    <li className="msg-system" role="status">
      <span>已停止，{nameOf(state, agentId)}没有回复</span>
    </li>
  );
}

/**
 * 让 Agent 停下, above a group's composer while its Agents are talking to each other (any member may press it): their
 * calling each other stops until a person speaks. Disabled while the request is on its way; a refusal says why.
 */
export function HaltBar({ conv }) {
  const { dispatch, actions } = useStore();
  const mounted = useMounted();
  const [busy, setBusy] = useState(false);
  const halt = async () => {
    setBusy(true);
    const res = await actions.haltAgents(conv.id);
    if (!mounted.current) return;
    setBusy(false);
    if (!res.ok) dispatch({ type: "toast", text: res.text });
  };
  return (
    <div className="quick-bar">
      <Btn small disabled={busy} onClick={halt}>
        <Square size={12} aria-hidden="true" /> 让 Agent 停下
      </Btn>
    </div>
  );
}

/**
 * One decision at a time on a card or notice (`busy` names it) and the sentence of a refusal (`refusal`, until the next
 * decision). `pending(key, request)` resolves with the answer; `decide(key, request)` also keeps a refusal's text. A
 * refusal's answer is the last thing it does: nothing is set once the component has gone.
 */
export function useDecision() {
  const mounted = useMounted();
  const [busy, setBusy] = useState(null);
  const [refusal, setRefusal] = useState(null);
  const pending = async (key, request) => {
    setBusy(key);
    const res = await request;
    if (mounted.current) setBusy(null);
    return res;
  };
  const decide = async (key, request) => {
    setRefusal(null);
    const res = await pending(key, request);
    if (mounted.current && !res.ok) setRefusal(res.text);
    return res;
  };
  return { mounted, busy, refusal, pending, decide };
}

/**
 * The page's line while a new Agent greets its owner (owner, 2026-12-04): what is happening, in the page's voice — never a message, never
 * the Agent speaking.
 */
export const greetingLine = (name) => `已创建。${name} 正在向你打招呼…`;

/**
 * What a set-up greeting that could not be made adds to the failed-reply line (a greeting is never retried: `run.greets`): how to go on,
 * naming the Agent (never 「它」). An Agent that answers only when called (`mentionOnly`: its `replyMode` is `mention`) starts the set-up
 * only for a message that calls it.
 */
export const greetingFailedNext = (name, mentionOnly = false) => (mentionOnly ? `在消息里 @${name}，就会开始设定。` : `给 ${name} 发一条消息，就会开始设定。`);

/** A quiet hello carries no failure reason. Check whether this model can reply now before suggesting a first message. */
export function EmptyAgentHint({ conv, title }) {
  const { state, actions } = useStore();
  const model = state.agents[conv.agentId]?.model;
  const check = conv.run?.greets && conv.run.status === "cancelled" && model?.source === "site" && siteModelOf(state, model.id)?.tier === "paid";
  useEffect(() => {
    if (check) actions.loadUsage();
  }, [check, actions, conv.run?.id]);
  const balance = state.usage?.balance;
  if (check && typeof balance === "string" && !hasBalance(balance)) {
    return (
      <li className="msg-system run-status">
        <Notice tone="warn" action={<QuotaAction agent={conv.agentId} />}>{noQuotaText({})}</Notice>
      </li>
    );
  }
  return <li className="msg-system"><span>{`和 ${title} 说点什么吧。`}</span></li>;
}

/** Over the box of my Agent that has no model yet: what I write is stored and nothing answers it, so it says so, with the way out. */
export function NoModelNotice({ agent }) {
  const { dispatch } = useStore();
  if (!agent.loaded || agent.model || agent.external) return null;
  return (
    <Notice tone="warn" action={<Btn small onClick={() => openModelChoice(dispatch, agent.id)}>选一个模型</Btn>}>{`还没有给${agent.name}选模型，现在收到消息不会回复。`}</Notice>
  );
}

/**
 * Whether what is left of my points (`usage`, as just read) pays for a reply of a site model of `tier` now. (Not by `canStartFreeReply`: that
 * is true as well where some other model costs nothing.)
 */
const paysFor = (tier, usage) => tier === "none" || hasBalance(usage?.balance) || (tier === "free" && usage?.free?.usedUp === false);

function QuotaAction({ agent }) {
  const { state, dispatch } = useStore();
  const model = state.agents[agent]?.model;
  const canSwitch = model?.source === "site" && state.siteModels.some((m) =>
    m.id !== model.id && (m.tier === "none" || (m.tier === "free" && state.usage?.canStartFreeReply)));
  return canSwitch ? (
    <Btn small onClick={() => openModelChoice(dispatch, agent)}>换一个模型</Btn>
  ) : (
    <Btn small onClick={() => dispatch({ type: "nav", patch: { pane: "main", section: "settings", settingsPage: "usage" } })}>查看用量与余额</Btn>
  );
}

/**
 * Whose the model a failed `run` asked was. The run says it (`run.asked`) once a call of it was admitted; before that only a provider's key
 * can be refused, and anything else is said of the Agent's `model`.
 */
const askedSource = (run, model) =>
  run.asked?.source ?? (run.error === "provider_rejected" || run.error === "address_not_allowed" ? "provider" : (model?.source ?? null));

/**
 * Whether the Agent has another `model` now than the one a failed `run` asked. (Which site model it was is not said when another stood in.)
 * Where what refused is the provider's own (its key, its account, its address), another model of the same provider is no other.
 */
const askedAnother = (run, model) => {
  if (!model) return false;
  if (askedSource(run, model) !== model.source) return true;
  if (ITS_PROVIDERS_OWN.has(run.error) && model.source === "provider" && run.asked?.providerId === model.providerId) return false;
  return Boolean(run.asked?.id ?? run.asked?.model) && modelKey(run.asked) !== modelKey(model);
};
const ITS_PROVIDERS_OWN = new Set(["provider_rejected", "provider_unpaid", "address_not_allowed"]);

/**
 * A failed reply, at the end of the list: not a message (no seq, no avatar, no time, nothing to quote or find). Its
 * sentence, 重试 when trying again may work, where to fix it (its provider's page, another model, usage and balance, the Agent's edit page), and a close
 * control. A retry refused because a reply is already going says nothing (that reply shows as it comes); refused because a new topic began
 * that this page had not heard of, the line goes and a toast says why; any other refusal says why here. It speaks of the model that was asked: once the Agent has another, or points again, what stopped the reply is over
 * and the line only offers to try again. In a group (`agentId`: which of my Agents) the line names the Agent, and also tells of a reply
 * a member halted or whose Agent was taken out of the group — neither can be retried.
 */
export function RunStatusLine({ conv, run, agentId = null }) {
  const { state, dispatch, actions } = useStore();
  const agent = agentId ?? conv.agentId;
  const model = state.agents[agent]?.model;
  const quota = run.error === "no_quota";
  const mounted = useMounted();
  // (A reset time reads 今天 / 明天 from now: kept current while the line is shown.)
  const now = useNow();
  // Points used up: 重试 comes when there are points for it again, by the service's own count, read as the line is shown (I may have been
  // at 用量与余额 meanwhile), when another model is chosen and once the day has turned. Until it is read, none.
  const short = quota && model?.source === "site";
  const [counted, setCounted] = useState(false);
  const turned = isPast(run.resetsAt, now);
  useEffect(() => {
    if (!short) return undefined;
    let here = true;
    actions.loadUsage().then((res) => here && setCounted(res.ok));
    return () => {
      here = false;
    };
  }, [actions, short, model?.id, turned, run.id]);
  const payable = !short || (counted && paysFor(siteModelOf(state, model.id)?.tier, state.usage));
  const [busy, setBusy] = useState(null);
  const [note, setNote] = useState(null);
  const go = (patch) => dispatch({ type: "nav", patch: { pane: "main", ...patch } });
  const act = async (key, work, quiet = () => false) => {
    setBusy(key);
    setNote(null);
    const res = await work();
    if (!mounted.current) return;
    setBusy(null);
    if (!res.ok && !quiet(res.error)) setNote(res.text);
  };
  const offered = retryOffered(conv, state.agents[agent], run) && !ENDED_IN_GROUP.has(run.error) && payable;
  const another = askedAnother(run, model);
  const over = quota ? offered : OVER_ONCE_RETRYABLE.has(run.error) ? run.retryable || another : ANOTHER_MODEL_HELPS.has(run.error) && another;
  // (An external Agent's model is its own product's: nothing to see to or to choose here.)
  const mine = !over && state.agents[agent]?.mine && !state.agents[agent].external;
  // (Refused before a call of it was admitted, the run does not say which provider it was, and the Agent may have another by now: my list of them.)
  const itsProvider = askedSource(run, model) === "provider" ? { ...PROVIDERS_PAGE, providerId: run.asked?.providerId ?? null } : null;
  // The failure this line rendered, by its id; refused because a reply is going, or because nothing of it is left to answer: quiet, but for a
  // new topic begun elsewhere, which nothing on this page says (the line is gone by then: a toast).
  const retry = async () => {
    const pressed = async () => {
      const res = await actions.retryRun(conv.id, agentId, run.id);
      if (res.error?.reason === "new_topic") dispatch({ type: "toast", text: res.text });
      return res;
    };
    await act("retry", pressed, (error) => error?.code === "busy_run" || error?.code === "nothing_to_retry");
  };
  const dismiss = () => act("dismiss", () => (agentId ? actions.dismissRun(conv.id, agentId) : actions.dismissRun(conv.id)));
  return (
    <li className="msg-system run-status">
      <Notice
        tone="warn"
        action={
          <span className="notice-actions">
            {offered && (
              <Btn small variant="primary" disabled={busy !== null} onClick={retry}>
                <RotateCw size={13} aria-hidden="true" /> 重试
              </Btn>
            )}
            {quota && !over && <QuotaAction agent={agent} />}
            {mine && itsProvider && ON_ITS_PROVIDER[run.error] && (
              <Btn small onClick={() => go(itsProvider)}>
                {ON_ITS_PROVIDER[run.error]}
              </Btn>
            )}
            {run.error === "context_too_small" && (
              <Btn small onClick={() => go({ section: "agents", agentId: agent, agentView: "edit" })}>
                修改 Agent
              </Btn>
            )}
            {mine && (run.error === "content_refused" || ANOTHER_MODEL_HELPS.has(run.error)) && (
              <Btn small onClick={() => openModelChoice(dispatch, agent)}>
                {MODEL_GONE.action}
              </Btn>
            )}
            {run.error === "content_refused" && !over && !agentId && (
              <Btn small onClick={() => askNewTopic(dispatch, conv)}>开始新话题</Btn>
            )}
            <IconBtn label="关闭提示" disabled={busy !== null} onClick={dismiss}>
              <X size={16} />
            </IconBtn>
          </span>
        }
      >
        {agentId && (
          <>
            <strong>{nameOf(state, agentId)}</strong>：
          </>
        )}
        {/* (My external Agent's failure in its own words; the site's model words would be false for it — W1 carried K5.) */}
        {externalFailureText(state.agents[agent], run, conv) ?? runFailureText(run, now, askedSource(run, model), offered, over)}
        {run.greets && !quota && <span className="notice-sub">{greetingFailedNext(nameOf(state, agent), state.agents[agent]?.replyMode === "mention")}</span>}
        {note && <span className="notice-sub">{note}</span>}
      </Notice>
    </li>
  );
}

/** A divider where a new topic began (the `topic_reset` notice): nothing before it is sent to the Agent any more. */
export function TopicDivider({ msg }) {
  return (
    <li className="msg-divider" data-msg={msg.id} title={msg.text}>
      <span>新话题</span>
    </li>
  );
}

/** Asks before starting a new topic in the Agent's conversation; then the chat is shown where it began, without the panel it was asked in. */
function NewTopicModal({ conv, onClose }) {
  const { state, actions } = useStore();
  const { busy, run } = useAction();
  const up = useUp();
  const jumpTo = useJumpTo();
  const here = useMounted();
  const panel = useRef(false);
  panel.current = state.nav.detailsOpen;
  const confirm = async () => {
    const res = await run("topic", () => settled(actions.resetTopic(conv.id)), refusalText);
    if (!res.ok || !here.current) return;
    if (panel.current) up();
    onClose();
    jumpTo(conv.id, res.value.message.seq);
  };
  return (
    <Modal
      title="开始新话题"
      onClose={onClose}
      footer={
        <>
          <Btn data-autofocus onClick={onClose}>
            取消
          </Btn>
          <Btn variant="primary" disabled={busy !== null} onClick={confirm}>
            {busy !== null ? "处理中…" : "开始新话题"}
          </Btn>
        </>
      }
    >
      <p>{`之前的对话不会再发给${nameOf(state, conv.agentId)}，聊天记录仍然保留。`}</p>
    </Modal>
  );
}

const askNewTopic = (dispatch, conv) => dispatch({ type: "topic/open", convId: conv.id });

/**
 * That question (`topic/open`), in the shell: it is the chat's, wherever it was asked in it. The button may go under it, as the window is made
 * narrower or the panel is opened; another page, and it goes with the chat.
 */
export function NewTopicHost() {
  const { state, dispatch } = useStore();
  const id = state.topicAsked;
  const { section, convId, pane } = state.nav;
  const conv = id !== null && section === "chat" && convId === id && pane === "main" ? state.convs[id] : null;
  const open = Boolean(conv) && !agentDeleted(state, conv);
  const close = () => dispatch({ type: "topic/close" });
  useEffect(() => {
    if (id !== null && !open) close();
  }, [id, open]);
  return open ? <NewTopicModal conv={conv} onClose={close} /> : null;
}

/**
 * 开始新话题 in the chat with my Agent, until it is deleted: the first thing in its 会话资料 (DetailsPanel.jsx), and its icon in the chat's own head
 * where that has the room (`inHead`: ChatView.jsx).
 */
export function NewTopic({ conv, inHead = false }) {
  const { state, dispatch } = useStore();
  if (conv.type !== "agent" || agentDeleted(state, conv)) return null;
  const ask = () => askNewTopic(dispatch, conv);
  return inHead ? (
    <IconBtn label="开始新话题" className="boxed" onClick={ask}>
      <MessageCirclePlus size={22} />
    </IconBtn>
  ) : (
    <Btn onClick={ask}>
      <MessageCirclePlus size={16} aria-hidden="true" /> 开始新话题
    </Btn>
  );
}

/** A proposal's state: the tag on its card. */
const PROPOSAL_STATUS = {
  open: ["待你确认", "pending"],
  confirmed: ["已采用", "ok"],
  discarded: ["已放弃", "muted"],
  superseded: ["已被新的提议取代", "muted"],
  stale: ["已失效", "warn"],
};
const FOLD_LINES = 5;
const FOLD_CHARS = 240;

/** The first lines of a long persona (null when it is short enough to show whole). */
function foldedText(text) {
  let head = text.split("\n").slice(0, FOLD_LINES).join("\n");
  head = firstChars(head, FOLD_CHARS);
  return head === text ? null : `${head}…`;
}

/** Where a proposal's 关于你 goes on 确认, as the Agent's 使用共用的“关于我” says (memory/about.ts on the service). */
const aboutWhere = (state, agentId) =>
  state.agents[agentId]?.sharedNotes === false ? `确认后，这几条会记进${nameOf(state, agentId)}自己的记忆。` : "确认后，这几条会记进你的「关于我」。";

/** Where the 关于你 items of its card go, as the line of one that was not written names it (`notKept`, memoryPhrases.js `notKeptLine`). */
const aboutRoom = (state, agentId) => (state.agents[agentId]?.sharedNotes === false ? `${nameOf(state, agentId)}自己的记忆` : "「关于我」");

/**
 * The proposal opened in an editor (its 简介 / 擅长领域 / 怎么称呼你 / 关于你 only when it proposes them). Confirming sends only
 * what I changed (nothing changed: no edits), and only that is checked: a value the Agent proposed is the proposal's, not mine.
 * The 称呼 emptied is taken out (怎么称呼你 stays as it is); a 关于你 item emptied or removed is not written. `busy` is the card's:
 * one decision at a time, from the card or from here.
 */
function ProposalEditor({ proposal, name, where, busy, onClose, onConfirm }) {
  const mounted = useMounted();
  const hasIntro = typeof proposal.intro === "string";
  const hasField = typeof proposal.field === "string";
  const hasCall = typeof proposal.appellation === "string";
  const proposedAbout = Array.isArray(proposal.about) ? proposal.about : [];
  const [persona, setPersona] = useState(proposal.persona ?? "");
  const [intro, setIntro] = useState(proposal.intro ?? "");
  const [field, setField] = useState(proposal.field ?? "");
  const [call, setCall] = useState(proposal.appellation ?? "");
  const [about, setAbout] = useState(proposedAbout);
  const [tried, setTried] = useState(false);
  const [refusal, setRefusal] = useState(null);
  const edits = {};
  const body = persona.replace(/\0/g, "").trim();
  if (body !== (proposal.persona ?? "")) edits.persona = body;
  if (hasIntro && intro.trim() !== proposal.intro) edits.intro = intro.trim();
  if (hasField && field.trim() !== proposal.field) edits.field = field.trim();
  if (hasCall && call.trim() !== proposal.appellation) edits.appellation = call.trim() === "" ? null : call.trim();
  const kept = about.map((item) => item.trim()).filter((item) => item !== "");
  if (kept.length !== proposedAbout.length || kept.some((item, i) => item !== proposedAbout[i])) edits.about = kept;
  // (Only what was changed is checked: the rest is the proposal's own.)
  const limits = profileProblems({ intro: edits.intro, field: edits.field, persona: edits.persona });
  const errors = {
    persona: !("persona" in edits) ? "" : !body ? "人设不能为空" : limits.persona,
    intro: limits.intro,
    field: limits.field,
    call: typeof edits.appellation === "string" && chars(edits.appellation) > APPELLATION_MAX ? `称呼不超过 ${APPELLATION_MAX} 个字` : "",
    about: "about" in edits && kept.some((item) => chars(item) > ABOUT_ITEM_MAX) ? `每一条不超过 ${ABOUT_ITEM_MAX} 个字` : "",
  };
  const shown = (key) => (tried ? errors[key] : "");
  const submit = async () => {
    setTried(true);
    if (errors.persona || errors.intro || errors.field || errors.call || errors.about) {
      focusInvalid();
      return;
    }
    setRefusal(null);
    const res = await onConfirm(edits);
    if (!mounted.current) return;
    if (res.ok) onClose();
    else setRefusal(res.text);
  };
  return (
    <Modal
      title="修改后确认"
      wide
      onClose={onClose}
      footer={
        <>
          <Btn onClick={onClose}>取消</Btn>
          <Btn variant="primary" disabled={busy !== null} onClick={submit}>
            {busy === "edit" ? "处理中…" : "确认"}
          </Btn>
        </>
      }
    >
      <Field label="人设" hint={`${chars(persona)} / ${PERSONA_MAX}`} error={shown("persona")}>
        <textarea data-autofocus rows={10} value={persona} onChange={(e) => setPersona(e.target.value)} />
      </Field>
      {hasIntro && (
        <Field label="简介" error={shown("intro")}>
          <input value={intro} onChange={(e) => setIntro(e.target.value)} />
        </Field>
      )}
      {hasField && (
        <Field label="擅长领域" error={shown("field")}>
          <input value={field} onChange={(e) => setField(e.target.value)} />
        </Field>
      )}
      {hasCall && (
        <Field label={`${name}怎么称呼你`} hint="清空：不改现在的称呼" error={shown("call")}>
          <input value={call} onChange={(e) => setCall(e.target.value)} />
        </Field>
      )}
      {proposedAbout.length > 0 && (
        <fieldset className="proposal-about-edit">
          <legend>关于你</legend>
          {about.map((item, i) => (
            <div className="proposal-about-row" key={i}>
              <input aria-label={`关于你第 ${i + 1} 条`} value={item} onChange={(e) => setAbout(about.map((x, j) => (j === i ? e.target.value : x)))} />
              <IconBtn label={`删除关于你第 ${i + 1} 条`} onClick={() => setAbout(about.filter((_, j) => j !== i))}>
                <X size={16} aria-hidden="true" />
              </IconBtn>
            </div>
          ))}
          {about.length === 0 && <p className="field-hint">都删掉了：确认后不会记下任何一条。</p>}
          {shown("about") && (
            <p className="field-msg" role="alert">
              {shown("about")}
            </p>
          )}
          <Reason>{where}</Reason>
        </fieldset>
      )}
      <Reason>{`确认后，${name}从下一次回复起按新的人设回复。`}</Reason>
      {refusal && (
        <p className="field-msg" role="alert">
          {refusal}
        </p>
      )}
    </Modal>
  );
}

/**
 * The persona an Agent proposes in a reply (`msg.proposal`): the persona (folded beyond a few lines), the 简介, 擅长领域 and
 * 怎么称呼你 it names, its 关于你 list (what it learned about me, written to my notes on 确认; user test of 2026-12-04), and by its state 确认 / 修改后确认 / 放弃 or what became of it. A refusal (the proposal went stale or
 * was superseded meanwhile) fetches the card again (the actions do), and its sentence stays on the card until the card
 * shows its real state.
 */
export function ProposalCard({ msg, conv }) {
  const { state, actions } = useStore();
  const { busy, refusal, pending, decide } = useDecision();
  const p = msg.proposal;
  const [expanded, setExpanded] = useState(false);
  const [personaRef, moreRef] = useGrowOnOpen(expanded);
  const [editing, setEditing] = useState(false);
  const persona = p.persona ?? "";
  // 关于你: what the Agent learned about me, kept out of its persona; offered only while its memory is on (the service sends none else).
  const about = Array.isArray(p.about) ? p.about : [];
  // Once confirmed: the items that were not written, and the 称呼 set in the profile that was kept in place of the card's (fix round).
  const notKept = Array.isArray(p.notKept) ? p.notKept : [];
  const folded = foldedText(persona);
  const open = p.status === "open";
  // A deleted Agent's proposals can no longer be decided (an open one is then only "not confirmed").
  const decidable = open && !publishBlock(state, conv);
  const [label, tone] = open && !decidable ? ["未确认", "muted"] : PROPOSAL_STATUS[p.status] ?? [p.status, "muted"];
  // One decision at a time, from the card or its editor: `busy` names it ("confirm" | "discard" | "edit").
  const confirm = () => decide("confirm", actions.confirmProposal(conv.agentId, p.id));
  const discard = () => decide("discard", actions.discardProposal(conv.agentId, p.id));
  // (The editor says its own refusal; a card that went stale or was superseded meanwhile closes it.)
  const confirmEdited = (edits) => pending("edit", actions.confirmProposal(conv.agentId, p.id, edits));
  const title = `${nameOf(state, conv.agentId)}的新设定${decidable && !msg.text ? "（确认后生效）" : ""}`;
  // (`data-line`: what 选择文字 shows of the card, ui/cardLines.js — the whole 人设, folded here or not.)
  return (
    <div className="card proposal-card">
      <div className="card-head" data-line={`${title} · ${label}`}>
        <Sparkles size={18} aria-hidden="true" />
        <strong>{title}</strong>
        <Tag tone={tone}>{label}</Tag>
      </div>
      <dl className="mini-kv">
        {p.intro && (
          <div data-line={`简介：${p.intro}`}>
            <dt>简介</dt>
            <dd>{p.intro}</dd>
          </div>
        )}
        {p.field && (
          <div data-line={`擅长领域：${p.field}`}>
            <dt>擅长领域</dt>
            <dd>{p.field}</dd>
          </div>
        )}
        {p.appellation && (
          <div data-line={`${nameOf(state, conv.agentId)}怎么称呼你：${p.keptAppellation ?? p.appellation}`}>
            <dt>{`${nameOf(state, conv.agentId)}怎么称呼你`}</dt>
            <dd>
              {p.keptAppellation ?? p.appellation}
              {p.keptAppellation && <span className="field-hint" data-line="">{`保留了你在资料里设的称呼，没有改成「${p.appellation}」。`}</span>}
            </dd>
          </div>
        )}
        <div data-line={persona ? `人设：${persona}` : undefined}>
          <dt>人设</dt>
          <dd className="proposal-persona" ref={personaRef}>{folded === null || expanded ? persona : folded}</dd>
        </div>
        {about.length > 0 && (
          <div>
            <dt data-line="关于你：">关于你</dt>
            <dd>
              <ul className="proposal-about" aria-label="关于你">
                {about.map((item, i) => (
                  <li key={i} data-line="">{item}</li>
                ))}
              </ul>
              {open && <span className="field-hint" data-line="">{aboutWhere(state, conv.agentId)}</span>}
              {notKept.map((n, i) => (
                <span className="field-hint proposal-not-kept" data-line="" key={i}>
                  {notKeptLine(n, aboutRoom(state, conv.agentId))}
                </span>
              ))}
            </dd>
          </div>
        )}
      </dl>
      {folded !== null && (
        <Btn small variant="text" ref={moreRef} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? "收起" : "展开全部"}
        </Btn>
      )}
      {p.status === "stale" && <Reason>配置已变更，请重新生成提议</Reason>}
      {/* Where the settings are changed is the interface's to say, in the interface's words: the Agent only says they are in effect. */}
      {p.status === "confirmed" && !publishBlock(state, conv) && (
        <span className="field-hint proposal-in-effect" data-line="">{`已生效。以后可以在${nameOf(state, conv.agentId)}的「资料」里点「编辑」修改。`}</span>
      )}
      {decidable && (
        <div className="card-actions">
          <Btn variant="primary" disabled={busy !== null} onClick={confirm}>
            {busy === "confirm" ? "处理中…" : "确认"}
          </Btn>
          <Btn disabled={busy !== null} onClick={() => setEditing(true)}>
            修改后确认
          </Btn>
          <Btn variant="text" disabled={busy !== null} onClick={discard}>
            {busy === "discard" ? "处理中…" : "放弃"}
          </Btn>
        </div>
      )}
      {open && refusal && (
        <p className="field-msg" role="alert">
          {refusal}
        </p>
      )}
      {editing && decidable && <ProposalEditor proposal={p} name={nameOf(state, conv.agentId)} where={aboutWhere(state, conv.agentId)} busy={busy} onClose={() => setEditing(false)} onConfirm={confirmEdited} />}
    </div>
  );
}
