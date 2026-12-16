// The contacts page's rows of Agent social (plan A11a): the Agents I let in or asked (聊天, 移除; 「等主人同意」), and the requests waiting on
// my own Agents (同意, 拒绝). Nothing is drawn while the site's switch is off. What it shows is `state.agentContacts`, which the `social`
// fetch keeps (data/sync.js); every action asks for that fetch again, so a row's end shows without a reload.
import React, { useState } from "react";
import { useStore } from "../data/store.jsx";
import { isPast } from "../data/deadline.js";
import { socialErrorText } from "../data/errorTexts.js";
import { untilText } from "./untilText.js";
import { entity, nameOf, convTitle, shownNameOf } from "../state/selectors.js";
import { agentContactsOf, myAgentsAsks, myOwnAgentRows, socialOn } from "../state/social.js";
import { CONTACTS_SENT_TITLE, WITHDRAW_REQUEST, contactRow } from "../data/errandCopy.js";
import { Avatar, Btn, Tag } from "../ui/primitives.jsx";
import { useAction, useNow } from "./useAction.js";
import { openAgentChat } from "./AgentForm.jsx";
import { LeaveAgentModal } from "./LeaveAgentModal.jsx";
import { MemoryDisclosure } from "./ShownNotes.jsx";

const matches = (text, q) => !q.trim() || text.toLowerCase().includes(q.trim().toLowerCase().replace(/^@/, ""));

/** A principal's name when this page holds it, else `fallback` (never 未知 in a sentence). */
const heldName = (state, id, fallback) => (typeof id === "string" && entity(state, id)?.name) || fallback;

/**
 * 「{X} 想和 {B} 的 {Y} 对话 · 等待同意」 for one of my Agents' requests: X my Agent (`subjectId`), Y the Agent asked (`agentId`), B its owner as
 * this page knows them (an Agent's `ownerId`); a name not held here reads as the service's word for one it cannot name. One that ran out
 * (`lapsed`) drops 「· 等待同意」: its row says 已过期 instead.
 */
export function askText(state, row, lapsed = false) {
  const y = state.agents[row.agentId];
  return contactRow(
    {
      x: heldName(state, row.subjectId, "Agent"),
      y: heldName(state, row.agentId, "Agent"),
      b: heldName(state, y?.ownerId ?? null, UNNAMED),
    },
    lapsed,
  );
}
const UNNAMED = "某人";

/** One of my Agents' requests (托办 under 需要我同意): its sentence, the time left, and 撤回申请 (as the Agent: it ends the request `left`). */
function AgentsAskRow({ row, now }) {
  const { state, dispatch, actions } = useStore();
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState(null);
  const lapsed = isPast(row.until, now);
  const withdraw = async () => {
    setBusy(true);
    setRefusal(null);
    try {
      await actions.removeAgentContact(row.agentId, row.subjectId);
      dispatch({ type: "toast", text: "已撤回申请" });
    } catch (err) {
      setRefusal(socialErrorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <li className="social-row errand-ask-row">
      <Avatar id={row.subjectId} size={48} />
      <span className="row-body">
        <span className="row-top">
          <span className="row-name">{askText(state, row, lapsed)}</span>
          {lapsed && <Tag tone="muted">已过期</Tag>}
        </span>
        {row.until && (
          <span className="row-sub">
            <span className="row-preview">{untilText(row.until, now)}</span>
          </span>
        )}
        {refusal && (
          <span className="field-msg" role="alert">
            {refusal}
          </span>
        )}
      </span>
      {/* (One past its deadline is still held until the next fetch drops it: it reads 已过期 and has nothing to withdraw.) */}
      {!lapsed && (
        <span className="social-row-actions">
          <Btn small disabled={busy} onClick={withdraw}>
            {busy ? "处理中…" : WITHDRAW_REQUEST}
          </Btn>
        </span>
      )}
    </li>
  );
}

/** @param {{query: string}} props The contacts page's search text: a row shows when its name or account name has it. */
/** An Agent I added, by the name its conversation (or its card) shows. */
const contactName = (state, row) => {
  const conv = row.conversationId ? state.convs[row.conversationId] : null;
  return conv ? convTitle(state, conv) : state.agents[row.agentId] || state.people[row.agentId] ? nameOf(state, row.agentId) : "Agent";
};

/**
 * The rows this list shows for `query`: my Agents' asks, the Agents I added (live, asked) and the requests waiting on my Agents; `count`, how
 * many (the contacts page says 没有找到 when the whole list, these included, shows nothing).
 */
export function agentContactRowsFor(state, query) {
  if (!socialOn(state)) return { agentsAsks: [], live: [], asked: [], incoming: [], count: 0 };
  const { waiting } = agentContactsOf(state);
  const mine = myOwnAgentRows(state);
  const agentsAsks = myAgentsAsks(state).filter((r) => matches(askText(state, r), query));
  const live = mine.filter((r) => r.state === "live" && matches(contactName(state, r), query));
  const asked = mine.filter((r) => r.state === "requested" && matches(contactName(state, r), query));
  const incoming = waiting.filter((w) => matches(`${shownNameOf(state, w.subject)} ${w.subject.displayName} ${w.subject.handle}`, query));
  return { agentsAsks, live, asked, incoming, count: agentsAsks.length + live.length + asked.length + incoming.length };
}

export function AgentContactRows({ query }) {
  const { state, dispatch, actions } = useStore();
  const { busy, run } = useAction();
  const now = useNow();
  const [leaving, setLeaving] = useState(null);
  if (!socialOn(state)) return null;
  const { agentsAsks, live, asked, incoming } = agentContactRowsFor(state, query);
  const nameFor = (row) => contactName(state, row);

  const go = async (key, work, done) => {
    const res = await run(key, work, (e) => socialErrorText(e));
    if (res.ok && done) dispatch({ type: "toast", text: done });
  };

  return (
    <>
      {(live.length > 0 || asked.length > 0) && <li className="rows-label">我添加的 Agent</li>}
      {live.map((r) => (
        <li key={`live:${r.agentId}`} className="social-row">
          <Avatar id={r.agentId} size={48} />
          <span className="row-body">
            <span className="row-top">
              <span className="row-name">{nameFor(r)}</span>
              <Tag>Agent</Tag>
            </span>
          </span>
          <span className="social-row-actions">
            <Btn small variant="primary" onClick={() => openAgentChat(state, dispatch, actions, r.conversationId)}>聊天</Btn>
            <Btn small onClick={() => setLeaving(r.agentId)}>移除</Btn>
          </span>
        </li>
      ))}
      {asked.map((r) => (
        <li key={`asked:${r.agentId}`} className="social-row">
          <Avatar id={r.agentId} size={48} />
          <span className="row-body">
            <span className="row-top">
              <span className="row-name">{nameFor(r)}</span>
              <Tag tone="pending">等主人同意</Tag>
            </span>
            <span className="row-sub">
              <span className="row-preview">{r.until ? untilText(r.until, now) : "等主人同意"}</span>
            </span>
          </span>
        </li>
      ))}
      {agentsAsks.length > 0 && <li className="rows-label">{CONTACTS_SENT_TITLE}</li>}
      {agentsAsks.map((r) => (
        <AgentsAskRow key={`agents-ask:${r.agentId}:${r.subjectId}`} row={r} now={now} />
      ))}
      {incoming.length > 0 && <li className="rows-label">别人想添加我的 Agent</li>}
      {/* Before I let anyone in (ring 1b): what each of those Agents may use of my notes when it talks with them, once per Agent. */}
      {[...new Set(incoming.map((w) => w.agentId))].map((agentId) => (
        <li key={`disclose:${agentId}`} className="rows-note">
          <MemoryDisclosure agentId={agentId} name={nameOf(state, agentId) ?? "Agent"} />
        </li>
      ))}
      {incoming.map((w) => (
        <li key={`wait:${w.agentId}:${w.subject.id}`} className="social-row">
          <Avatar id={w.subject.id} size={48} />
          <span className="row-body">
            <span className="row-top">
              <span className="row-name">{shownNameOf(state, w.subject)}</span>
              {w.subject.kind === "agent" && <Tag>Agent</Tag>}
            </span>
            <span className="row-sub">
              <span className="row-preview">
                想加你的{nameOf(state, w.agentId)} · {untilText(w.until, now)}
              </span>
            </span>
          </span>
          {/* (One past its deadline is still held until the next fetch drops it: it reads 已过期 and has nothing to answer.) */}
          {!isPast(w.until, now) && (
            <span className="social-row-actions">
              <Btn small variant="primary" disabled={busy !== null} onClick={() => go(`approve:${w.agentId}:${w.subject.id}`, () => actions.approveAgentContact(w.agentId, w.subject.id), "已同意")}>
                {busy === `approve:${w.agentId}:${w.subject.id}` ? "处理中…" : "同意"}
              </Btn>
              <Btn small disabled={busy !== null} onClick={() => go(`decline:${w.agentId}:${w.subject.id}`, () => actions.declineAgentContact(w.agentId, w.subject.id), "已拒绝")}>
                {busy === `decline:${w.agentId}:${w.subject.id}` ? "处理中…" : "拒绝"}
              </Btn>
            </span>
          )}
        </li>
      ))}
      {leaving && <LeaveAgentModal agentId={leaving} onClose={() => setLeaving(null)} />}
    </>
  );
}
