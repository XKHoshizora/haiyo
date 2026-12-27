// A person's profile (find-agent A, D10): their picture, name and account name, 发消息 or the friend request, 「{name}的 Agent」 —
// the Agents of theirs I may see, for whoever knows their account name (R2), each opening the one card (AgentCard.jsx) — and, last, 拉黑 and
// 举报: it is the only page of a stranger met in a group, so it is there whatever the site's social switch says; only their Agents wait for
// it. Also for a person this page holds nothing of (a search's result): the person is what the caller hands in.
import React, { useEffect, useState } from "react";
import { useStore } from "../data/store.jsx";
import { ReadFailure } from "./ReadFailure.jsx";
import { friendErrorText } from "../data/errorTexts.js";
import { ME } from "../data/identities.js";
import { accountOf, isAgent, nameOf, shownNameOf } from "../state/selectors.js";
import { accountLine, dealtWith, directConvWith, iBlocked, relationOf, socialOn } from "../state/social.js";
import { Avatar, Btn, Modal, Reason } from "../ui/primitives.jsx";
import { useAction } from "./useAction.js";
import { BlockAndReport, BlockModal } from "./BlockModal.jsx";
import { AgentRow, AgentSheet, OfferedScope, agentIdsOf, useOfferedAgents } from "./AgentCard.jsx";
import { FaceButton } from "./FaceButton.jsx";
import { RealNameLine, RemarkRow } from "./RemarkRow.jsx";

/** What stops me from writing to this person (a friend) or sending them a request (anyone else), or "" when I can. */
export function whyNot(state, person) {
  if (person.id === state.account?.id) return "这是你自己的账号。";
  if (iBlocked(state, person.id)) return "你已拉黑对方，需先解除拉黑。";
  const account = accountLine(state, person.id);
  if (account) return account;
  const rel = relationOf(state, person.id);
  if (rel === "outgoing") return "申请已发送，等待对方确认。";
  if (rel === "incoming") return "对方已向你发来申请，请在通讯录里处理。";
  return "";
}

/** Opens the direct chat with my friend `id`, or — it exists once we are friends, but this client has not heard of it yet — fetches, and opens it when it arrives. */
export function openPersonChat(state, dispatch, actions, id) {
  const conv = directConvWith(state, id);
  if (conv) {
    dispatch({ type: "nav/openConv", convId: conv.id });
    return;
  }
  dispatch({ type: "nav", patch: { opening: { peerId: id } } });
  actions.syncNow();
}

/**
 * The one thing to do with `person` ({id, handle}): 发消息 with a friend, as on their card in the address book; 发送好友申请 to anyone else.
 * Disabled, with the reason as its title, when it cannot be done (the caller shows `whyNot` under it). `action`: the `useAction()` of the
 * dialog it is in, when one action at a time is the dialog's (the add dialog's 查找 waits for it too). `onOpen()`: the chat opens (the
 * dialogs it is in close).
 */
export function PersonButton({ person, action, onOpen }) {
  const { state, actions, dispatch } = useStore();
  const own = useAction();
  const { busy, run } = action ?? own;
  const reason = whyNot(state, person);
  const send = async () => {
    const res = await run("send", () => actions.sendFriendRequest(person.handle), (e) => friendErrorText("sendRequest", e));
    if (res.ok) dispatch({ type: "toast", text: "好友申请已发送" });
  };
  if (relationOf(state, person.id) === "friend") {
    return (
      <Btn small variant="primary" disabled={Boolean(reason) || busy !== null} reason={reason} onClick={() => {
        onOpen();
        openPersonChat(state, dispatch, actions, person.id);
      }}>
        发消息
      </Btn>
    );
  }
  return (
    <Btn small variant="primary" disabled={Boolean(reason) || busy !== null} reason={reason} onClick={send}>
      {busy === "send" ? "发送中…" : "发送好友申请"}
    </Btn>
  );
}

/** A person of a list (the add dialog's): picture, name and account name as one button that opens their profile; `children` sit beside it. */
export function PersonRow({ person, onOpen, children }) {
  const { state } = useStore();
  const name = shownNameOf(state, person);
  return (
    <li>
      <button type="button" className="member-open" onClick={() => onOpen(person)}>
        <Avatar id={person.id} size={40} name={name} />
        <span className="member-body">
          <strong>{name}</strong>
          <span className="muted">{accountOf(state, person)}</span>
        </span>
      </button>
      {children}
    </li>
  );
}

/**
 * 「{name}的 Agent」 of `person` ({id, handle, displayName}): `agents` when in hand (the add dialog's exact step), else asked by the exact
 * step of their account name (`GET /api/principals/search?exact=1`). A request refused
 * temporarily can be tried again in place. Each opens its card over the page; `onLive()` as the card's.
 * An Agent whose add answered 404, or any of theirs once a block is known, is no longer listed (G2); the marks are the dialog's it is in
 * (the add dialog's), else its own, given on to the cards it opens (fix round 2, H2); its own fresh answer offers its Agents again.
 */
export function PersonAgents({ person, agents: given = null, onLive }) {
  const { state, actions } = useStore();
  const [asked, setAsked] = useState(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const { offered, marks, forget } = useOfferedAgents();
  const agents = offered(given ?? asked ?? []);
  const [open, setOpen] = useState(null);
  // (An account that is stopped has no Agents to find, and has them again once it is restored: asked again as that changes.)
  const account = accountLine(state, person.id);
  useEffect(() => {
    if (given) return undefined;
    let alive = true;
    actions.searchPrincipals(person.handle, { exact: true }).then(
      (res) => {
        if (!alive) return;
        forget(agentIdsOf(res));
        setFailed(false);
        setAsked(res?.exact?.person?.id === person.id && Array.isArray(res.exact.agents) ? res.exact.agents : []);
      },
      () => alive && setFailed(true),
    );
    return () => {
      alive = false;
    };
  }, [actions, person.id, person.handle, given, forget, attempt, account]);

  const title = `${person.displayName}的 Agent`;
  return (
    <OfferedScope marks={marks}>
      {failed && <ReadFailure retry={() => { setFailed(false); setAttempt((n) => n + 1); }}>Agent 列表暂时无法读取。</ReadFailure>}
      {agents.length > 0 && (
        <>
          <h3>{title}</h3>
          <ul className="member-rows" aria-label={title}>
            {agents.map((agent) => (
              <AgentRow key={agent.id} agent={agent} onOpen={setOpen} />
            ))}
          </ul>
        </>
      )}
      {open && <AgentSheet agentId={open.id} profile={open} onClose={() => setOpen(null)} onLive={onLive} />}
    </OfferedScope>
  );
}

/**
 * The profile in a sheet (its title is the person's name), over the page or the dialog it was opened from. `person`: {id, handle (without
 * the @), displayName}; `agents`: their Agents when in hand. `onLive()`: an Agent of theirs let me in at once (this sheet closes first).
 * `met`: the caller knows them from a conversation of ours, so 举报 is offered even when this page holds no trace of it (they left since).
 */
export function PersonProfile({ person, agents = null, onClose, onLive, returnTo = null, met = false }) {
  const { state } = useStore();
  const [blocking, setBlocking] = useState(false);
  // The name I am shown (my 备注名 for them, when I gave one): the sheet's title; their own then under it (`RealNameLine`).
  const name = shownNameOf(state, person);
  const live = () => {
    onClose();
    onLive?.();
  };
  return (
    <Modal title={name} onClose={onClose} returnTo={returnTo}>
      <div className="person-sheet">
        <ul className="member-rows">
          <li>
            <FaceButton id={person.id} name={name}>
              <Avatar id={person.id} size={56} name={name} />
            </FaceButton>
            <div className="member-body">
              <RealNameLine id={person.id} profile={person} />
              <p className="muted">{accountOf(state, person)}</p>
            </div>
            <div className="member-actions">
              <PersonButton person={person} onOpen={live} />
            </div>
          </li>
        </ul>
        <Reason>{whyNot(state, person)}</Reason>
        <RemarkRow id={person.id} profile={person} />
        {socialOn(state) && <PersonAgents person={{ ...person, displayName: name }} agents={agents} onLive={live} />}
        {person.id !== state.account?.id && (
          <div className="contact-quiet">
            <BlockAndReport id={person.id} name={name} onBlock={() => setBlocking(true)} report={met || dealtWith(state, person.id)} />
          </div>
        )}
      </div>
      {blocking && <BlockModal target={person.id} name={name} onClose={() => setBlocking(false)} />}
    </Modal>
  );
}

/**
 * Whether a member of a group opens (`MemberSheet`), in its lists and from the picture beside a message alike: a person always, an Agent
 * while the site's social switch is on (its card is that switch's); never me, nor an erased account.
 */
export function memberOpens(state, id) {
  if (id === ME) return false;
  if (isAgent(state, id)) return socialOn(state) && !state.agents[id].erased;
  return Boolean(state.people[id]) && !state.people[id].erased;
}

/** A member of a group, opened from its lists or from the picture beside a message (`memberOpens`): an Agent's card, asked by its id (D1), or a person's profile. */
export function MemberSheet({ id, onClose }) {
  const { state } = useStore();
  // An erased account (accounts/erase.ts) has nothing to open: its name is all there is.
  if (state.people[id]?.erased || state.agents[id]?.erased) return null;
  if (isAgent(state, id)) return <AgentSheet agentId={id} name={nameOf(state, id)} onClose={onClose} />;
  const who = state.people[id];
  if (!who) return null;
  return <PersonProfile person={{ id, handle: String(who.handle ?? "").replace(/^@/, ""), displayName: who.displayName ?? who.name }} onClose={onClose} met />;
}
