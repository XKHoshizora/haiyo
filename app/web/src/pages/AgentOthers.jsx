// The 「别人」 tab of an Agent's page (plan A11b; design §1): who may add it (the one question), the people in and the requests waiting; and
// 「它和别人的对话」, which its tab 参与的会话 shows. Step 0 mounts the tab (Agents.jsx, while the site's Agent social switch is on and the Agent
// is live). Nothing here is drawn or asked while the switch is off; a save that would end accesses is asked first (`dryRun`) and says how many.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "../data/store.jsx";
import { isPast } from "../data/deadline.js";
import { socialErrorText } from "../data/errorTexts.js";
import { untilText } from "./untilText.js";
import { entity, lastPreview, nameOf, shownNameOf } from "../state/selectors.js";
import { friendsByName, isObserved, socialOn } from "../state/social.js";
import { ReadFailure } from "./ReadFailure.jsx";
import { Avatar, Btn, Modal, Tag } from "../ui/primitives.jsx";
import { socialAction, useAction, useNow } from "./useAction.js";
import { MemoryDisclosure } from "./ShownNotes.jsx";
import { groupMentionsQuestion } from "./AgentForm.jsx";
import { copyText } from "./messageActions.js";
import { LIST_TAG } from "../data/errandCopy.js";
import { FRIEND_TAG } from "../data/friendCopy.js";
import { ContactHandle } from "./ContactHandle.jsx";
import { AgentFriends } from "./AgentFriends.jsx";

/** The share link of an Agent (find-agent D2): its card on this site, by its id (`/a/<id>`, state/location.js `shareLinkOf`; a person's: MyQrCard.jsx). */
export const shareLinkFor = (agentId) => `${globalThis.location.origin}/a/${agentId}`;

/** The one question (in the Agent's name, design §8) and its three answers, word for word (plan "Exact copy"). */
export const policyQuestion = (name) => `谁可以添加${name}`;
export const POLICY_OPTIONS = [
  ["ask", "需要我同意"],
  ["contacts", "我的好友可以直接添加"],
  ["none", "不让别人添加"],
];
/** Who may add it governs the conversation with it only: who may @ it in a group is the Agent's own setting 群里谁可以叫它 (and bars). */
const groupsUnchanged = (name) => `这不改变谁能在群里 @ ${name}，那由“${groupMentionsQuestion(name)}”决定。`;
const PICKED_LABEL = "只让其中几位好友";

const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
/** The form's value of what the service holds. */
const formOf = (res) => ({ policy: res.policy, picked: res.picked, picks: res.picks });
/** Whether the form says something other than what the service holds (what 保存 would change). */
const edited = (form, held) => form.policy !== held.policy || form.picked !== held.picked || !sameSet(form.picks, held.picks);

function ContactIdentity({ subject }) {
  const { state } = useStore();
  return (
    <>
      <strong>{shownNameOf(state, subject)}</strong>
      <ContactHandle subject={subject} />
    </>
  );
}

/**
 * 「{名字}和别人的对话」: the chats of this Agent I only watch — with people, with its Agent friends, an errand's — newest first, as rows that
 * open them. They stand under 参与的会话, below its groups (Agents.jsx), of a deleted Agent too; nothing while there is none.
 */
export function AgentOthersChats({ agent }) {
  const { state, dispatch } = useStore();
  const observed = state.order
    .map((id) => state.convs[id])
    .filter((c) => c && isObserved(c) && (c.social?.agents ?? []).some((a) => a.id === agent.id));
  if (!socialOn(state) || observed.length === 0) return null;
  return (
    <>
      <h3>{`${agent.name}和别人的对话`}</h3>
      <ul className="rows social-convs" aria-label={`${agent.name}和别人的对话`}>
        {observed.map((c) => {
          const other = (c.social?.participants ?? []).find((id) => id !== agent.id) ?? agent.id;
          return (
            <li key={c.id}>
              <button type="button" className="row" onClick={() => dispatch({ type: "nav/openConv", convId: c.id })}>
                <Avatar id={other} size={44} />
                <span className="row-body">
                  <span className="row-top">
                    <span className="row-name">{c.social?.kind === "group" ? c.title : nameOf(state, other)}</span>
                    {c.social?.kind === "group" ? <Tag>群 · {c.members.length}</Tag> : other && state.agents[other] ? <Tag>Agent</Tag> : null}
                    {/* An errand's thread (托办, W4): the service's `errand` field of S says so, or (until that field comes) one of my
                        own errand cards names it (viewmodel's `errandThread`, which also draws it inert; re-review M6). */}
                    {c.errand || c.errandThread ? <Tag>{LIST_TAG}</Tag> : null}
                    {c.social?.kind === "friends" ? <Tag>{FRIEND_TAG}</Tag> : null}
                    <time>{c.at}</time>
                  </span>
                  <span className="row-sub">
                    <span className="row-preview">{lastPreview(state, c)}</span>
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </>
  );
}

/** @param {{agent: {id: string, name: string}}} props */
export function AgentOthersTab({ agent }) {
  const { state, dispatch, actions } = useStore();
  const { busy, run } = useAction();
  const now = useNow();
  const on = socialOn(state);
  /** What the service says of this Agent's contacts (`GET /api/agents/:id/contacts`); null until it came, "failed" when it could not. */
  const [held, setHeld] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const [form, setForm] = useState(null);
  /** The save waiting for 确定: how many accesses it would end. */
  const [ask, setAsk] = useState(null);
  const stamp = state.agentContacts;

  /** The service's value the form was last set from (or compared against): an unedited form follows the next one. */
  const heldRef = useRef(null);

  // Loaded when the tab opens, and again whenever the `social` fetch brought something new (a request came, a row ended). The tab is
  // keyed by the Agent (Agents.jsx), so another Agent's page starts from its own setting. A form the owner has not edited follows the
  // service's new value; one they have edited stays theirs (review #5 of lane friends-default).
  useEffect(() => {
    if (!on) return undefined;
    let alive = true;
    actions
      .getAgentContacts(agent.id)
      .then((res) => {
        if (!alive) return;
        const prev = heldRef.current;
        heldRef.current = res;
        setHeld(res);
        setForm((was) => (was === null || !prev || !edited(was, prev) ? formOf(res) : was));
      })
      .catch(() => alive && setHeld((was) => was ?? "failed"));
    return () => {
      alive = false;
    };
  }, [on, actions, agent.id, stamp, attempt]);

  const friends = useMemo(() => friendsByName(state), [state]);
  if (!on) return null;
  if (held === "failed") return <ReadFailure retry={() => { setHeld(null); setAttempt((n) => n + 1); }} />;
  if (held === null || form === null) return <p className="muted">正在读取…</p>;

  const changed = edited(form, held);
  const body = (dryRun) => ({
    policy: form.policy,
    picked: form.policy === "contacts" && form.picked,
    picks: form.policy === "contacts" && form.picked ? form.picks : [],
    ...(dryRun ? { dryRun: true } : {}),
  });
  const reload = async () => {
    try {
      const res = await actions.getAgentContacts(agent.id);
      heldRef.current = res;
      setHeld(res);
      setForm(formOf(res));
    } catch {
      // (what is held stays; the next `social` push loads it again)
    }
  };
  const put = async () => {
    const res = await run("save", () => actions.putContactPolicy(agent.id, body(false)), (e) => socialErrorText(e));
    if (!res.ok) return;
    setAsk(null);
    dispatch({ type: "toast", text: "已保存" });
    await reload();
  };
  const save = async () => {
    const dry = await run("check", () => actions.putContactPolicy(agent.id, body(true)), (e) => socialErrorText(e));
    if (!dry.ok) return;
    if ((dry.value?.ends ?? 0) > 0) setAsk(dry.value.ends);
    else await put();
  };
  const act = socialAction(run, dispatch, reload);
  const pick = (id) => setForm({ ...form, picks: form.picks.includes(id) ? form.picks.filter((x) => x !== id) : [...form.picks, id] });
  const copyLink = async () => dispatch({ type: "toast", text: (await copyText(shareLinkFor(agent.id))) ? "已复制" : "没能复制，请再试一次" });

  const people = held.rows.filter((r) => r.state === "live");
  const requests = held.rows.filter((r) => r.state === "requested");

  return (
    <div className="social-ui agent-others">
      {/* Before anyone is let in (ring 1b): what it may use of my notes when it talks with them, for every account. */}
      <MemoryDisclosure agentId={agent.id} name={agent.name} />
      <fieldset className="social-policy">
        <legend>{policyQuestion(agent.name)}</legend>
        {POLICY_OPTIONS.map(([value, label]) => (
          <React.Fragment key={value}>
            <label className="social-option">
              <input type="radio" name={`policy-${agent.id}`} value={value} checked={form.policy === value} onChange={() => setForm({ ...form, policy: value })} />
              <span>{label}</span>
            </label>
            {/* (Under the answer it narrows, not after the last one.) */}
            {value === "contacts" && form.policy === "contacts" && (
              <div className="social-picks">
                <label className="social-option">
                  <input type="checkbox" checked={form.picked} onChange={(e) => setForm({ ...form, picked: e.target.checked })} />
                  <span>{PICKED_LABEL}</span>
                </label>
                {form.picked && (
                  <ul className="social-checklist" aria-label="可以直接添加的好友">
                    {friends.length === 0 && <li className="muted">你还没有好友。</li>}
                    {friends.map((id) => (
                      <li key={id}>
                        <label className="social-option">
                          <input type="checkbox" checked={form.picks.includes(id)} onChange={() => pick(id)} />
                          <Avatar id={id} size={28} />
                          <span>{nameOf(state, id)} <small>{entity(state, id)?.handle}</small></span>
                        </label>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </React.Fragment>
        ))}
        <div className="social-save">
          <Btn variant="primary" disabled={!changed || busy !== null} onClick={save}>
            {busy === "check" || busy === "save" ? "处理中…" : "保存"}
          </Btn>
        </div>
      </fieldset>

      {/* The share link (find-agent D2): its card, by the Agent's id; it grants nothing (who may add it is the question above), so it has no
          expiry and nothing to revoke. None while nobody may add it: the link would find nothing. */}
      {held.policy !== "none" && (
        <div className="social-share">
          <p className="muted">{`把链接发给别人，对方打开就能找到${agent.name}。`}</p>
          <Btn onClick={copyLink}>复制链接</Btn>
        </div>
      )}

      <h3>{`已添加${agent.name}的人`}</h3>
      {people.length === 0 ? (
        <p className="muted">{`还没有人添加${agent.name}。`}</p>
      ) : (
        <ul className="member-rows" aria-label={`已添加${agent.name}的人`}>
          {people.map((r) => (
            <li key={r.subject.id}>
              <Avatar id={r.subject.id} size={40} />
              <div className="member-body">
                <ContactIdentity subject={r.subject} />
              </div>
              <div className="member-actions">
                <Btn small disabled={busy !== null} onClick={() => act(`remove:${r.subject.id}`, () => actions.removeAgentContact(agent.id, r.subject.id), "已移除")}>
                  {busy === `remove:${r.subject.id}` ? "处理中…" : "移除"}
                </Btn>
              </div>
            </li>
          ))}
        </ul>
      )}

      <h3>申请</h3>
      {requests.length === 0 ? (
        <p className="muted">没有等你同意的申请。</p>
      ) : (
        <ul className="member-rows" aria-label="申请">
          {requests.map((r) => (
            <li key={r.subject.id}>
              <Avatar id={r.subject.id} size={40} />
              <div className="member-body">
                <ContactIdentity subject={r.subject} />
                <p className="muted">{r.until ? untilText(r.until, now) : ""}</p>
              </div>
              {/* (One past its deadline is still held until the next load drops it: it reads 已过期 and has nothing to answer.) */}
              {!isPast(r.until, now) && (
                <div className="member-actions">
                  <Btn small variant="primary" disabled={busy !== null} onClick={() => act(`approve:${r.subject.id}`, () => actions.approveAgentContact(agent.id, r.subject.id), "已同意")}>
                    {busy === `approve:${r.subject.id}` ? "处理中…" : "同意"}
                  </Btn>
                  <Btn small disabled={busy !== null} onClick={() => act(`decline:${r.subject.id}`, () => actions.declineAgentContact(agent.id, r.subject.id), "已拒绝")}>
                    {busy === `decline:${r.subject.id}` ? "处理中…" : "拒绝"}
                  </Btn>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {/* Agent friends: its friends, what it asked for and who asks it (pages/AgentFriends.jsx). */}
      <AgentFriends agent={agent} />

      {ask !== null && (
        <Modal
          title={`这样会影响 ${ask} 个人`}
          onClose={() => setAsk(null)}
          locked={busy === "save"}
          footer={
            <>
              <Btn data-autofocus disabled={busy === "save"} onClick={() => setAsk(null)}>取消</Btn>
              <Btn variant="danger" disabled={busy === "save"} onClick={put}>
                {busy === "save" ? "处理中…" : "确定"}
              </Btn>
            </>
          }
        >
          <p>
            {form.policy === "none"
              ? `${ask === 1 ? "对方" : "他们"}不能再和${agent.name}聊天，也找不到了。还在等你同意的申请会取消。${groupsUnchanged(agent.name)}`
              : `${ask === 1 ? "对方" : "他们"}不能再和${agent.name}聊天。想再聊要重新申请，由你同意。${groupsUnchanged(agent.name)}`}
          </p>
        </Modal>
      )}
    </div>
  );
}
