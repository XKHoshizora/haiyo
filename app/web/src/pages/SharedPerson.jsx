// A link's person (`/u/<account id>`, what their QR code holds: docs/design/2027-01-02-friend-request-note-and-qr-card.md): their profile over
// the chat list, where a friend request can be sent at once. The navigation's `personCard` names them (state/location.js `shareLinkOf`), as
// `agentCard` does an Agent's (AgentCard.jsx `SharedAgent`).
import React, { useCallback, useEffect, useState } from "react";
import { useStore } from "../data/store.jsx";
import { friendErrorText } from "../data/errorTexts.js";
import { Modal } from "../ui/primitives.jsx";
import { PersonProfile } from "./PersonProfile.jsx";
import { ReadFailure } from "./ReadFailure.jsx";

/** Once the first sync is there, the profile of whom the link names — my own too, which says it is mine. */
export function SharedPerson() {
  const { state, dispatch } = useStore();
  const id = state.nav.personCard;
  const drop = useCallback(() => dispatch({ type: "nav", patch: { personCard: null } }), [dispatch]);
  return id && state.loaded ? <LinkedProfile key={id} id={id} onClose={drop} /> : null;
}

/** Read by the id, and how they stand to me with my friends and requests; then the profile. Nobody to be found: said in the lookup's own sentence, and nothing stays open. Any other failure can be tried again. */
function LinkedProfile({ id, onClose }) {
  const { state, actions, dispatch } = useStore();
  /** null while asked; {person}, or {error: true}. */
  const [card, setCard] = useState(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    actions.personCard(id).then(
      (person) => alive && setCard({ person }),
      (error) => {
        if (!alive) return;
        if (error?.status !== 404) {
          setCard({ error: true });
          return;
        }
        onClose();
        dispatch({ type: "toast", text: friendErrorText("lookup", error) });
      },
    );
    return () => {
      alive = false;
    };
  }, [actions, id, attempt, onClose, dispatch]);

  if (card?.person && state.socialLoaded) return <PersonProfile person={card.person} onClose={onClose} />;
  return (
    <Modal title="名片" onClose={onClose}>
      {!card?.error && (
        <p className="muted" role="status">
          正在读取…
        </p>
      )}
      {card?.error && <ReadFailure retry={() => { setCard(null); setAttempt((n) => n + 1); }}>名片暂时无法读取。</ReadFailure>}
    </Modal>
  );
}
