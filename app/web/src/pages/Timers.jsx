// An Agent does something at a set time (docs/design/2026-12-16-agents-that-do-work.md, step 2 as built). Two places show a timer:
//
// - The line under an answer (`TimerLines`): under the reply that set or changed it (`msg.timers`), and under each reply it made while it
//   is still on or paused (`msg.timed`): 「每周一 8:00 · 这周的天气　［改］［停掉］」. 改 is the owner's — one time field in place (a once's
//   day too), applied on Enter or when the field is left, Esc puts it back; no dialog. 停掉 is the owner's anywhere, and anyone's in a
//   group. A timer that stopped because nobody read its answers offers its owner 继续.
// - The Agent's page (`AgentTimers`), beside 「最近做了什么」: what is set, where, the next moment, why the last one did not run.
//
// The service is asked for a conversation's timers once per conversation and push (`state.timersNews`, the `timers` push): every line in
// it reads the same answer.
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useStore } from "../data/store.jsx";
import { dateTimeText } from "../data/errorTexts.js";
import { isEnter, isEscape } from "../ui/keys.js";
import { ReadFailure } from "./ReadFailure.jsx";
import { Btn, LoadingRow } from "../ui/primitives.jsx";
import { useGrowOnSize } from "../ui/useGrowOnSize.js";

/** Why a moment did not run, or its reply did not come, as the line says it. */
const WHY_NOT = { paused: "到点时暂停中", no_model: "到点时没有可用的模型", points: "到点时点数不够", failed: "到点时没能发出" };

const WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"];
/** `"08:05"` as a person reads it: `8:05`. */
const clockText = (time) => String(time ?? "").replace(/^0(\d)/, "$1");
/**
 * A timer's rule in this app's words, from the facts the service sends (its owner's clock): 每周一 8:00, 每天 21:00, 每月 1 日 9:00, or the one
 * moment 12月17日 周四 15:00.
 */
export function ruleText(rule) {
  if (!rule) return "";
  const time = clockText(rule.time);
  if (rule.repeat === "once") {
    const [y, m, d] = String(rule.date ?? "").split("-").map(Number);
    if (!y || !m || !d) return time;
    const weekday = WEEKDAYS[(new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7];
    return `${m}月${d}日 周${weekday} ${time}`;
  }
  if (rule.repeat === "weekly" && Array.isArray(rule.weekdays) && rule.weekdays.length < 7) return `每周${rule.weekdays.map((n) => WEEKDAYS[n - 1]).join("、")} ${time}`;
  if (rule.repeat === "monthly") return `每月 ${rule.day} 日 ${time}`;
  return `每天 ${time}`;
}

/**
 * How a timer that is no longer running ended, said short: stopped; a one-off done only when a reply it made was posted — else not done,
 * with why when it is known (its owner's alone: a member is never sent an ended timer).
 */
function endedText(timer) {
  if (timer.state === "stopped") return "已停掉";
  if (timer.outcome === "posted" && !timer.missed) return "已做完";
  if (timer.outcome === "pending") return "正在做";
  return timer.missed ? `没做 · ${WHY_NOT[timer.missed]}` : "没做";
}
/** The small mark by a reply's time that says it came by itself (pages/Messages.jsx). */
export const TIMED_MARK = "定时";

/**
 * A conversation's timers as last read — `{news, timers, pending, listeners}`, shared by every line in it — per data layer (its `actions`:
 * a new account is a new layer, so nothing read for one person is shown to another).
 */
const layers = new WeakMap();
function roomOf(actions, conversationId) {
  if (!layers.has(actions)) layers.set(actions, new Map());
  const rooms = layers.get(actions);
  if (!rooms.has(conversationId)) rooms.set(conversationId, { news: null, timers: null, pending: null, listeners: new Set() });
  return rooms.get(conversationId);
}
/** Every line of the conversation draws again. */
const tell = (room) => {
  for (const fn of room.listeners) fn();
};

/** The timers of conversation `conversationId`, read again when its push count `news` moves; null until the first answer. */
function useRoomTimers(conversationId, news) {
  const { actions } = useStore();
  const room = roomOf(actions, conversationId);
  const [, redraw] = useState(0);
  useEffect(() => {
    const fn = () => redraw((n) => n + 1);
    room.listeners.add(fn);
    return () => room.listeners.delete(fn);
  }, [room]);
  const read = useCallback(() => {
    if (room.news === news && room.pending) return room.pending;
    room.news = news;
    const pending = actions.loadRoomTimers(conversationId);
    room.pending = pending;
    return pending.then((r) => {
      if (room.pending !== pending) return;
      room.pending = null;
      room.failed = !r.ok;
      if (r.ok) room.timers = r.value;
      else room.news = null;
      tell(room);
    });
  }, [actions, room, conversationId, news]);
  useEffect(() => {
    if (room.news !== news) read();
  }, [read, room, news]);
  return { timers: room.timers, failed: room.failed, read };
}

/** A timer's view replaced in the conversation's held list (after the person's own 停掉 / 继续 / 改): every line shows it at once. */
function keep(actions, timer) {
  const room = roomOf(actions, timer.conversationId);
  if (room.timers === null) return;
  room.timers = room.timers.map((t) => (t.id === timer.id ? timer : t));
  tell(room);
}

/** `"HH:MM"` from the field, or null. */
const clock = (v) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : null);

/**
 * 改 in place: the time field (and a once's day), applied on Enter or when left; Esc gives it up. `onDone(timer, error, gone)`: `gone` when
 * the answer came after this 改 was closed (Esc while it was being saved) — what changed is told, and whatever is open by then is not its to close.
 */
function ChangeTime({ timer, onDone }) {
  const { actions } = useStore();
  const [time, setTime] = useState(timer.rule.time);
  const [date, setDate] = useState(timer.rule.date ?? "");
  const [missing, setMissing] = useState("");
  const box = useRef(null);
  const sent = useRef(false);
  /** Nothing typed asks for nothing: an answer to an earlier 改 may have moved the time under this one, which still shows the old. */
  const typed = useRef(false);
  const here = useRef(false);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);
  const apply = async () => {
    if (sent.current) return;
    const t = clock(time);
    if (!t) return setMissing("请填写几点。");
    if (timer.rule.repeat === "once" && !date) return setMissing("请选择哪天。");
    sent.current = true;
    if (!typed.current || (t === timer.rule.time && (timer.rule.repeat !== "once" || date === timer.rule.date))) return onDone(null);
    const r = await actions.changeTimer(timer.id, timer.rule.repeat === "once" ? { time: t, date } : { time: t });
    onDone(r.ok ? r.value : null, r.ok ? null : r.text, !here.current);
  };
  const changed = () => {
    typed.current = true;
    setMissing("");
  };
  const keys = (e) => {
    if (isEnter(e)) {
      e.preventDefault();
      apply();
    } else if (isEscape(e)) {
      e.preventDefault();
      sent.current = true;
      onDone(null);
    }
  };
  // (Left: applied — unless the focus only moved to the other field of this same 改.)
  const left = (e) => {
    if (!box.current?.contains(e.relatedTarget)) apply();
  };
  return (
    <span className="timer-change" ref={box} onChange={changed}>
      {timer.rule.repeat === "once" && <input type="date" aria-label="哪天" value={date} onChange={(e) => setDate(e.target.value)} onKeyDown={keys} onBlur={left} />}
      {missing && <span className="field-msg" role="alert">{missing}</span>}
      <input type="time" aria-label="几点" value={time} autoFocus onChange={(e) => setTime(e.target.value)} onKeyDown={keys} onBlur={left} />
    </span>
  );
}

/**
 * One timer's line: when and what, and what the reader may do with it. `page`: on the Agent's page (where, next, why missed). A reader who
 * could not see it asked for is sent no label (`what` null): the line says when alone.
 */
export function TimerLine({ timer, page = false, onChanged }) {
  const { actions, dispatch } = useStore();
  const [changing, setChanging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState(null);
  const line = useRef(null);
  const change = useRef(null);
  /** Whether the field that is going away still has the focus (Enter, Esc): 改 takes it back. Left for something else, it stays there. */
  const back = useRef(false);
  useLayoutEffect(() => {
    if (changing || !back.current) return;
    back.current = false;
    change.current?.focus({ preventScroll: true });
  }, [changing]);
  const done = (next, error, gone = false) => {
    if (!gone) {
      back.current = changing && line.current?.contains(document.activeElement) === true;
      setChanging(false);
    }
    if (error || !gone) setSaid(error ?? null);
    if (next && next.id) {
      keep(actions, next);
      onChanged?.(next);
    }
  };
  const act = async (fn) => {
    setBusy(true);
    setSaid(null);
    const r = await fn();
    setBusy(false);
    done(r.ok ? r.value : null, r.ok ? null : r.text);
    return r.ok;
  };
  // (撤销 is pressed on the toast: by then a member's line of it is gone, so what goes wrong is said there too.)
  const takeBack = async () => {
    const r = await actions.resumeTimer(timer.id);
    if (r.ok) done(r.value, null, true);
    else dispatch({ type: "toast", text: r.text });
  };
  // (Taken back it runs. One that had paused did not: nothing to take back there.)
  const stop = async () => {
    if (await act(() => actions.stopTimer(timer.id))) dispatch({ type: "toast", text: "已停掉", ...(on ? { undo: takeBack } : {}) });
  };
  const timeChanged = (next, error, gone) => {
    done(next, error, gone);
    if (next?.id) dispatch({ type: "toast", text: `已改为${ruleText(next.rule)}` });
  };
  const on = timer.state === "on";
  const paused = timer.state === "paused";
  const group = timer.where?.own === false;
  const where = timer.where?.own ? "私聊" : `「${timer.where?.title ?? "群聊"}」`;
  return (
    <div className={`timer-line${on || paused ? "" : " timer-ended"}`} data-timer={timer.id} ref={line}>
      <span className="timer-what">
        <b>{ruleText(timer.rule)}</b>
        {group && "（按主人时间）"}
        {timer.what ? ` · ${timer.what}` : null}
        {page && <span className="muted">{` · ${where}`}</span>}
      </span>
      {(page || group) && on && timer.next && <span className="muted">{`下次 ${dateTimeText(timer.next)}${group ? "（本地时间）" : ""}`}</span>}
      {paused && timer.why === "unread" && <span className="muted">前几次都没看，先停了</span>}
      {!on && !paused && <span className="muted">{endedText(timer)}</span>}
      {page && on && timer.missed && <span className="muted">{`上次没做 · ${WHY_NOT[timer.missed]}`}</span>}
      {changing ? (
        <ChangeTime timer={timer} onDone={timeChanged} />
      ) : (
        (on || paused) && (
          <span className="timer-acts">
            {paused && timer.mine && (
              <Btn small disabled={busy} onClick={() => act(() => actions.resumeTimer(timer.id))}>
                继续
              </Btn>
            )}
            {on && timer.mine && (
              <Btn small ref={change} disabled={busy} onClick={() => { setSaid(null); setChanging(true); }}>
                改
              </Btn>
            )}
            <Btn small disabled={busy} onClick={stop}>
              停掉
            </Btn>
          </span>
        )
      )}
      {said && (
        <span className="field-msg" role="alert">
          {said}
        </span>
      )}
    </div>
  );
}

/**
 * The lines of timers `ids` under a reply in `conv`. `running`: only while each is on or paused (under the replies a timer made; the
 * reply that set it shows what became of it too).
 */
export function TimerLines({ ids, conv, running = false }) {
  const { state } = useStore();
  const { timers, failed, read } = useRoomTimers(conv.id, state.timersNews?.[conv.id] ?? 0);
  const shown = ids.map((id) => timers?.find((t) => t.id === id)).filter((t) => t && (!running || t.state === "on" || t.state === "paused"));
  // (Read after the reply is there: a list at its newest message stays there when the line comes under it.)
  useGrowOnSize(shown.length);
  if (failed && ids.length) return <ReadFailure retry={read}>定时任务暂时无法读取。</ReadFailure>;
  if (!timers) return null;
  if (shown.length === 0) return null;
  return (
    <div className="timer-lines">
      {shown.map((t) => (
        <TimerLine key={t.id} timer={t} />
      ))}
    </div>
  );
}

/** The Agent's page: 「到点做的事」, what is set and what ended lately. */
export function AgentTimers({ agent }) {
  const { state, actions } = useStore();
  const [timers, setTimers] = useState(null);
  const [failed, setFailed] = useState(false);
  const latest = useRef(0);
  const news = state.timersNews?.["*"] ?? 0;
  const read = useCallback(async () => {
    const mine = ++latest.current;
    const r = await actions.loadAgentTimers(agent.id);
    if (mine !== latest.current) return;
    if (r.ok) setTimers(r.value);
    setFailed(!r.ok);
  }, [actions, agent.id]);
  useEffect(() => {
    read();
    return () => {
      latest.current++;
    };
  }, [read, news]);
  const changed = (next) => setTimers((list) => (list ?? []).map((t) => (t.id === next.id ? next : t)));
  return (
    <>
      <ul className="memory-rows" aria-label="到点做的事" aria-busy={timers === null}>
        {(timers ?? []).map((t) => (
          <li className="memory-row" key={t.id}>
            <div className="memory-body">
              <TimerLine timer={t} page onChanged={changed} />
            </div>
          </li>
        ))}
        {timers === null && !failed && <LoadingRow />}
        {timers !== null && timers.length === 0 && <li className="rows-empty">{`还没有到点要做的事。在聊天里跟${agent.name}说一句就行，比如「每天早上八点告诉我天气」。`}</li>}
      </ul>
      {failed && <ReadFailure retry={read}>定时任务暂时无法读取。</ReadFailure>}
    </>
  );
}
