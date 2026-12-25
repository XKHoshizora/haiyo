// Errands (托办), W1: A's card in A's own conversation with X — one card a thread, re-published by the service at every change of its state
// (plan X17; wire: app/service/README.md "Errands", the `errand` event's `system.card`, sent to A alone). System wording only, every
// sentence from data/errandCopy.js; the one text that is not is the opening, X's own words, shown whole and as plain text before it
// leaves. The note list says what travels with it, by id and version: a note changed since reads text-free.
// Design A (the owner's choice, 2026-11-30): "like a message waiting to be sent" — in the Agent's bubble column, a head (the recipient's
// avatar, 发给 {Y}, whose Agent), the words at a message's size, the note chips, while held a draining bar and the footer (the countdown,
// 撤回, 立即发送), once sent 已发给 {Y} and 查看对话; the one-time hint under the first held card instead of a sentence on every card's face.
import React, { useEffect, useId, useRef, useState } from "react";
import { useStore } from "../data/store.jsx";
import { socialErrorText } from "../data/errorTexts.js";
import { serverNow } from "../api/serverClock.js";
import { ME } from "../data/identities.js";
import {
  CHANGED_SINCE,
  END,
  ENDED_SHORT,
  NEVER_SAY,
  NOTE_GROUPS,
  NOT_SENT,
  NOT_THIS_TIME,
  SEND_NOW,
  VAULT_NOT_SAID,
  VIEW_THREAD,
  WITHDRAW,
  cardTitle,
  cardTitlePerson,
  cardTo,
  cardWhose,
  draftingLine,
  personWhose,
  firstErrandText,
  holdingLine,
  lineText,
  notesChipText,
  openingLead,
  personClosedText,
  personOpenLine,
  sentLine,
  supplementLead,
  vaultChipText,
} from "../data/errandCopy.js";
import { readErrandHint, writeErrandHint } from "../data/errandHint.js";
import { useExpiryTick } from "./ErrandQuestion.jsx";
import { isPersonCard, personTargetOf, supplementOf } from "../data/personErrand.js";
import { personIsOpen } from "../state/questionOpen.js";
import { Check, ChevronRight, Info, Lock, X } from "../icons.js";
import { isMyAgent, nameOf, ownerNameOf, shownNameOf } from "../state/selectors.js";
import { socialOn } from "../state/social.js";
import { Avatar, Btn, ExternalMark, IconBtn, TextLink } from "../ui/primitives.jsx";
import { cardExternalFor, companyLine, externalOf } from "../data/viewmodel.js";
import { VAULTED } from "./ShownNotes.jsx";
import { Dots, useDecision } from "./AgentChatBits.jsx";

/**
 * The names a sentence of an errand takes, from its card (`card.target` is Y's AgentCard while A may still find Y; else `targetName`, Y's
 * name as stored with the errand) and the conversation's Agent X.
 */
export const cardNames = (state, conv, card) => {
  // An errand to a person: Y is the friend asked (`target` `{kind: "person", id, name, handle}`, data/personErrand.js), whose owner B is none.
  const person = personTargetOf(card);
  if (person) return { x: nameOf(state, conv.agentId) ?? "", y: shownNameOf(state, { id: person.id, displayName: person.name }), b: "", yHandle: person.handle };
  return {
    x: nameOf(state, conv.agentId) ?? "",
    y: card?.target ? shownNameOf(state, card.target) : typeof card?.targetName === "string" ? card.targetName : "",
    b: card?.target ? ownerNameOf(state, card.target) : "",
    yHandle: card?.target?.handle ?? "",
  };
};

/**
 * The card of errand `errandId` in `conv` as held now (the newest copy), or null when it is not held here. It is the one source of Y's name
 * for a line, the vault card and a report: their frozen shapes carry no name (`errand_line` `{code}`, `errand_vault` `{notes, open}`, a
 * report's `errand` `{id, conversationId}`), so with the card paged out they say the service's own sentence or no name at all.
 */
export function errandCardOf(conv, errandId, event = "errand") {
  if (typeof errandId !== "string") return null;
  return findHeldCard(conv, errandId, event, (card) => Boolean(card));
}

function findHeldCard(conv, errandId, event, matches) {
  const lists = [conv.window?.messages, conv.messages].filter(Array.isArray);
  for (const list of lists) {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const m = list[i];
      if (m.kind === "system" && m.system?.event === event && m.system.errandId === errandId && matches(m.system.card)) return m.system.card;
    }
  }
  return null;
}

/** The line codes that end an errand (every one but `done`, after which the thread still listens, and the M2 lines that end nothing). */
const ENDING_LINES = new Set([
  "withdrawn",
  "ended_self",
  "ended_other",
  "private",
  "expired",
  "declined",
  "needs_approval",
  "unavailable_other",
  "unavailable_self",
  "too_long",
  // An errand to a person (etp-build-notes N9, N10): only ever sent for one.
  "unreachable",
  "declined_by_person",
  "no_reply",
  // The back office (migration 118): an operator ended it.
  "ended_operator",
]);

/**
 * Whether errand `errandId` has ended as far as `conv` holds it: its card says `ended`, or one of its ending lines is held (its card's own
 * copy may not have followed: a re-publish missed while away). An ended errand never offers anything again (fix round 1, finding 5).
 */
export function errandEnded(conv, errandId) {
  const lists = [conv.window?.messages, conv.messages].filter(Array.isArray);
  return lists.some((list) =>
    list.some(
      (m) =>
        m.kind === "system" &&
        m.system?.errandId === errandId &&
        ((m.system.event === "errand" && m.system.card?.state === "ended") || (m.system.event === "errand_line" && ENDING_LINES.has(m.system.card?.code))),
    ),
  );
}

/** The endings no line repeats, wherever the card stands: I brought them about myself, or the Agent's report of it told me where I am. */
const CARD_ALONE = new Set(["withdrawn", "ended_self", "done_b"]);
/**
 * Whether `m` is other talk to errand `errandId`: my own words, another errand, a new topic, what an Agent said at a time set before. What my
 * Agent answered as it was asked, and what the site noted, is not.
 */
const otherTalk = (m, errandId) => m.from === ME || Boolean(m.timed) || m.system?.event === "topic_reset" || (m.system?.errandId ?? m.errand ?? errandId) !== errandId;
/**
 * How an errand ended is said once. On its card, at its foot; but once there has been other talk since the card, in the list shown, it is news
 * and its line (`code`) says it where the reader is — then this is true, and the card says only that it is over.
 */
export function toldByLine(conv, errandId, code) {
  if (!code || CARD_ALONE.has(code)) return false;
  const list = conv.window?.messages ?? conv.messages ?? [];
  const line = list.findLastIndex((m) => m.system?.event === "errand_line" && m.system.errandId === errandId && m.system.card?.code === code);
  const card = list.findIndex((m) => (m.system?.event === "errand" || m.system?.event === "errand_received") && m.system.errandId === errandId);
  return line >= 0 && (card < 0 || list.slice(card, line).some((m) => otherTalk(m, errandId)));
}

/**
 * 查看对话 (or `children`): opens S (the conversation of the two Agents), or asks for it first when this page has not heard of it yet.
 * `more`: drawn with a › after it (a card's footer), which is not part of its name.
 */
export function ThreadLink({ conversationId, seq, children = VIEW_THREAD, more = false, className = "" }) {
  const { state, dispatch, actions } = useStore();
  const open = (event) => {
    event.preventDefault();
    // The notice may arrive before the thread. Give the shell the place to jump to as well: this link
    // leaves the screen as soon as the thread opens, often before the page around the question arrives.
    if (Number.isSafeInteger(seq) && seq > 0) {
      dispatch({ type: "nav", patch: { opening: { convId: conversationId, seq } } });
      if (!state.convs?.[conversationId]) actions.syncNow();
    } else if (state.convs?.[conversationId]) dispatch({ type: "nav/openConv", convId: conversationId });
    else {
      dispatch({ type: "nav", patch: { opening: { convId: conversationId } } });
      actions.syncNow();
    }
  };
  return (
    <TextLink href={`/chat/${conversationId}`} onClick={open} className={className}>
      {children}
      {more && <ChevronRight size={14} aria-hidden="true" className="errand-more" />}
    </TextLink>
  );
}

/**
 * The head of an errand's card (design A): a picture — an Agent's avatar, or `icon` — then two lines; `title`: the hover text of the lines
 * (A's card: the recipient's @handle, which is not on the card's face). `wrap`: the lines wrap (a sentence) rather than end in an ellipsis
 * (a name). `hidden`: the head is said elsewhere to a screen reader (B's card: the whole sentence). `external`: the Agent named, when it is
 * external — its mark beside the lines (§3.5, by the one helper `ExternalMark`; W1 carried K1).
 */
export function ErrandHead({ agentId = null, name = "", icon = null, line1, line2 = null, title, wrap = false, hidden = false, external = null }) {
  return (
    <div className={`errand-head${wrap ? " errand-head-wrap" : ""}`} aria-hidden={hidden ? "true" : undefined}>
      {icon ? (
        <span className="errand-head-icon" aria-hidden="true">
          {icon}
        </span>
      ) : (
        <span className="errand-head-face" aria-hidden="true">
          <Avatar id={agentId ?? undefined} name={name} size={32} />
        </span>
      )}
      <div className="errand-who" title={title}>
        <strong className="errand-who-1">{line1}</strong>
        {line2 && <span className="errand-who-2">{line2}</span>}
      </div>
      {external && (
        <span className="errand-mark">
          <ExternalMark external={external} />
        </span>
      )}
    </div>
  );
}

/** The whole seconds left until `at` (ms, the service's clock) by the service's clock now; 0 when it is past or not a time. */
const secondsLeft = (at) => (Number.isFinite(at) ? Math.max(0, Math.ceil((at - serverNow()) / 1000)) : 0);

/**
 * The whole seconds left until `until` (an ISO time the service set), by the service's clock (api/serverClock.js: the `Date` of its
 * answers), never the device's alone (fix round 1, finding 4). Read afresh at every render — a render after the moment never shows a count
 * kept from before it — and drawn again at each whole second while there are any.
 */
function useSecondsLeft(until) {
  const at = typeof until === "string" ? Date.parse(until) : NaN;
  const [, setTick] = useState(0);
  const left = secondsLeft(at);
  useEffect(() => {
    if (left <= 0) return undefined;
    const into = (at - serverNow()) % 1000;
    const timer = setTimeout(() => setTick((n) => n + 1), into > 0 ? into : 1000);
    return () => clearTimeout(timer);
  });
  return left;
}

/** The hold the service runs by default (`ERRANDS.holdSeconds`, 10): the bar's full length when the card is first seen with less left. */
const HOLD_MS = 10_000;
/** Each held window's length as this page first saw it (`errandId:holdUntil` → ms): a card drawn again does not start its bar again. */
const holdSpans = new Map();

/**
 * The bar that drains over the hold window (design A), from the same deadline and the same clock as the countdown: it starts at the share of
 * the window left (the window's length is not on the wire: the default hold, or what was left at first sight when that is more) and runs to
 * empty at `until`. With reduced motion it does not move by itself: it steps with the seconds the countdown shows.
 */
function HoldBar({ errandId, until, left }) {
  const at = Date.parse(until);
  const key = `${errandId}:${until}`;
  const remaining = Math.max(0, at - serverNow());
  if (!holdSpans.has(key)) holdSpans.set(key, Math.max(HOLD_MS, remaining));
  const span = holdSpans.get(key);
  // (Fixed for the bar's life: a re-render does not restart its animation.)
  const [start] = useState(() => ({ from: Math.min(1, remaining / span), ms: Math.round(remaining) }));
  const style = { "--errand-from": start.from, "--errand-ms": `${start.ms}ms`, "--errand-left": Math.min(1, (left * 1000) / span) };
  return (
    <div className="errand-hold-bar" aria-hidden="true">
      <i style={style} />
    </div>
  );
}

/**
 * The one-time hint (data/errandHint.js): shown under the card of `errandId` when that is the first card this person sees held in this
 * browser, until it is closed. `holding`: this card is held now (only then may it take the hint).
 */
function useFirstHint(who, errandId, holding) {
  const [record, setRecord] = useState(() => readErrandHint(who));
  useEffect(() => {
    if (!holding || typeof errandId !== "string") return;
    const now = readErrandHint(who);
    if (now !== null) {
      setRecord(now);
      return;
    }
    const taken = { errandId, dismissed: false };
    writeErrandHint(who, taken);
    setRecord(taken);
  }, [who, errandId, holding]);
  const shown = record !== null && !record.dismissed && record.errandId === errandId;
  const dismiss = () => {
    const closed = { errandId, dismissed: true };
    writeErrandHint(who, closed);
    setRecord(closed);
  };
  return [shown, dismiss];
}

/** The latest ending line held for errand `errandId` in `conv` (its code), or null. */
function endingCodeOf(conv, errandId) {
  const card = findHeldCard(conv, errandId, "errand_line", (item) => ENDING_LINES.has(item?.code));
  return card?.code ?? null;
}

/** Which group of the list a note is in: what A typed, what is in the 保险箱, the rest of the memory. */
const groupOf = (note) => (note.how === "typed" ? "typed" : note.vault ? "vault" : "memory");

/** One note of the list. `done`: what this visit did to it ("vaulted" | "unsaid"), else null. */
function NoteRow({ note, done, busy, error, holding, offered, onNever, onNotThisTime }) {
  if (note.text === null) {
    return (
      <li className="errand-note">
        <span className="muted">{CHANGED_SINCE}</span>
      </li>
    );
  }
  const status = done === "vaulted" ? VAULTED : done === "unsaid" ? VAULT_NOT_SAID : null;
  return (
    <li className="errand-note">
      <span className="errand-note-text">{note.text}</span>
      {status ? (
        <span className="muted">{status}</span>
      ) : (
        offered && (
          <>
            {!note.vault && (
              <Btn small disabled={busy} onClick={onNever}>
                {NEVER_SAY}
              </Btn>
            )}
            {note.vault && holding && (
              <Btn small disabled={busy} onClick={onNotThisTime}>
                {NOT_THIS_TIME}
              </Btn>
            )}
          </>
        )
      )}
      {error && (
        <span className="field-msg" role="alert">
          {error}
        </span>
      )}
    </li>
  );
}

/** The note list the counters open: by group, each note's text (or that it changed since) and what can be done with it. */
function NoteList({ id, notes, conv, errandId, holding, offered }) {
  const { actions } = useStore();
  const [done, setDone] = useState({});
  const [busy, setBusy] = useState(null);
  const [errors, setErrors] = useState({});
  const key = (note) => `${note.kind}:${note.id}`;
  const press = async (note, outcome, request) => {
    if (busy !== null) return;
    setBusy(key(note));
    setErrors((was) => ({ ...was, [key(note)]: null }));
    const res = await request();
    setBusy(null);
    if (res.ok) setDone((was) => ({ ...was, [key(note)]: outcome }));
    else setErrors((was) => ({ ...was, [key(note)]: res.text }));
  };
  // 以后别说: into the 保险箱 from now on (the memory page's own write: mine, or the Agent's own note).
  const never = (note) => press(note, "vaulted", () => actions.patchMemoryNote(note.kind === "self" ? conv.agentId : null, note.id, { vault: true }));
  // 这次别说: out of this errand (the window starts again with an opening written without it); a thin action that throws.
  const notThisTime = (note) =>
    press(note, "unsaid", async () => {
      try {
        await actions.sayErrandNote(errandId, note.kind, note.id, false);
        return { ok: true };
      } catch (err) {
        return { ok: false, text: socialErrorText(err) };
      }
    });
  return (
    <div className="errand-notes" id={id}>
      {Object.entries(NOTE_GROUPS).map(([group, head]) => {
        const inGroup = notes.filter((n) => groupOf(n) === group);
        if (inGroup.length === 0) return null;
        return (
          <div key={group} className="errand-note-group">
            <p className="muted">{head}</p>
            <ul className="errand-note-rows" aria-label={head}>
              {inGroup.map((note) => (
                <NoteRow
                  key={key(note)}
                  note={note}
                  done={done[key(note)] ?? null}
                  busy={busy === key(note)}
                  error={errors[key(note)] ?? null}
                  holding={holding}
                  offered={offered}
                  onNever={() => never(note)}
                  onNotThisTime={() => notThisTime(note)}
                />
              ))}
            </ul>
          </div>
        );
      })}
    </div>
  );
}

const SENT = new Set(["open", "done"]);

/** The ms left of a card's `expiresAt` by the service's clock, or null when it carries none. */
function msLeft(card) {
  const at = typeof card.expiresAt === "string" ? Date.parse(card.expiresAt) : NaN;
  return Number.isFinite(at) ? Math.max(0, at - serverNow()) : null;
}
const NOTE_KINDS = new Set(["owner", "self"]);
/** The notes of the card the page can draw: each with a known kind, an id, a vault flag and a text or null. */
const notesOf = (card) =>
  (Array.isArray(card.notes) ? card.notes : []).filter(
    (n) => n && NOTE_KINDS.has(n.kind) && typeof n.id === "string" && typeof n.vault === "boolean" && (typeof n.text === "string" || n.text === null),
  );

/** A's card at `msg` (an `errand` event with its `card`) in A's own conversation `conv` with X. */
/** Whether A's card shows: only with Y to name — found now (`target`) or by the name stored with the errand (`targetName`). */
export const errandCardDraws = (card) => Boolean(card) && ((card.target && typeof card.target === "object") || typeof card.targetName === "string");
/** The ending A's card of `errandId`, held here, says at its foot, as the code of its line; or null. */
export const endingOnCard = (conv, errandId) => {
  const card = errandCardOf(conv, errandId);
  return errandCardDraws(card) ? (isPersonCard(card) ? card.close : endingCodeOf(conv, errandId)) : null;
};

export function ErrandCard({ msg, conv }) {
  const { state, actions } = useStore();
  const { busy, refusal, decide } = useDecision();
  const [listOpen, setListOpen] = useState(false);
  /** Set once a press here was answered: its button is not offered again (the re-published card says what came of it). */
  const [pressed, setPressed] = useState(null);
  /** The control last pressed: its refusal is said only while it is still offered (the true state fetched after it may have none). */
  const [tried, setTried] = useState(null);
  const cardRef = useRef(null);
  const listId = useId();
  const card = msg.system.card;
  const errandId = msg.system.errandId;
  const left = useSecondsLeft(card.state === "holding" ? card.holdUntil : null);
  // One life (§6): a card to a friend is told by the wire's `targetKind`, and once posted it is open or closed by the ONE rule
  // (state/questionOpen.js `personIsOpen`: `open`, no `close`, `expiresAt` ahead) — its ending drawn from `close`, never from the lines held.
  const personWire = isPersonCard(card);
  const posted = personWire && card.state !== "drafting" && card.state !== "holding";
  // An ending held for the errand (its line) stands over a copy of an Agent's card that did not follow: nothing is offered again.
  const ended = personWire ? posted && !personIsOpen(card) : card.state === "ended" || errandEnded(conv, errandId);
  // X's supplement held on an open card to a friend (the integrated fix round, C): its own preview — X's words, the countdown, the bar,
  // 撤回 and 立即发送 (the opening's routes) — while its window runs.
  const supplement = card.state === "open" && !ended ? supplementOf(card) : null;
  const supplementLeft = useSecondsLeft(supplement ? supplement.holdUntil : null);
  // Task R2 B: a card to a friend, sent and open, reads ONE state: P can still answer, until when (drawn again each minute and at its
  // expiry). What X is doing is no state here: X's reports say it.
  const personOpen = posted && !ended;
  useExpiryTick(personOpen ? card.expiresAt : null, { everyMinute: true });
  // The window runs: the countdown, 撤回 and 这次别说 (none once it is over: the service posts the opening now).
  const holding = !ended && card.state === "holding" && left > 0;
  const drawn = errandCardDraws(card);
  const [hintShown, dismissHint] = useFirstHint(state.account?.id ?? null, errandId, holding && drawn);
  // Y as A may find Y now, or else by the name stored with the errand (`targetName`); with neither, nothing to name: not drawn.
  if (!drawn) return null;
  const names = cardNames(state, conv, card);
  const targetId = typeof card.target?.id === "string" ? card.target.id : null;
  const ownId = typeof conv.agentId === "string" ? conv.agentId : null;
  // External disclosure (§3.5; W1 carried K1; W1/W2 finishing, D / #2): Y's mark stands beside Y only when Y is external; the card's
  // supplied `external` ({agentId, product, processor}) is attributed to Y when it names Y, or to X (this conversation's own Agent) when
  // it names X — never attributed to an in-site recipient and never dropped when X is external.
  const yExternal = cardExternalFor(card.external, targetId, ownId);
  const ownExternal = !yExternal && ownId !== null ? cardExternalFor(card.external, ownId) : null;
  const targetExternal = externalOf(state, targetId, card.target?.external ?? yExternal);
  const company = yExternal ? companyLine(yExternal, names.y) : ownExternal ? companyLine(ownExternal, names.x || "Agent") : null;
  const notes = notesOf(card);
  const vaultCount = notes.filter((n) => n.vault).length;
  const memoryCount = notes.length - vaultCount;
  const mineY = (targetId !== null && isMyAgent(state, targetId)) || (typeof card.target?.ownerId === "string" && card.target.ownerId === state.account?.id);
  // A friend asked (an errand to a person, R2-4): named 托办 · {P} @handle, its head 发给 {P} / @handle · 好友 (the handle in visible text:
  // two friends of one name told apart on a phone too); everything else as an Agent's card. With no `target` at all (the recipient no
  // longer to be found, whoever it is) the head names them as asked and says no kind — neither 「Agent」 nor 「好友」.
  const person = personTargetOf(card) !== null;
  // The ending's own sentence (an Agent's card: its line held here, else the card's reason when that is a line's code), said in the footer.
  // A card to a friend says the sentence of its `close` instead (data/errandCopy.js `personClosedText`).
  const endingCode = ended && !personWire ? (endingCodeOf(conv, errandId) ?? (ENDING_LINES.has(card.reason) ? card.reason : null)) : null;
  const hasOpening = typeof card.opening === "string" && card.opening !== "";
  const sentTo = (SENT.has(card.state) || card.state === "ended") && typeof card.conversationId === "string" ? card.conversationId : null;
  // No button whose route answers 404 while the site's Agent social switch is off.
  const offered = socialOn(state);
  const withdrawOffered = holding && offered && pressed !== "withdraw";
  // 立即发送 (the owner's request of 2026-11-30): beside 撤回, the row's one primary action; it names the card version shown.
  const sendOffered = holding && offered && pressed !== "withdraw" && Number.isSafeInteger(card.version);
  // (A card to a friend offers 结束 whenever it is open by the one rule.)
  const endOffered = sentTo !== null && (personWire ? personOpen : card.state === "open") && !ended && offered && pressed !== "end";
  // One life (§6): a card to a friend, posted and closed, says its `close`'s sentence — 已办完 for `answered`, 「{P} 结束了这次提问。」 for
  // `ended_other`, a line's words for the rest; nothing to press.
  const personClosed = personWire && posted && ended ? personClosedText(card.close ?? null, names) : null;
  // (A press on a supplement is keyed by its window: a later supplement is offered its own buttons.)
  const supplementKey = supplement ? `supplement:${supplement.holdUntil}` : null;
  const supplementHeld = supplement !== null && supplementLeft > 0;
  const supplementOffered = supplementHeld && offered && pressed !== supplementKey && Number.isSafeInteger(card.version);
  // The service keeps the window and settles a race (two tabs): a press made past the window by its clock sends nothing, and a refused one
  // — whatever the reason — fetches the card's true state, so no stale control is left (fix round 1, finding 4).
  const refresh = () => actions.refreshMessage(conv.id, msg.seq);
  const act = (key, request) => {
    setTried(key);
    if (key === "withdraw" && secondsLeft(Date.parse(card.holdUntil)) <= 0) {
      setPressed(key);
      cardRef.current?.focus();
      return refresh();
    }
    return decide(
      key,
      request().then(
        () => {
          setPressed(key);
          // Its button is gone: focus stays on the card rather than falling to the page (fix round 1, finding 9).
          cardRef.current?.focus();
          return { ok: true };
        },
        (err) => {
          refresh();
          return { ok: false, text: socialErrorText(err) };
        },
      ),
    );
  };
  // 立即发送: the answer carries A's card now (posted: sent; redrafting: being written again; ended: how it ended), put in place of this
  // copy by the action before the re-publish arrives; with no card in it, or on a refusal, the card's true state is fetched.
  const sendNow = (key = "send") => {
    setTried(key);
    return decide(
      key,
      // (On a supplement: bound to the one shown, its window — review #1.)
      (key === "send" ? actions.sendErrandNow(conv.id, msg.seq, errandId, card.version) : actions.sendErrandNow(conv.id, msg.seq, errandId, card.version, supplement?.holdUntil)).then(
        (res) => {
          if (key !== "send") setPressed(supplementKey);
          if (!res?.card) refresh();
          cardRef.current?.focus();
          return { ok: true };
        },
        (err) => {
          refresh();
          return { ok: false, text: socialErrorText(err) };
        },
      ),
    );
  };
  // 撤回 of a held supplement: nothing is posted and the card stays as it was; its button goes with the answer.
  const withdrawSupplement = () => {
    setTried("withdraw-supplement");
    return decide(
      "withdraw-supplement",
      // (One life §4, review #1: bound to the preview shown — the supplement's own window, not the card's version, which P's reply or
      // A's word in S raises while the same preview stands.)
      actions.withdrawErrand(errandId, supplement.holdUntil).then(
        () => {
          setPressed(supplementKey);
          cardRef.current?.focus();
          return { ok: true };
        },
        (err) => {
          refresh();
          return { ok: false, text: socialErrorText(err) };
        },
      ),
    );
  };
  // A chip a kind of note (design A): only when it has something to open — a count of 0 draws no chip. Either opens the note list.
  const chip = (count, text, icon) =>
    count > 0 && (
      <button
        type="button"
        className="errand-chip errand-counter"
        aria-expanded={listOpen}
        aria-controls={listOpen ? listId : undefined}
        onClick={() => setListOpen((was) => !was)}
      >
        {icon}
        <span>{text}</span>
      </button>
    );
  const chips = hasOpening && (vaultCount > 0 || memoryCount > 0);
  // Withdrawn or ended before it was posted: the words never left, so they are drawn in the quiet colour.
  const unsent = ended && !sentTo;
  // How it ended, where a line below says it to me already: only that it is over.
  const over = toldByLine(conv, errandId, personWire ? card.close : endingCode) ? (unsent ? NOT_SENT : ENDED_SHORT) : null;
  // The footer's left side: the countdown, that it was sent, or how it ended (its line's own sentence).
  const footState = holding ? (
    <span className="errand-foot-state errand-countdown">{holdingLine(left)}</span>
  ) : personOpen && sentTo ? (
    <span className="errand-foot-state errand-sent">{personOpenLine(names, msLeft(card))}</span>
  ) : personClosed ? (
    <span className="errand-foot-state errand-ending">{over ?? personClosed}</span>
  ) : endingCode ? (
    <span className="errand-foot-state errand-ending">{over ?? lineText(endingCode, names)}</span>
  ) : sentTo ? (
    <span className="errand-foot-state errand-sent">
      <Check size={15} aria-hidden="true" />
      <span className="errand-sent-text">{sentLine(names.y)}</span>
    </span>
  ) : null;
  const footActions = holding ? (
    (withdrawOffered || sendOffered) && (
      <>
        {withdrawOffered && (
          <Btn disabled={busy !== null} onClick={() => act("withdraw", () => actions.withdrawErrand(errandId))}>
            {busy === "withdraw" ? "处理中…" : WITHDRAW}
          </Btn>
        )}
        {sendOffered && (
          <Btn variant="primary" disabled={busy !== null} aria-busy={busy === "send" ? "true" : undefined} onClick={() => sendNow()}>
            {busy === "send" ? "处理中…" : SEND_NOW}
          </Btn>
        )}
      </>
    )
  ) : sentTo ? (
    <>
      <ThreadLink conversationId={sentTo} more className="errand-thread-link" />
      {endOffered && (
        <Btn disabled={busy !== null} onClick={() => act("end", () => actions.endErrand(errandId))}>
          {busy === "end" ? "处理中…" : END}
        </Btn>
      )}
    </>
  ) : null;
  return (
    <li className="msg-memory errand-row" data-msg={msg.id}>
      {/* The card's name keeps 托办 and the recipient with the @handle (the face shows neither the word nor the handle). */}
      <div className="errand-face errand-card" ref={cardRef} tabIndex={-1} aria-label={person ? cardTitlePerson(names) : cardTitle(names)}>
        <ErrandHead
          agentId={targetId}
          name={names.y}
          line1={cardTo(names)}
          line2={person ? personWhose(names) : card.target ? cardWhose(names, mineY) : null}
          title={names.yHandle ? `@${names.yHandle}` : undefined}
          external={targetExternal?.product ? { product: targetExternal.product } : null}
        />
        {company && <p className="muted errand-company">{company}</p>}
        {card.state === "drafting" && (
          <p className="errand-drafting">
            <Dots />
            <span>{draftingLine(names)}</span>
          </p>
        )}
        {hasOpening && (
          <div className="errand-body">
            {/* (Who will say it: the conversation's Agent; said to a screen reader before the words, as the face's lead used to.) */}
            {!sentTo && <span className="sr-only errand-lead">{openingLead(names)}</span>}
            <p className={`errand-opening${unsent ? " errand-opening-unsent" : ""}`}>{card.opening}</p>
          </div>
        )}
        {chips && (
          <div className="errand-chips">
            {chip(vaultCount, vaultChipText(vaultCount), <Lock size={13} aria-hidden="true" />)}
            {chip(memoryCount, notesChipText(memoryCount), null)}
          </div>
        )}
        {listOpen && <NoteList id={listId} notes={notes} conv={conv} errandId={errandId} holding={holding} offered={offered} />}
        {holding && <HoldBar key={card.holdUntil} errandId={errandId} until={card.holdUntil} left={left} />}
        {supplementHeld && (
          <div className="errand-supplement">
            <div className="errand-body">
              <span className="sr-only errand-lead">{supplementLead(names)}</span>
              <p className="errand-opening">{supplement.text}</p>
            </div>
            <HoldBar key={supplement.holdUntil} errandId={errandId} until={supplement.holdUntil} left={supplementLeft} />
            <div className="errand-foot">
              <span className="errand-foot-state errand-countdown">{holdingLine(supplementLeft)}</span>
              {supplementOffered && (
                <div className="errand-foot-actions">
                  <Btn disabled={busy !== null} onClick={withdrawSupplement}>
                    {busy === "withdraw-supplement" ? "处理中…" : WITHDRAW}
                  </Btn>
                  <Btn
                    variant="primary"
                    disabled={busy !== null}
                    aria-busy={busy === "send-supplement" ? "true" : undefined}
                    onClick={() => sendNow("send-supplement")}
                  >
                    {busy === "send-supplement" ? "处理中…" : SEND_NOW}
                  </Btn>
                </div>
              )}
            </div>
            {refusal && supplementOffered && (tried === "withdraw-supplement" || tried === "send-supplement") && (
              <p className="field-msg" role="alert">
                {refusal}
              </p>
            )}
          </div>
        )}
        {(footState || footActions) && (
          <div className="errand-foot">
            {footState ?? <span className="errand-foot-state" />}
            {footActions && <div className="errand-foot-actions">{footActions}</div>}
          </div>
        )}
        {refusal && ((tried === "withdraw" && withdrawOffered) || (tried === "send" && sendOffered) || (tried === "end" && endOffered)) && (
          <p className="field-msg" role="alert">
            {refusal}
          </p>
        )}
      </div>
      {hintShown && (
        <div className="errand-hint" role="note">
          <Info size={15} aria-hidden="true" className="errand-hint-icon" />
          <p className="errand-first">{firstErrandText(names)}</p>
          <IconBtn label="关闭" className="errand-hint-close" onClick={dismissHint}>
            <X size={16} aria-hidden="true" />
          </IconBtn>
        </div>
      )}
    </li>
  );
}
