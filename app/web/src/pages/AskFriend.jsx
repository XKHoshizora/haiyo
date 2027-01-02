// A friend request, wherever one can be sent (docs/design/2027-01-02-friend-request-note-and-qr-card.md): one sentence may go with it, written
// over its button. Where none can be sent the button stands alone, off, with the reason; and so it does over a chat (`plain`), where there is
// no room for a field.
import React, { useEffect, useState } from "react";
import { requestNote as noteProblem } from "../auth/validation.js";
import { friendErrorText } from "../data/errorTexts.js";
import { useStore } from "../data/store.jsx";
import { requestWith } from "../state/social.js";
import { Btn, Field, focusInvalid } from "../ui/primitives.jsx";
import { useAction } from "./useAction.js";

/**
 * Asks `person` ({id, handle}) to be my friend. `children`: the button's words, `icon` before them; what else is given is the button's.
 * `reason`: why it cannot be done now. `action`: the `useAction()` of the dialog it is in, when one action at a time is the dialog's. After
 * a request of mine nobody answered in time the field holds what I wrote with that one.
 */
export function AskFriend({ person, action = null, reason = "", plain = false, icon = null, children, ...button }) {
  const { state, actions, dispatch } = useStore();
  const own = useAction();
  const { busy, run } = action ?? own;
  const last = requestWith(state, person.id);
  /** What I typed; null while I have not. */
  const [typed, setTyped] = useState(null);
  const note = typed ?? (last?.mine && last.note ? last.note : "");
  const [error, setError] = useState("");
  /** Asked, and not in the list of requests yet: pressed once more it would only be refused. */
  const [asked, setAsked] = useState(false);
  useEffect(() => {
    if (reason) setAsked(false);
  }, [reason]);

  const send = async (event) => {
    event.preventDefault();
    if (busy !== null) return;
    const problem = plain ? "" : noteProblem(note);
    setError(problem);
    if (problem) {
      focusInvalid(event.currentTarget);
      return;
    }
    const res = await run("send", () => actions.sendFriendRequest(person.handle, plain ? "" : note.trim()), (e) => friendErrorText("sendRequest", e));
    if (!res.ok) return;
    setAsked(true);
    dispatch({ type: "toast", text: "好友申请已发送" });
  };

  const off = Boolean(reason) || asked;
  const press = (how) => (
    <Btn variant="primary" {...button} {...how} disabled={off || busy !== null} reason={reason}>
      {icon}
      {busy === "send" ? "发送中…" : children}
    </Btn>
  );
  if (plain || off) return press({ onClick: send });
  return (
    <form className="ask-friend" onSubmit={send} noValidate>
      <Field label="附一句话（选填）" error={error}>
        <input
          value={note}
          onChange={(e) => {
            setTyped(e.target.value);
            setError("");
          }}
          readOnly={busy === "send"}
          autoComplete="off"
          enterKeyHint="send"
        />
      </Field>
      {/* (Under a field it is as high as the other buttons under one.) */}
      {press({ type: "submit", small: false })}
    </form>
  );
}
