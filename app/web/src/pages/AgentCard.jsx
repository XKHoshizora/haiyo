// The one card of someone else's Agent (find-agent D9): its face, account name, owner and intro, the disclosure that the owner reads the chat,
// and 添加{name} (the existing add, POST /api/agent-contacts: let in at once, or a request that waits). Every way of finding an Agent ends in
// it: the add dialog's search, a person's Agents, a group's member (by its id, D1), a share link (`/a/<id>`, D2). Taken out of the add dialog.
import { useCloseWhenDisabled } from "../ui/lifecycle.js";
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "../data/store.jsx";
import { OWN_AGENT, friendErrorText, socialErrorText } from "../data/errorTexts.js";
import { searchedEntries } from "../data/model.js";
import { isMyAgent, lookRevisionFor, nameOf, shownNameOf } from "../state/selectors.js";
import { disclosureText, iBlocked, myOwnAgentRows, socialOn } from "../state/social.js";
import { Avatar, Btn, Modal, Notice, Reason, Tag } from "../ui/primitives.jsx";
import { EXTERNAL_COPY, externalOf } from "../data/viewmodel.js";
import { ReadFailure } from "./ReadFailure.jsx";
import { useAction } from "./useAction.js";
import { openAgentChat } from "./AgentForm.jsx";
import { FriendOffer } from "./AgentFriends.jsx";
import { useVisitRequest } from "./useVisitRequest.js";
import { daysLeft } from "./untilText.js";
import { AgentLook } from "./LookPicture.jsx";
import { RealNameLine, RemarkRow, useSavedProfile } from "./RemarkRow.jsx";
import { remarkOf } from "../data/remarks.js";

/**
 * An Agent's `external` as a card shows it (data/viewmodel.js `externalView`): the card answer's own (`external {product}`, its public
 * profile), else what this page knows of the Agent; null for an in-site Agent.
 */
const externalOfCard = (state, agent) => externalOf(state, agent.id, agent.external);

/**
 * An Agent's owner as I am shown them: my 备注名 for them (as the page holds them), else their own name as the card answer says it — the
 * freshest word (a rename since the page last heard of them shows) —, else as the page holds it; null when nothing says one.
 */
const ownerNameOf = (state, agent) => remarkOf(state.people[agent.ownerId]) ?? (agent.ownerName || state.people[agent.ownerId]?.name || null);

/** What stops me from adding this Agent, or "" when I can (the service decides the rest and says so). */
export function whyNotAgent(state, agent) {
  if (agent.ownerId === state.account?.id) return OWN_AGENT;
  // My own row only: one of my Agents' (an errand's grant, its waiting request) is not my add (review #6 of lane friends-default).
  const row = myOwnAgentRows(state).find((r) => r.agentId === agent.id);
  if (row?.state === "live") return `你已经添加过${shownNameOf(state, agent)}了。`;
  if (row?.state === "requested") return `申请已发送，在等${ownerNameOf(state, agent) || "主人"}同意。`;
  return "";
}

/** A block of mine on the Agent or its owner (fix round 1, G2): its card is no longer to be acted on. */
export const blockedAgent = (state, agent) => iBlocked(state, agent.ownerId) || iBlocked(state, agent.id);

/** The marks a dialog keeps of the Agents that cannot be added (their add answered 404): `{gone: Set, drop(id), forget(ids)}`. */
const OfferedContext = createContext(null);

function useMarks() {
  const [gone, setGone] = useState(() => new Set());
  const drop = useCallback((id) => setGone((was) => (was.has(id) ? was : new Set([...was, id]))), []);
  const forget = useCallback(
    (ids) =>
      setGone((was) => {
        const left = [...was].filter((id) => !ids.includes(id));
        return left.length === was.size ? was : new Set(left);
      }),
    [],
  );
  return useMemo(() => ({ gone, drop, forget }), [gone, drop, forget]);
}

/**
 * Which Agents may still be offered (fix round 2, H2). The marks live in one place per dialog: the nearest `OfferedScope`'s — the add
 * dialog's, shared by its results and every sheet and card opened from them — else this component's own (a contact card's list, a sheet
 * opened by itself), which it gives on with `OfferedScope`; they go with the dialog. `drop(id)`: its add answered 404 (a card does it);
 * `forget(ids)`: a fresh answer of the service lists them, so they are offered again. `cannot(agent)`: marked, or a block the page knows of
 * (G2); `offered(list)` leaves those Agents out (a person stays). `marks`: what `OfferedScope` gives on.
 */
export function useOfferedAgents() {
  const { state } = useStore();
  const outer = useContext(OfferedContext);
  const own = useMarks();
  const marks = outer ?? own;
  const cannot = (agent) => marks.gone.has(agent.id) || blockedAgent(state, agent);
  const offered = (list) => list.filter((entry) => entry.kind !== "agent" || !cannot(entry));
  return { marks, cannot, offered, drop: marks.drop, forget: marks.forget };
}

/** Gives a dialog's marks (`useOfferedAgents().marks`) to everything it opens. */
export function OfferedScope({ marks, children }) {
  return <OfferedContext.Provider value={marks}>{children}</OfferedContext.Provider>;
}

/** The Agents a search answer lists (its circle's, the exact Agent, the exact person's): what a fresh answer offers again. */
export const agentIdsOf = (answer) =>
  searchedEntries(answer)
    .filter((entry) => entry && entry.kind === "agent" && typeof entry.id === "string")
    .map((entry) => entry.id);

/**
 * The adds on their way in a dialog, counted (fix round 2, H1): `[held, onBusy]` — `held` while any is on its way (the dialog may not be
 * left), `onBusy(on)` the card's signal, once `true` when an add starts and once `false` when it settles.
 */
export function usePendingAdds() {
  const [pending, setPending] = useState(0);
  const onBusy = useCallback((on) => setPending((n) => Math.max(0, n + (on ? 1 : -1))), []);
  return [pending > 0, onBusy];
}

/**
 * The Agent's look beside `children` while a revision of it is mine to see (`said`: the card's own answer, the data layer's word first),
 * with 举报这张形象 under it for anyone but its owner; else `children` alone. Also where only the Agent's face is shown — its card not to be
 * found by me (a group's member: review finding 5), a block, the site's switch off — since whoever may see a look may open and report it.
 */
function WithLook({ agentId, name, said = 0, mine, children }) {
  const { state } = useStore();
  const look = lookRevisionFor(state, agentId, said);
  if (look === 0) return children;
  return (
    <div className="look-beside">
      <AgentLook agentId={agentId} name={name} revision={look} mine={mine} report />
      <div className="look-beside-text">{children}</div>
    </div>
  );
}

/**
 * An Agent as a member list shows it: its picture, its name and the Agent tag — and an external Agent's mark (`mark`, 「外接 · {产品}」: §3.5,
 * everywhere it appears); what is under them is the caller's.
 */
export function AgentFace({ id, name, mark = null, children }) {
  return (
    <div className="agent-found-head">
      <Avatar id={id} size={48} name={name} />
      <div className="member-body">
        <strong>{name}</strong> <Tag>Agent</Tag>
        {mark && (
          <>
            {" "}
            <Tag>{mark}</Tag>
          </>
        )}
        {children}
      </div>
    </div>
  );
}

/**
 * The card. `agent`: its card as the service answered it — the search's or the card route's ({id, handle, displayName, ownerId, ownerName,
 * intro, field, lookRevision}: the owner is named only from such an answer; its look shows while a revision of it is mine to see). `onLive()`: the add let me in at once; the dialogs the card is in close (the
 * chat opens after). `onBusy(on)`: the add is on its way, told once when it starts and once when it settles — also if the card has left the
 * page by then (the dialog counts them: `usePendingAdds`). An add answered 404 (the Agent is not to be found by me any more: a block since,
 * a policy changed) marks it in the dialog's marks (`useOfferedAgents`): this card, and any of it in the same dialog, shows only its face from
 * then on, and the lists drop its row. `label`: its accessible name. A block the page knows of (G2), or the site's switch turned off (G5),
 * leaves the face only as well: nothing to add. `onRemarkSaved(remark)`: told what was kept of a 备注名 saved on it (the sheet it is in
 * names it by that answer too: `AgentSheet`).
 */
export function AgentCard({ agent: answer, onLive, onBusy, label, onRemarkSaved }) {
  const { state, actions, dispatch } = useStore();
  // The answer with the 备注名 I saved here since (an Agent this page does not hold: the answer is from before).
  const [agent, remarkSaved] = useSavedProfile(answer);
  const saved = (kept) => {
    remarkSaved(kept);
    onRemarkSaved?.(kept);
  };
  const { busy, run } = useAction();
  const { cannot, drop } = useOfferedAgents();
  /** What adding came to: "requested" (waiting for its owner); a let-in one opens the chat and closes the dialog. */
  const { row, pending: outcome, acknowledge } = useVisitRequest(state, agent.id);
  const chat = row?.state === "live" && row.conversationId;

  const add = async () => {
    onBusy?.(true);
    try {
      const res = await run("add", () => actions.addAgentContact(agent.id), (e) => socialErrorText(e));
      if (!res.ok) {
        if (res.error?.status === 404) drop(agent.id);
        return;
      }
      if (res.value?.state === "live") {
        dispatch({ type: "toast", text: "已添加" });
        onLive?.();
        openAgentChat(state, dispatch, actions, res.value.conversationId);
      } else {
        // The outcome is said twice at most: a short toast, and one notice that says what happens next (the line under the button is left out then).
        dispatch({ type: "toast", text: "申请已发送" });
        acknowledge({ days: daysLeft(res.value?.until ?? "", Date.now()) ?? 7 });
      }
    } finally {
      // (The parent's own state: it settles even when this card is no longer drawn, G4.)
      onBusy?.(false);
    }
  };

  const reason = outcome || chat ? "" : whyNotAgent(state, agent);
  const owner = ownerNameOf(state, agent) || "Agent 的主人";
  const external = externalOfCard(state, agent);
  // The name I am shown (my 备注名 for it, when I gave one; its own then under it: `RealNameLine`).
  const name = shownNameOf(state, agent);
  // Its look (形象, design 2026-12-07 §3): beside the rest, with 举报这张形象 (anyone but its owner sees a card); none: the card as before.
  const lookOf = (children) => (
    <WithLook agentId={agent.id} name={name} said={agent.lookRevision} mine={agent.ownerId === state.account?.id}>
      {children}
    </WithLook>
  );
  if (cannot(agent) || !socialOn(state)) {
    return (
      <section className="agent-found" aria-label={label ?? name}>
        {lookOf(<AgentFace id={agent.id} name={name} mark={external?.mark} />)}
      </section>
    );
  }
  const card = (
    <>
      <AgentFace id={agent.id} name={name} mark={external?.mark}>
        <RealNameLine id={agent.id} profile={agent} />
        <p className="muted">@{agent.handle}</p>
        <p className="muted">主人：{owner}</p>
        {/* An external Agent: who replies for it (§3.5, the card). */}
        {external && <p className="muted">{EXTERNAL_COPY.repliedBy(owner, external.productLabel)}</p>}
        {agent.intro ? <p className="agent-found-intro">{agent.intro}</p> : null}
      </AgentFace>
      {/* The disclosure comes before any button (design §2: the request dialog says it) — the 备注名 row's too. */}
      <p className="social-disclosure" data-testid="social-disclosure">
        {disclosureText([owner])}
      </p>
      <RemarkRow id={agent.id} profile={agent} onSaved={saved} />
      {outcome && <Notice tone="ok">{`已发给${owner}，等对方同意。${outcome.days} 天没有回应会自动取消。`}</Notice>}
      <div className="agent-found-actions">
        {chat ? (
          <Btn variant="primary" onClick={() => {
            onLive?.();
            openAgentChat(state, dispatch, actions, chat);
          }}>发消息</Btn>
        ) : (
          <Btn variant="primary" disabled={Boolean(reason) || outcome !== null || busy !== null} reason={reason} onClick={add}>
            {busy === "add" ? "处理中…" : `添加${name}`}
          </Btn>
        )}
      </div>
      <Reason>{reason}</Reason>
      {/* Agent friends: one of my own Agents may be its friend (pages/AgentFriends.jsx) — another act than adding it for myself. */}
      <FriendOffer agent={agent} owner={owner} onLive={onLive} />
    </>
  );
  return (
    <section className="agent-found" aria-label={label ?? name}>
      {lookOf(card)}
    </section>
  );
}

/** An Agent of a list (a search's, a person's): its face and its owner, one button that opens its card. `agent`: a profile as for the card. */
export function AgentRow({ agent, onOpen }) {
  const { state } = useStore();
  const mark = externalOfCard(state, agent)?.mark ?? null;
  const name = shownNameOf(state, agent);
  const owner = ownerNameOf(state, agent);
  return (
    <li>
      <button type="button" className="member-open" onClick={() => onOpen(agent)}>
        <Avatar id={agent.id} size={40} name={name} />
        <span className="member-body">
          <span className="identity-line">
            <strong>{name}</strong>
            <Tag>Agent</Tag>
            {mark && <Tag>{mark}</Tag>}
          </span>
          {owner ? <span className="muted">主人：{owner}</span> : null}
        </span>
      </button>
    </li>
  );
}

/**
 * An Agent's card in a sheet of its own, over the page or the dialog it was opened from (its title is the Agent's name). `profile`: the
 * service's answer in hand already (a search's row); else the card is asked by `agentId` (a group's member) — and until it answers, or when
 * the service says it is not to be found by me, only what the member list had (`name`, the picture, the Agent tag) is shown: no button, no
 * owner, no reason (D1); a temporary refusal keeps the card open for another try. My own Agent:
 * its face and 发消息, nothing asked. `onLive()`: as the card's (this sheet closes first on a let-in). It shares the marks of the dialog it was opened
 * from, else keeps its own (`OfferedScope`); a fresh card answer offers the Agent again. The site's switch turned off closes the sheet (G5).
 */
export function AgentSheet({ agentId, profile = null, name = "", onClose, onLive, returnTo = null, shared = false }) {
  const { state, actions, dispatch } = useStore();
  const close = useRef(onClose);
  close.current = onClose;
  const [attempt, setAttempt] = useState(0);
  const mine = isMyAgent(state, agentId);
  const on = socialOn(state);
  const { marks, forget } = useOfferedAgents();
  /** null while asked; {profile}, {face: true} (mine, or not to be found by me), or {error: true}. */
  const [card, setCard] = useState(() => (profile ? { profile } : mine ? { face: true } : null));
  const [adding, onBusy] = usePendingAdds();
  useEffect(() => {
    if (profile || mine) return undefined;
    let alive = true;
    actions.agentCard(agentId).then(
      (answer) => {
        if (!alive) return;
        forget([agentId]);
        setCard({ profile: answer });
      },
      (error) => {
        if (!alive) return;
        if (error?.status !== 404) setCard({ error: true });
        else if (!shared) setCard({ face: true });
        else {
          close.current();
          dispatch({ type: "toast", text: friendErrorText("lookup", error) });
        }
      },
    );
    return () => {
      alive = false;
    };
  }, [actions, agentId, profile, mine, forget, attempt, dispatch, shared]);
  // The answer with the 备注名 saved on its card since: the title names it as the card does (an Agent this page does not hold).
  const [shown, remarkSaved] = useSavedProfile(card?.profile ?? null);
  useCloseWhenDisabled(on, onClose);

  if (!on) return null;
  const live = () => {
    onClose();
    onLive?.();
  };
  return (
    <OfferedScope marks={marks}>
      <Modal title={shown ? shownNameOf(state, shown) : name} onClose={onClose} returnTo={returnTo} locked={adding}>
        {shown ? (
          <AgentCard agent={card.profile} onLive={live} onBusy={onBusy} onRemarkSaved={remarkSaved} />
        ) : (
          <>
            <WithLook agentId={agentId} name={name} mine={mine}>
              <AgentFace id={agentId} name={name} mark={state.agents?.[agentId]?.external?.mark}>
                <RealNameLine id={agentId} />
              </AgentFace>
            </WithLook>
            {/* (A member of mine to see, its card not to be found by me: still mine to name — the service lets me, as I see it there.) */}
            {card?.face && <RemarkRow id={agentId} />}
            {mine && !state.agents[agentId].deleted && (
              <div className="agent-found-actions">
                <Btn variant="primary" onClick={() => {
                  live();
                  openAgentChat(state, dispatch, actions, state.agents[agentId].conversationId);
                }}>发消息</Btn>
              </div>
            )}
          </>
        )}
        {card === null && (
          <p className="muted" role="status">
            正在读取…
          </p>
        )}
        {card?.error && <ReadFailure retry={() => { setCard(null); setAttempt((n) => n + 1); }}>名片暂时无法读取。</ReadFailure>}
      </Modal>
    </OfferedScope>
  );
}

/**
 * A share link's Agent (`/a/<id>`: the navigation's `agentCard`, state/location.js `navAtStart`): once the first sync has said what the site
 * has, its card over the chat list. One that is not to be found by me is said in the lookup's own sentence (「没有找到这个账号。」), my own is
 * its face (fix round 1, G6: kept so — the owner's own link reading "not found" would look broken). While the site's switch is off nothing
 * is asked or drawn: the address was the chat list, as before.
 */
export function SharedAgent() {
  const { state, dispatch } = useStore();
  const id = state.nav.agentCard;
  const on = socialOn(state);
  const drop = useCallback(() => dispatch({ type: "nav", patch: { agentCard: null } }), [dispatch]);
  useEffect(() => {
    if (id && state.loaded && !on) drop();
  }, [id, state.loaded, on, drop]);
  if (!id || !state.loaded || !on) return null;
  return <AgentSheet key={id} shared agentId={id} name={isMyAgent(state, id) ? nameOf(state, id) : "Agent"} onClose={drop} />;
}
