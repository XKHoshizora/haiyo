// 最近学到的, at the top of an Agent's 记忆宫殿 tab (docs/design/2026-12-08-knows-you-better.md, T0.1): what this Agent really learned
// lately — a review's new notes and corrections whose note is still there, and what I typed —, newest first, each with the note as it
// reads now and the one way back: 撤销 of the change that wrote it while its record is kept, else only 删除 (forgetting the note).
// What a dream tidied is not here (the service leaves it out); a note that is gone is gone from here too. Nothing is drawn while there is
// nothing to show. In the Agent's name, never 「它」. The room under it holds the Agent's own notes alone: a note about me stands in 关于我,
// so its row says that place and leads there — otherwise the page would say 「在保险箱里」 over a vault that holds nothing.
//
// Under them, 怎么跟你说话 (slice 1): what it picked up from my own complaints of how I like to be spoken to — what it speaks by now, with
// 撤销, and what it has only noticed, with its two answers —, each with my own words it comes from. It has no days: a way of speaking is
// shown for as long as it holds.
import React, { useCallback, useEffect, useRef, useState } from "react";
import { useStore } from "../data/store.jsx";
import { formatAt } from "../data/viewmodel.js";
import { Btn, Tag } from "../ui/primitives.jsx";
import { DeleteButton, YOURS } from "./MemoryRoom.jsx";
import { MemoryLink } from "./ShownNotes.jsx";
import { useRowWrite } from "./useAction.js";

export const learnedTitle = (name) => `${name}最近学到的`;
export const learnedWeek = (n) => `这周新记下 ${n} 条`;
/** What can be taken back, as it really is: the record of a change is kept `days` days; older notes are only edited or deleted, below or (`shared`: this Agent keeps some there) in 关于我. */
export const learnedScope = (days, shared) => `这里只列最近 ${days} 天的。更早记下的在下面${shared ? "和「关于我」里" : ""}，可以改或删除，不能撤销了。`;
/** Where a note about me stands, which is not the room below. */
export const inAbout = (vault) => (vault ? "在「关于我」的保险箱里" : "在「关于我」里");
export const HOW = { add: "新记下", replace: "改过", manual: YOURS };
/** 撤销 takes back the whole change: said when it wrote more than this one note. */
export const undoLabel = (n) => (n > 1 ? `撤销这次记下的 ${n} 条` : "撤销");

function LearnedRow({ agentId, item, together, memory }) {
  const { actions } = useStore();
  const { pending, error, write } = useRowWrite({ after: memory.reload, refused: memory.reread });
  const textId = `learned-text-${item.kind}-${item.noteId}`;
  return (
    <li className="memory-row" data-learned-id={item.noteId}>
      <div className="memory-body">
        <p className="memory-text" id={textId}>{item.text}</p>
        <p className="memory-source muted">
          {formatAt(Date.parse(item.at), Date.now())}
          <Tag tone="muted">{HOW[item.how] ?? HOW.add}</Tag>
          {item.kind === "owner" ? <> <MemoryLink kind="owner" agentId={agentId}>{inAbout(item.vault)}</MemoryLink></> : item.vault && <Tag tone="muted">在保险箱里</Tag>}
        </p>
        {error && <p className="field-msg" role="alert">{error}</p>}
      </div>
      <div className="memory-actions">
        {item.changeId && (
          <Btn small disabled={pending} aria-describedby={textId} onClick={() => write(() => actions.undoMemoryChange(agentId, item.changeId))}>
            {undoLabel(together)}
          </Btn>
        )}
        <DeleteButton icon disabled={pending} describedBy={textId} onDelete={() => write(() => actions.deleteMemoryNote(item.kind === "self" ? agentId : null, item.noteId, item.updatedAt))} />
      </div>
    </li>
  );
}

export const MANNERS_TITLE = "怎么跟你说话";
export const noticedTitle = (name) => `${name}留意到了，还没照着做`;
/** My own words it comes from; nothing when none of them is left to show. */
export const saidLine = (said) => (said.length === 0 ? "" : `你说过${said.map((s) => `「${s}」`).join("")}`);

function MannerRow({ agentId, manner, active, memory }) {
  const { actions } = useStore();
  const { pending, error, write } = useRowWrite({ after: memory.reload, refused: memory.reread });
  const textId = `manner-text-${manner.id}`;
  const said = saidLine(manner.said);
  const button = (label, call) => (
    <Btn small disabled={pending} aria-describedby={textId} onClick={() => write(call)}>
      {label}
    </Btn>
  );
  return (
    <li className="memory-row" data-manner-id={manner.id}>
      <div className="memory-body">
        <p className="memory-text" id={textId}>{manner.text}</p>
        {said && <p className="memory-source muted">{said}</p>}
        {error && <p className="field-msg" role="alert">{error}</p>}
      </div>
      <div className="memory-actions">
        {active ? (
          button("撤销", () => actions.forgetManner(agentId, manner.id))
        ) : (
          <>
            {button("对，就这样", () => actions.confirmManner(agentId, manner.id))}
            {button("不是", () => actions.forgetManner(agentId, manner.id))}
          </>
        )}
      </div>
    </li>
  );
}

function Manners({ agent, title, manners, active = false, memory }) {
  if (manners.length === 0) return null;
  return (
    <>
      <h4>{title}</h4>
      <ul className="memory-rows" aria-label={title}>
        {manners.map((m) => (
          <MannerRow key={m.id} agentId={agent.id} manner={m} active={active} memory={memory} />
        ))}
      </ul>
    </>
  );
}

/** `memory`: the tab's room (`useMemoryRoom`) — read again after a write here, and a write there reads this again. */
export function LearnedStrip({ agent, memory }) {
  const { actions } = useStore();
  const [learned, setLearned] = useState(null);
  const alive = useRef(true);
  const latest = useRef(0);
  const read = useCallback(async () => {
    const mine = ++latest.current;
    const res = await actions.loadLearned(agent.id);
    if (alive.current && mine === latest.current && res.ok && res.value) setLearned(res.value);
  }, [actions, agent.id]);
  // Read with the room, and again whenever the room was (a note edited or deleted below changes what is shown here).
  useEffect(() => {
    alive.current = true;
    read();
    return () => {
      alive.current = false;
    };
  }, [read, memory.room]);
  if (!learned || learned.items.length + learned.manners.active.length + learned.manners.watching.length === 0) return null;
  const together = (item) => (item.changeId ? learned.items.filter((i) => i.changeId === item.changeId).length : 0);
  const title = learnedTitle(agent.name);
  return (
    <section className="memory-room learned-strip" aria-label={title}>
      <header className="memory-head">
        <h3>{title}</h3>
        {learned.week > 0 && <span className="muted">{learnedWeek(learned.week)}</span>}
      </header>
      {learned.items.length > 0 && (
        <>
          <ul className="memory-rows">
            {learned.items.map((item) => (
              <LearnedRow key={`${item.kind}:${item.noteId}`} agentId={agent.id} item={item} together={together(item)} memory={memory} />
            ))}
          </ul>
          <p className="muted learned-scope">{learnedScope(learned.keepDays, agent.sharedNotes !== false)}</p>
        </>
      )}
      <Manners agent={agent} title={MANNERS_TITLE} manners={learned.manners.active} active memory={memory} />
      <Manners agent={agent} title={noticedTitle(agent.name)} manners={learned.manners.watching} memory={memory} />
    </section>
  );
}
