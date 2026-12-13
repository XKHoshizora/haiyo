// An Agent's look (形象, design 2026-12-07 §3 "Where it appears", §5) where others and its owner see it: the picture at card size (the
// Agent's 资料 tab, its card, 会话资料), and the large one in the viewer — opened from that picture or from the chat header's avatar. A look is
// shown only while the reader may see a revision of it (`lookRevision` > 0); the files are asked for by that revision, `card` for the
// card size and `full` for the viewer, so a picture replaced or taken away is never shown from an old address. When the revision goes to
// 0 (taken away, hidden, no longer mine to see) an open viewer closes. Static pictures only; never in bubbles, backgrounds or lists.
import React, { useEffect, useRef, useState } from "react";
import { useStore } from "../data/store.jsx";
import { agentLookUrl } from "../api/routes.js";
import { isMyAgent, lookRevisionFor, nameOf } from "../state/selectors.js";
import { isSocialConv, socialEnds } from "../state/social.js";
import { SingleImageViewer } from "../ui/ImageViewer.jsx";
import { LookReportButton } from "./LookReport.jsx";

/** The words of the button the look's picture (and, with a look, the chat header's avatar) is: what it opens. */
export const lookButtonLabel = (name) => `查看${name}的形象`;

/**
 * The Agent whose avatar a chat's header (and its 会话资料) shows, or null: my Agent's own conversation's Agent, a social conversation's Agent
 * (`pictureConv`'s). A person's chat and a group show no Agent's look.
 */
export function lookAgentOf(state, conv) {
  if (conv.type === "agent") return conv.agentId ?? null;
  // A group of Agents has no one Agent it is "of": its picture is the group's, never one member's look.
  if (isSocialConv(conv)) return conv.social?.kind === "group" ? null : socialEnds(state, conv).agentId ?? null;
  return null;
}

/**
 * The look's picture at card size: the whole picture fitted in a 3:4 frame (nothing is cut), and a button that opens it large
 * (`onOpen(opener)`). A file that does not load (a revision gone between the word and the asking, or the network away) is not drawn at
 * all — until the connection is live again: then it is asked for once more (LOOK-22), as an open viewer asks whether it still may show.
 */
export function LookPicture({ agentId, name, revision, onOpen, className = "" }) {
  const { state } = useStore();
  const src = agentLookUrl(agentId, "card", revision);
  const [failed, setFailed] = useState(null);
  const live = state.connection === "live";
  useEffect(() => {
    if (live) setFailed(null);
  }, [live]);
  if (failed === src) return null;
  return (
    <button type="button" className={`look-picture ${className}`.trim()} aria-label={lookButtonLabel(name)} onClick={(event) => onOpen(event.currentTarget)}>
      <img key={src} src={src} alt="" decoding="async" draggable={false} onError={() => setFailed(src)} />
    </button>
  );
}

/**
 * The look large: the viewer's single picture (`full`), with 举报这张形象 in its bar for anyone but the owner (`mine`). It follows the
 * revision it is given: a new one shows the new picture, 0 closes it (`onClose`). After a reconnect the service is asked whether the
 * revision shown is still mine to see — a change pushed while the connection was away was missed (the service tells whoever opened a
 * look of its changes only while connected) — and a no closes it.
 */
export function LookViewer({ agentId, name, revision, mine, opener, onClose }) {
  const { state, actions } = useStore();
  const closing = useRef(onClose);
  closing.current = onClose;
  useEffect(() => {
    if (revision === 0) closing.current();
  }, [revision]);
  const connection = state.connection;
  const before = useRef(connection);
  useEffect(() => {
    const was = before.current;
    before.current = connection;
    // (Live again after anything else — a reconnect, or a page that was paused while hidden.)
    if (connection !== "live" || was === "live" || revision === 0) return undefined;
    let alive = true;
    actions.lookStillShown(agentId, revision).then((shown) => {
      if (alive && shown === false) closing.current();
    });
    return () => {
      alive = false;
    };
  }, [connection, agentId, revision, actions]);
  if (revision === 0) return null;
  const image = { id: `look:${agentId}:${revision}`, src: agentLookUrl(agentId, "full", revision), text: `${name}的形象`, who: name };
  const report = mine ? null : <LookReportButton agentId={agentId} name={name} revision={revision} dark />;
  return <SingleImageViewer image={image} opener={opener} extra={report} onClose={onClose} />;
}

/**
 * The look where a page shows it: its picture, opening the viewer; `report`: 举报这张形象 under the picture as well (the card's, for anyone
 * but the owner). Nothing while there is no revision to show — and a viewer open then closes.
 */
export function AgentLook({ agentId, name, revision, mine = false, report = false, className = "" }) {
  const [opener, setOpener] = useState(null); // the element it was opened from, while the viewer is open
  return (
    <>
      {revision > 0 && (
        <div className={`look-figure ${className}`.trim()}>
          <LookPicture agentId={agentId} name={name} revision={revision} onOpen={setOpener} />
          {report && !mine && <LookReportButton agentId={agentId} name={name} revision={revision} />}
        </div>
      )}
      {opener && <LookViewer agentId={agentId} name={name} revision={revision} mine={mine} opener={opener} onClose={() => setOpener(null)} />}
    </>
  );
}

/**
 * The chat header's avatar of an Agent (design §3: unchanged, except that with a look it becomes the button 「查看{name}的形象」, which
 * opens the large picture). `children`: the avatar as drawn; without a look it is drawn as it is. Also a group's member row of an Agent
 * while the site's social switch is off (`className` "member-open": the row is the button; review finding 5).
 */
export function LookAvatarButton({ agentId, className = "look-avatar", children }) {
  const { state } = useStore();
  const [opener, setOpener] = useState(null);
  const revision = agentId ? lookRevisionFor(state, agentId) : 0;
  if (revision === 0 && !opener) return children;
  const name = nameOf(state, agentId);
  return (
    <>
      {revision > 0 ? (
        <button type="button" className={className} aria-label={lookButtonLabel(name)} onClick={(event) => setOpener(event.currentTarget)}>
          {children}
        </button>
      ) : (
        children
      )}
      {opener && <LookViewer agentId={agentId} name={name} revision={revision} mine={isMyAgent(state, agentId)} opener={opener} onClose={() => setOpener(null)} />}
    </>
  );
}
