// Errands (托办), W1: A's card in A's own conversation with X — one card a thread, re-published by the service at every change of its state
// (plan X17; wire: app/service/README.md "Errands", the `errand` event's `system.card`, sent to A alone). System wording only, every
// sentence from data/errandCopy.js; the one text that is not is the opening, X's own words, shown whole and as plain text before it
// leaves. The note list says what travels with it, by id and version: a note changed since reads text-free.
import React, { useEffect, useId, useRef, useState } from "react";
import { useStore } from "../data/store.jsx";
import { socialErrorText } from "../data/errorTexts.js";
import { serverNow } from "../api/serverClock.js";
import {
  CHANGED_SINCE,
  END,
  NEVER_SAY,
  NOTE_GROUPS,
  NOT_THIS_TIME,
  VAULT_NOT_SAID,
  VIEW_THREAD,
  WITHDRAW,
  cardTitle,
  draftingLine,
  firstErrandText,
  holdingLine,
  notesCountText,
  openingLead,
  sentLine,
  vaultCountText,
} from "../data/errandCopy.js";
import { nameOf } from "../state/selectors.js";
import { socialOn } from "../state/social.js";
import { Btn, TextLink } from "../ui/primitives.jsx";
import { VAULTED } from "./ShownNotes.jsx";
import { useDecision } from "./AgentChatBits.jsx";

/** The names a sentence of an errand takes, from its card (`card.target` is Y's AgentCard) and the conversation's Agent X. */
export const cardNames = (state, conv, card) => ({
  x: nameOf(state, conv.agentId) ?? "",
  y: card?.target?.displayName ?? "",
  b: card?.target?.ownerName ?? "",
  yHandle: card?.target?.handle ?? "",
});

/** The card of errand `errandId` in `conv` as held now (the newest copy), or null when it is not held here. */
export function errandCardOf(conv, errandId) {
  const lists = [conv.window?.messages, conv.messages].filter(Array.isArray);
  for (const list of lists) {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const m = list[i];
      if (m.kind === "system" && m.system?.event === "errand" && m.system.errandId === errandId && m.system.card) return m.system.card;
    }
  }
  return null;
}

/**
 * Who and where an errand is for a notice of it (a line, the vault card, a report): its card held here, or else what the notice carries
 * itself (`carried`: `{target: AgentCard, conversationId}`, the wire proposed to lane A for when the card is paged out; fix round 1,
 * finding 6); null when neither says.
 */
export function errandSourceOf(conv, errandId, carried) {
  const held = typeof errandId === "string" ? errandCardOf(conv, errandId) : null;
  if (held?.target) return held;
  return carried && typeof carried.target === "object" && carried.target !== null
    ? { target: carried.target, conversationId: typeof carried.conversationId === "string" ? carried.conversationId : null }
    : held;
}

/** The line codes that end an errand (every one but `done`, after which the thread still listens, and the M2 lines that end nothing). */
const ENDING_LINES = new Set(["withdrawn", "ended_self", "ended_other", "private", "expired", "declined", "needs_approval", "unavailable_other", "unavailable_self"]);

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

/** 查看对话 (or `children`): opens S (the conversation of the two Agents), or asks for it first when this page has not heard of it yet. */
export function ThreadLink({ conversationId, children = VIEW_THREAD }) {
  const { state, dispatch, actions } = useStore();
  const open = (event) => {
    event.preventDefault();
    if (state.convs?.[conversationId]) dispatch({ type: "nav/openConv", convId: conversationId });
    else {
      dispatch({ type: "nav", patch: { opening: { convId: conversationId } } });
      actions.syncNow();
    }
  };
  return (
    <TextLink href={`/chat/${conversationId}`} onClick={open}>
      {children}
    </TextLink>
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
const NOTE_KINDS = new Set(["owner", "self"]);
/** The notes of the card the page can draw: each with a known kind, an id, a vault flag and a text or null. */
const notesOf = (card) =>
  (Array.isArray(card.notes) ? card.notes : []).filter(
    (n) => n && NOTE_KINDS.has(n.kind) && typeof n.id === "string" && typeof n.vault === "boolean" && (typeof n.text === "string" || n.text === null),
  );

/** A's card at `msg` (an `errand` event with its `card`) in A's own conversation `conv` with X. */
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
  if (!card.target || typeof card.target !== "object") return null;
  const names = cardNames(state, conv, card);
  const notes = notesOf(card);
  const vaultCount = notes.filter((n) => n.vault).length;
  const memoryCount = notes.length - vaultCount;
  // An ending held for the errand (its line) stands over a copy of the card that did not follow: nothing is offered again.
  const ended = card.state === "ended" || errandEnded(conv, errandId);
  // The window runs: the countdown, 撤回 and 这次别说 (none once it is over: the service posts the opening now).
  const holding = !ended && card.state === "holding" && left > 0;
  const hasOpening = typeof card.opening === "string" && card.opening !== "";
  const sentTo = (SENT.has(card.state) || card.state === "ended") && typeof card.conversationId === "string" ? card.conversationId : null;
  // No button whose route answers 404 while the site's Agent social switch is off.
  const offered = socialOn(state);
  const withdrawOffered = holding && offered && pressed !== "withdraw";
  const endOffered = sentTo !== null && card.state === "open" && !ended && offered && pressed !== "end";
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
  // Both counters are said wherever the opening is (the brief's copy, a 0 included); one of 0 has nothing to open, so it is text.
  const counter = (count, text) =>
    count > 0 ? (
      <button type="button" className="errand-counter" aria-expanded={listOpen} aria-controls={listOpen ? listId : undefined} onClick={() => setListOpen((was) => !was)}>
        {text}
      </button>
    ) : (
      <span className="errand-counter-none muted">{text}</span>
    );
  return (
    <li className="msg-memory" data-msg={msg.id}>
      <div className="card errand-card" ref={cardRef} tabIndex={-1} aria-label={cardTitle(names)}>
        <div className="card-head">
          <strong>{cardTitle(names)}</strong>
        </div>
        {card.state === "drafting" && <p className="muted">{draftingLine(names)}</p>}
        {hasOpening && (
          <>
            {!sentTo && <p className="errand-lead">{openingLead(names)}</p>}
            <p className="errand-opening">{card.opening}</p>
          </>
        )}
        {hasOpening && (
          <p className="errand-counters">
            {counter(vaultCount, vaultCountText(vaultCount))}{" "}
            {counter(memoryCount, notesCountText(memoryCount))}
          </p>
        )}
        {listOpen && <NoteList id={listId} notes={notes} conv={conv} errandId={errandId} holding={holding} offered={offered} />}
        {holding && (
          <div className="card-actions">
            <span className="muted">{holdingLine(left)}</span>
            {withdrawOffered && (
              <Btn disabled={busy !== null} onClick={() => act("withdraw", () => actions.withdrawErrand(errandId))}>
                {busy === "withdraw" ? "处理中…" : WITHDRAW}
              </Btn>
            )}
          </div>
        )}
        {sentTo && (
          <div className="card-actions">
            <span className="muted">
              {sentLine(names.y)} · <ThreadLink conversationId={sentTo} />
            </span>
            {endOffered && (
              <Btn disabled={busy !== null} onClick={() => act("end", () => actions.endErrand(errandId))}>
                {busy === "end" ? "处理中…" : END}
              </Btn>
            )}
          </div>
        )}
        {card.first === true && <p className="muted errand-first">{firstErrandText(names)}</p>}
        {refusal && ((tried === "withdraw" && withdrawOffered) || (tried === "end" && endOffered)) && (
          <p className="field-msg" role="alert">
            {refusal}
          </p>
        )}
      </div>
    </li>
  );
}
