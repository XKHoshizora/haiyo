// 「定时任务」: every timer of all my Agents in one place (/agents/timers), reached from its row at the top of the Agent list
// (`TimersRow`), and one Agent's own in its tab (`AgentTimers`). Both are the same list (`TimerCards`): what runs or paused, the next to
// come first, and under it what ended lately, quieter. 新建 and 改 open one form (pages/TimerForm.jsx); 停掉 and 继续 are done where the
// timer stands, as under an answer in the chat (pages/Timers.jsx).
import React, { useLayoutEffect, useRef, useState } from "react";
import { useUp } from "../state/appHistory.js";
import { myAgents } from "../state/selectors.js";
import { useStore } from "../data/store.jsx";
import { Avatar, Btn, LoadingRow } from "../ui/primitives.jsx";
import { CalendarClock, ChevronLeft, ChevronRight, Plus } from "../icons.js";
import { openAgentChat } from "./AgentForm.jsx";
import { ReadFailure } from "./ReadFailure.jsx";
import { TimerForm, cannotAct, timerAgents } from "./TimerForm.jsx";
import { WHY_NOT, endedText, nextText, ruleText } from "./Timers.jsx";
import { useAgentTimers, useMyTimers, useTimerActs } from "./useTimers.js";
import { useNow } from "./useAction.js";

/** What the page, its row and the tab are called. */
export const TIMERS = "定时任务";

const goesOn = (timer) => timer.state === "on" || timer.state === "paused";
/** What goes on first: what runs by its next moment, then what paused; then what ended, the latest first, as the service lists it. */
const inOrder = (timers) => {
  const rank = (t) => (t.state === "on" ? 0 : t.state === "paused" ? 1 : 2);
  return [...timers].sort((a, b) => rank(a) - rank(b) || (a.state === "on" && b.state === "on" ? Date.parse(a.next) - Date.parse(b.next) : 0));
};

/** The way to the page: a row over my Agents that says how many run (nothing while that is not known). */
export function TimersRow() {
  const { state, dispatch } = useStore();
  const { timers } = useMyTimers();
  const open = state.nav.pane === "main" && state.nav.agentView === "timers";
  const running = timers?.filter((t) => t.state === "on").length;
  return (
    <button
      type="button"
      className={`row slim timers-row${open ? " active" : ""}`}
      aria-current={open ? "page" : undefined}
      onClick={() => dispatch({ type: "nav", patch: { agentId: null, agentView: "timers", pane: "main" } })}
    >
      <CalendarClock size={22} aria-hidden="true" />
      <span className="row-body">
        <span className="row-name">{TIMERS}</span>
        {timers && <span className="row-preview">{running > 0 ? `${running} 个进行中` : "还没有进行中的"}</span>}
      </span>
      <ChevronRight className="row-chevron" size={18} aria-hidden="true" />
    </button>
  );
}

/**
 * One timer: what it does, when, which Agent does it and where (`agentName`: what to call the Agent; absent in the Agent's own tab), what is
 * wrong, and what its owner may do with it.
 */
function TimerCard({ timer, agent, agentName, onChange, now }) {
  const { state, dispatch, actions } = useStore();
  const { busy, said, stop, resume } = useTimerActs(timer);
  const card = useRef(null);
  const on = timer.state === "on";
  const live = goesOn(timer);
  // (The button pressed goes with what it did: the focus stays on the card, not at the top of the page.)
  const was = useRef(timer.state);
  const pressed = useRef(false);
  useLayoutEffect(() => {
    if (was.current === timer.state) return;
    was.current = timer.state;
    if (pressed.current) card.current?.querySelector("button")?.focus({ preventScroll: true });
    pressed.current = false;
  }, [timer.state]);
  const press = (what) => () => {
    pressed.current = card.current?.contains(document.activeElement) === true;
    what();
  };
  const room = timer.where?.own === false ? `「${timer.where.title ?? "群聊"}」` : null;
  const place = [agentName, room ?? (agentName ? null : "私聊")].filter(Boolean).join(" · ");
  // (A group I am not in any more has no chat to open.)
  const opens = room === null || Boolean(state.convs[timer.conversationId]);
  const wrong = [
    timer.state === "paused" && timer.why === "unread" && "前几次都没看，先停了",
    on && timer.missed && `上次没做 · ${WHY_NOT[timer.missed]}`,
    on && agentName && cannotAct(agent),
  ].filter(Boolean);
  return (
    <li className={`timer-card${live ? "" : " timer-ended"}`} data-timer={timer.id} ref={card}>
      {agentName && <Avatar id={timer.agentId} size={40} />}
      <div className="timer-card-body">
        <p className="timer-words">{timer.what}</p>
        <p className="timer-when">
          <b>{ruleText(timer.rule)}</b>
          {on && timer.rule?.repeat !== "once" && timer.next && ` · 下次 ${nextText(timer.next, now)}`}
          {!live && ` · ${endedText(timer)}`}
        </p>
        {wrong.map((text) => (
          <p className="timer-wrong" key={text}>{text}</p>
        ))}
        {said && <p className="field-msg" role="alert">{said}</p>}
        <div className="timer-card-foot">
          {opens ? (
            <button type="button" className="timer-place" onClick={() => openAgentChat(state, dispatch, actions, timer.conversationId)}>{place}</button>
          ) : (
            <span className="timer-place">{place}</span>
          )}
          {live && (
            <span className="timer-acts">
              {!on && <Btn small disabled={busy} onClick={press(resume)}>继续</Btn>}
              <Btn small disabled={busy} onClick={() => onChange(timer)}>改</Btn>
              <Btn small disabled={busy} onClick={press(stop)}>停掉</Btn>
            </span>
          )}
        </div>
      </div>
    </li>
  );
}

/** The timers `held` (`useMyTimers`, `useAgentTimers`) with the form they are changed in. `agent`: only this Agent's, in its own tab. */
function TimerCards({ held, agent = null, empty }) {
  const { state } = useStore();
  const now = useNow();
  const [changing, setChanging] = useState(null);
  const { timers, failed, read } = held;
  const names = myAgents(state).filter((a) => !a.deleted).map((a) => a.name);
  /** An Agent by name, and by its account name too where another of mine has the same. */
  const called = (a) => (names.filter((n) => n === a.name).length > 1 ? `${a.name} ${a.handle}` : a.name);
  const shown = inOrder(timers ?? []);
  const going = shown.filter(goesOn).length;
  const card = (timer) => {
    const by = state.agents[timer.agentId];
    return <TimerCard key={timer.id} timer={timer} agent={by} agentName={agent || !by ? null : called(by)} onChange={setChanging} now={now} />;
  };
  return (
    <>
      {failed && <ReadFailure retry={read}>定时任务暂时无法读取。</ReadFailure>}
      {timers === null && !failed && (
        <ul className="plain-list">
          <LoadingRow />
        </ul>
      )}
      {timers !== null && shown.length === 0 && !failed && empty}
      {shown.length > 0 && (
        <ul className="timer-cards" aria-label={TIMERS}>
          {/* (One list, so that a timer that ends keeps its place in the page — and the focus — as it moves under the others.) */}
          {going === 0 && <li key="none" className="muted">现在没有进行中的。</li>}
          {shown.slice(0, going).map(card)}
          {shown.length > going && (
            <li key="ended">
              <h3>最近结束的</h3>
            </li>
          )}
          {shown.slice(going).map(card)}
        </ul>
      )}
      {changing && <TimerForm timer={changing} onClose={() => setChanging(null)} />}
    </>
  );
}

const NewButton = ({ onClick }) => (
  <Btn variant="primary" onClick={onClick}>
    <Plus size={16} aria-hidden="true" /> 新建
  </Btn>
);
const EXAMPLE = "让 Agent 到了时间自己来做一件事，比如每天早上告诉你天气。";

/** The page. */
export function TimersPage() {
  const { state, dispatch } = useStore();
  const up = useUp();
  const held = useMyTimers();
  const [making, setMaking] = useState(false);
  const agents = myAgents(state);
  // (Known only once every Agent of mine is: until then nobody is told to make one.)
  const known = state.loaded && !state.agentListFailed && agents.every((a) => a.loaded || a.deleted);
  const nobody = known && timerAgents(state).length === 0;
  const none = held.timers?.length === 0 && !held.failed;
  return (
    <section className="page timers-page" aria-label={TIMERS}>
      <button type="button" className="back only-mobile" onClick={up}>
        <ChevronLeft size={20} aria-hidden="true" /> 返回我的 Agent
      </button>
      <header className="profile-head">
        <div>
          <h2>{TIMERS}</h2>
        </div>
        {!none && !nobody && (
          <div className="head-actions">
            <NewButton onClick={() => setMaking(true)} />
          </div>
        )}
      </header>
      <div className="page-body">
        <TimerCards
          held={held}
          empty={
            nobody ? (
              <div className="timers-empty">
                <p>{`先有一个 Agent，就能${EXAMPLE}`}</p>
                <Btn variant="primary" onClick={() => dispatch({ type: "nav", patch: { agentView: "create", pane: "main" } })}>创建 Agent</Btn>
              </div>
            ) : (
              <div className="timers-empty">
                <p>{EXAMPLE}</p>
                <NewButton onClick={() => setMaking(true)} />
              </div>
            )
          }
        />
      </div>
      {making && <TimerForm onClose={() => setMaking(false)} />}
    </section>
  );
}

/** One Agent's own, in its tab: the same list, and 新建 for that Agent. */
export function AgentTimers({ agent }) {
  const held = useAgentTimers(agent.id);
  const [making, setMaking] = useState(false);
  const none = held.timers?.length === 0 && !held.failed;
  return (
    <>
      {!none && (
        <div className="timers-new">
          <NewButton onClick={() => setMaking(true)} />
        </div>
      )}
      <TimerCards
        held={held}
        agent={agent}
        empty={
          <div className="timers-empty">
            <p>{`还没有定时任务。在聊天里跟${agent.name}说一句就行，比如「每天早上八点告诉我天气」，也可以在这里新建。`}</p>
            <NewButton onClick={() => setMaking(true)} />
          </div>
        }
      />
      {making && <TimerForm agent={agent} onClose={() => setMaking(false)} />}
    </>
  );
}
