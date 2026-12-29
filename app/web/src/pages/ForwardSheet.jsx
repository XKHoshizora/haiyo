// 转发 (docs/design/2026-12-29-forwarding.md): to which chats, in one sheet, over whatever page it was opened from. Each chat is asked on its own, one
// after the other: one that was not reached stays ticked with the reason, and 重试 goes to those alone. Nothing is said to be sent before the answer.
import React, { useEffect, useRef, useState } from "react";
import { useStore } from "../data/store.jsx";
import { rowsByName } from "../state/nameOrder.js";
import { accountNames, convTitle, listedConvs, messageGone, myAgents, openChatWith, publishBlock } from "../state/selectors.js";
import { eligibleFriends, pictureConv } from "../state/social.js";
import { useMounted } from "../ui/lifecycle.js";
import { Btn, ConvAvatar, Modal, Tag } from "../ui/primitives.jsx";
import { ConvTag, SearchBox, matchesConv } from "./ChatList.jsx";
import { TEXT_LIMIT } from "./Composer.jsx";
import { lineOf } from "./messageActions.js";

/** How many chats one forward goes to (WeChat's number). */
export const CHATS_MAX = 9;

/** The chats something can be forwarded to, each once: those of the list as it stands there, then those I took off it, and those with a friend or an Agent of mine that stand in none. */
export function forwardChats(state) {
  const listed = listedConvs(state);
  const others = [...eligibleFriends(state), ...rowsByName(myAgents(state)).map((agent) => agent.id)].map((id) => openChatWith(state, id));
  const all = [...listed.filter((c) => !c.offList), ...listed.filter((c) => c.offList), ...others];
  return [...new Set(all)].filter((c) => c && publishBlock(state, c) === null);
}

/** What is being sent, on one line: a message its words, several how many and which way. */
const whatIsSent = (state, msgs, merged) => (merged || msgs.length > 1 ? `${merged ? "合并" : "逐条"}转发 ${msgs.length} 条消息` : lineOf(state, msgs[0]));

function ForwardSheet({ forward: { from, merged, onSent }, msgs, onClose }) {
  const { state, dispatch, actions } = useStore();
  const mounted = useMounted();
  // (As they stood when it was opened: a message that comes in meanwhile moves no row from under the finger.)
  const [chats] = useState(() => forwardChats(state));
  const [picked, setPicked] = useState([]);
  const [reached, setReached] = useState([]);
  /** Why it did not reach a chat, by its id: those of the last press alone. */
  const [missed, setMissed] = useState({});
  const [note, setNote] = useState("");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  /** One key a chat for as long as this is open: an answer that was lost is asked for again, never sent again. */
  const txns = useRef({});
  const form = useRef(null);

  const accounts = accountNames(state, chats);
  const q = query.trim().toLowerCase();
  const rows = chats
    .map((c) => state.convs[c.id] ?? c)
    .filter((c) => matchesConv(state, c, q) && (picked.includes(c.id) || reached.includes(c.id) || (state.convs[c.id] && publishBlock(state, c) === null)));
  const failures = Object.keys(missed);
  const again = failures.length > 0 && picked.every((id) => missed[id]);

  const toggle = (id) => setPicked(picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id]);
  const send = async (event) => {
    event.preventDefault();
    if (busy || picked.length === 0) return;
    setBusy(true);
    setMissed({});
    const reasons = {};
    let done = 0;
    for (const id of picked) {
      // (Closed by the person: what has not gone does not go.)
      if (!mounted.current) break;
      txns.current[id] ??= actions.newTxn();
      const res = await actions.forwardMessages(id, { from, seqs: msgs.map((m) => m.seq), merged, note, clientTxn: txns.current[id] });
      if (!res.ok) {
        reasons[id] = res.text;
        continue;
      }
      done += 1;
      setReached((was) => [...was, id]);
      setPicked((was) => was.filter((x) => x !== id));
    }
    const all = done === picked.length;
    if (all) {
      onSent?.();
      dispatch({ type: "toast", text: "已转发" });
      if (mounted.current) onClose();
    } else if (mounted.current) {
      setBusy(false);
      setQuery("");
      setMissed(reasons);
    } else if (done > 0) dispatch({ type: "toast", text: `已转发给 ${done} 个会话，其余的没有发` });
    else if (Object.keys(reasons).length > 0) dispatch({ type: "toast", text: `没转发出去：${Object.values(reasons)[0]}` });
  };
  // What went wrong is brought into sight: the chat may stand far down a long list.
  useEffect(() => {
    form.current?.querySelector(".forward-missed")?.scrollIntoView?.({ block: "nearest" });
  }, [missed]);

  const titleOf = (id) => convTitle(state, state.convs[id] ?? chats.find((c) => c.id === id));
  const said = failures.length === 1 ? `没转发给${titleOf(failures[0])}：${missed[failures[0]]}` : failures.length > 1 ? `有 ${failures.length} 个会话没转发到，原因写在各自下面` : null;
  return (
    <Modal title="转发给" onClose={onClose} steady footer={
      <>
        <p className="forward-what" aria-label="要转发的内容">{whatIsSent(state, msgs, merged)}</p>
        <div className="field forward-note">
          <input form="forward-form" value={note} maxLength={TEXT_LIMIT} disabled={busy} onChange={(e) => setNote(e.target.value)} placeholder="留句话（可不填）" aria-label="留句话" autoComplete="off" />
        </div>
        {said && <p className="field-msg" role="alert">{said}</p>}
        <Btn onClick={onClose}>取消</Btn>
        <Btn variant="primary" type="submit" form="forward-form" disabled={busy || picked.length === 0}>
          {busy ? "发送中…" : again ? "重试" : picked.length > 1 ? `发送（${picked.length}）` : "发送"}
        </Btn>
      </>
    }>
      <SearchBox value={query} onChange={setQuery} placeholder="搜索联系人、群聊" />
      <form id="forward-form" ref={form} onSubmit={send} noValidate>
        <fieldset className="checks" disabled={busy}>
          <legend>已选 {picked.length} 个，最多 {CHATS_MAX} 个</legend>
          {rows.map((c) => (
            <label key={c.id}>
              <input type="checkbox" checked={picked.includes(c.id)} disabled={reached.includes(c.id) || (picked.length >= CHATS_MAX && !picked.includes(c.id))} onChange={() => toggle(c.id)} />
              <ConvAvatar conv={pictureConv(state, c)} size={28} />
              <span>
                {convTitle(state, c)} <ConvTag c={c} /> {accounts[c.id] && <small>{accounts[c.id]}</small>} {reached.includes(c.id) && <Tag tone="ok">已转发</Tag>}
                {missed[c.id] && <small className="forward-missed">{missed[c.id]}</small>}
              </span>
            </label>
          ))}
        </fieldset>
        {rows.length === 0 && <p className="muted">{q ? "没有找到，换个名字试试" : "还没有可以转发的会话"}</p>}
      </form>
    </Modal>
  );
}

/**
 * The messages the store holds to be forwarded (`forward/open`: `{from, msgs, merged, onSent?}`, `msgs` as their chat shows them). One that is taken back or
 * removed meanwhile does not go along; with none left there is nothing to send, and it says so.
 */
export function ForwardHost() {
  const { state, dispatch } = useStore();
  const forward = state.forwarding;
  const msgs = forward ? forward.msgs.filter((m) => !messageGone(state, forward.from, m.seq)) : [];
  const gone = forward !== null && msgs.length === 0;
  const close = () => dispatch({ type: "forward/close" });
  useEffect(() => {
    if (!gone) return;
    close();
    dispatch({ type: "toast", text: "要转发的消息已经撤回或删除了" });
  }, [gone]);
  return forward && !gone ? <ForwardSheet forward={forward} msgs={msgs} onClose={close} /> : null;
}
