// Errands (托办), W2: the vault card in A's own conversation — notes of the 保险箱 that this errand may need and that A did not name: each
// asked with 说 / 不说, or all at once with 都说 / 都不说. Nobody waits for it (不选也会先办着); it lapses with the thread. Wire: the
// `errand_vault` event's `system.card` `{notes: [{kind, id, text, answer}], open}` (`kind` `owner` | `self`), sent to A alone
// (app/service/README.md "Errands", frozen; it carries no name: Y's comes from the errand's own card when it is held here). System
// wording only (data/errandCopy.js); the notes' texts are A's own. 「已告诉 {Y}」 is drawn only for `answer: "told"`, the service's word that the
// note went out in this exchange; nothing else (a press's success, `"said"`, `true`) is taken for it.
import React, { useRef, useState } from "react";
import { useStore } from "../data/store.jsx";
import { socialErrorText } from "../data/errorTexts.js";
import {
  VAULT_AFTER_SENT,
  VAULT_DONT_SAY,
  VAULT_LAPSED,
  VAULT_LEAD,
  VAULT_NOT_SAID,
  VAULT_SAY,
  VAULT_SAY_ALL,
  VAULT_SAY_NONE,
  vaultAsk,
  vaultTold,
} from "../data/errandCopy.js";
import { Lock } from "../icons.js";
import { socialOn } from "../state/social.js";
import { Btn } from "../ui/primitives.jsx";
import { useDecision } from "./AgentChatBits.jsx";
import { cardNames, errandCardOf } from "../state/notices.js";
import { ErrandHead, errandEnded } from "./ErrandCard.jsx";

const NOTE_KINDS = new Set(["owner", "self"]);
/**
 * A note's answer as the card sends it: `told` only on the service's explicit word that the note went out in this exchange (`"told"`);
 * any other yes (`"said"`, `true`: recorded, delivery not stated) is `later`, what is certainly true; `unsaid`; null while unanswered.
 * The web never says 已告诉 without that word (fix round 1, finding 1): an owner could rely on a warning that never reached the other side.
 */
const answerOf = (answer) =>
  answer === "told" ? "told" : answer === true || answer === "said" ? "later" : answer === false || answer === "unsaid" ? "unsaid" : null;
/** The notes the page can draw: an id and a text each (a note without a known `kind` is drawn, but only 都说 / 都不说 answer it). */
const notesOf = (card) => (Array.isArray(card.notes) ? card.notes : []).filter((n) => n && typeof n.id === "string" && typeof n.text === "string");
/** A note's identity: its kind and id together (the per-note route's `:kind/:noteId`; an owner's note and an Agent's are two tables). */
const keyOf = (note) => `${note.kind}:${note.id}`;

/**
 * What a press here came to for one note: `later` for 说 (recorded; a route's success, empty or `{applied}`, is no evidence that anything
 * was told — only a newer copy of the card can say `told`), `unsaid` for 不说.
 */
const outcomeOf = (say) => (say ? "later" : "unsaid");

/** The vault card at `msg` (an `errand_vault` event with its `card`) in A's own conversation `conv` with X. */
export function ErrandVaultCard({ msg, conv }) {
  const { state, actions } = useStore();
  const { busy, refusal, decide } = useDecision();
  /** `kind:id` → the outcome of a press in this visit (shown only while the copy held does not answer the note: the service's answer stands). */
  const [local, setLocal] = useState({});
  const cardRef = useRef(null);
  const card = msg.system.card;
  const errandId = msg.system.errandId;
  // Y's name from this errand's own card when it is held here (the vault card carries none): without it, no sentence that needs it.
  const names = cardNames(state, conv, errandCardOf(conv, errandId));
  const notes = notesOf(card);
  const outcome = (note) => answerOf(note.answer) ?? local[keyOf(note)] ?? null;
  const waiting = notes.filter((n) => outcome(n) === null);
  // It lapses with its errand: an ended errand (its card or its ending line held here) closes it whatever its own copy says.
  const open = card.open === true && !errandEnded(conv, errandId);
  // No button whose route answers 404 while the site's Agent social switch is off.
  const offered = socialOn(state) && open;
  const press = (key, request, keys, say) =>
    decide(
      key,
      request().then(
        () => {
          const got = outcomeOf(say);
          setLocal((was) => ({ ...was, ...Object.fromEntries(keys.map((k) => [k, got])) }));
          // The pressed button is gone: focus stays on the card rather than falling to the page (fix round 1, finding 9).
          cardRef.current?.focus();
          return { ok: true };
        },
        (err) => ({ ok: false, text: socialErrorText(err) }),
      ),
    );
  const one = (note, say) => press(`${keyOf(note)}:${say}`, () => actions.sayErrandNote(errandId, note.kind, note.id, say), [keyOf(note)], say);
  const all = (say) => press(`all:${say}`, () => actions.sayErrandNotes(errandId, say), waiting.map(keyOf), say);
  const said = (kind) => (kind === "told" ? (names.y ? vaultTold(names) : vaultTold(names).replace(/\s+$/, "")) : kind === "later" ? VAULT_AFTER_SENT : VAULT_NOT_SAID);
  // The question only beside its answers: with the site's Agent social switch off nothing can be answered, and lapsed nothing waits.
  const asking = open && waiting.length > 0 && offered;
  return (
    <li className="msg-memory errand-row" data-msg={msg.id}>
      <div className="errand-face errand-vault-card" ref={cardRef} tabIndex={-1} aria-label={VAULT_LEAD}>
        <ErrandHead
          icon={<Lock size={16} />}
          line1={VAULT_LEAD}
          line2={asking && names.y ? <span className="errand-vault-ask">{vaultAsk(names)}</span> : null}
          wrap
        />
        <ul className="errand-vault-notes errand-body">
          {notes.map((note) => {
            const got = outcome(note);
            return (
              <li key={keyOf(note)} className="errand-note">
                <span className="errand-note-text">{note.text}</span>
                {got !== null ? (
                  <span className="muted">{said(got)}</span>
                ) : (
                  offered &&
                  NOTE_KINDS.has(note.kind) && (
                    <span className="errand-vault-actions">
                      <Btn small disabled={busy !== null} onClick={() => one(note, true)}>
                        {VAULT_SAY}
                      </Btn>
                      <Btn small disabled={busy !== null} onClick={() => one(note, false)}>
                        {VAULT_DONT_SAY}
                      </Btn>
                    </span>
                  )
                )}
              </li>
            );
          })}
        </ul>
        {/* Lapsed: said whatever was answered (the brief's copy). Else 都不说 / 都说 at the right, the affirmative last. */}
        {!open ? (
          <div className="errand-foot">
            <p className="errand-foot-state errand-vault-lapsed">{VAULT_LAPSED}</p>
          </div>
        ) : (
          asking && (
            <div className="errand-foot errand-foot-end">
              <div className="errand-foot-actions">
                <Btn disabled={busy !== null} onClick={() => all(false)}>
                  {VAULT_SAY_NONE}
                </Btn>
                <Btn disabled={busy !== null} onClick={() => all(true)}>
                  {VAULT_SAY_ALL}
                </Btn>
              </div>
            </div>
          )
        )}
        {refusal && (
          <p className="field-msg" role="alert">
            {refusal}
          </p>
        )}
      </div>
    </li>
  );
}
