// An Agent does something at a set time (docs/design/2026-12-16-agents-that-do-work.md, step 2 as built), in the chat: the line under an
// answer (`TimerLines`) — under the reply that set or changed it (`msg.timers`), and under each reply it made while it is still on or
// paused (`msg.timed`): 「每周一 8:00 · 这周的天气　［改］［停掉］」. 改 is the owner's — one time field in place (a once's day too), applied on
// Enter or when the field is left, Esc puts it back; no dialog. 停掉 is the owner's anywhere, and anyone's in a group. A timer that
// stopped because nobody read its answers offers its owner 继续. All of a person's timers in one place, and 新建: pages/TimersPage.jsx.
//
// The service is asked for a conversation's timers once per conversation and push (pages/useTimers.js): every line in it reads the same answer.
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useStore } from "../data/store.jsx";
import { dateTimeText, resetTimeText } from "../data/errorTexts.js";
import { isEnter, isEscape } from "../ui/keys.js";
import { ReadFailure } from "./ReadFailure.jsx";
import { Btn } from "../ui/primitives.jsx";
import { useGrowOnSize } from "../ui/useGrowOnSize.js";
import { keepTimer, useRoomTimers, useTimerActs } from "./useTimers.js";

/** Why a moment did not run, or its reply did not come, as a timer says it. */
export const WHY_NOT = { paused: "到点时暂停中", no_model: "到点时没有可用的模型", points: "到点时点数不够", failed: "到点时没能发出" };

const WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"];
/** `"08:05"` as a person reads it: `8:05`. */
const clockText = (time) => String(time ?? "").replace(/^0(\d)/, "$1");
/** When a timer comes next, beside its rule, with the hour written as the rule's: 今天 21:00, 明天 8:00, 12月28日 8:00. */
export const nextText = (next, now) => resetTimeText(next, now).replace(/ 0(\d:\d\d)$/, " $1");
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

/** Whether a timer still has something to do: it runs, or it paused and may go on. */
export const goesOn = (timer) => timer.state === "on" || timer.state === "paused";

/**
 * How a timer that is no longer running ended, said short: stopped; a one-off done only when a reply it made was posted — else not done,
 * with why when it is known (its owner's alone: a member is never sent an ended timer).
 */
export function endedText(timer) {
  if (timer.state === "stopped") return "已停掉";
  if (timer.outcome === "posted" && !timer.missed) return "已做完";
  if (timer.outcome === "pending") return "正在做";
  return timer.missed ? `没做 · ${WHY_NOT[timer.missed]}` : "没做";
}
/** The small mark by a reply's time that says it came by itself (pages/Messages.jsx). */
export const TIMED_MARK = "定时";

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

/** One timer's line: when and what, and what the reader may do with it. A reader who could not see it asked for is sent no label (`what` null): the line says when alone. */
function TimerLine({ timer }) {
  const { actions, dispatch } = useStore();
  const [changing, setChanging] = useState(false);
  const { busy, said, setSaid, stop, resume } = useTimerActs(timer);
  const line = useRef(null);
  const change = useRef(null);
  /** Whether the field that is going away still has the focus (Enter, Esc): 改 takes it back. Left for something else, it stays there. */
  const back = useRef(false);
  useLayoutEffect(() => {
    if (changing || !back.current) return;
    back.current = false;
    change.current?.focus({ preventScroll: true });
  }, [changing]);
  const timeChanged = (next, error, gone = false) => {
    if (!gone) {
      back.current = line.current?.contains(document.activeElement) === true;
      setChanging(false);
    }
    if (error || !gone) setSaid(error ?? null);
    if (!next?.id) return;
    keepTimer(actions, next);
    dispatch({ type: "toast", text: `已改为${ruleText(next.rule)}` });
  };
  const on = timer.state === "on";
  const paused = timer.state === "paused";
  const group = timer.where?.own === false;
  return (
    <div className={`timer-line${on || paused ? "" : " timer-ended"}`} data-timer={timer.id} ref={line}>
      {/* (`data-line`: what 选择文字 shows of the line, ui/cardLines.js.) */}
      <span className="timer-what" data-line="">
        <b>{ruleText(timer.rule)}</b>
        {group && "（按主人时间）"}
        {timer.what ? ` · ${timer.what}` : null}
      </span>
      {group && on && timer.next && <span className="muted" data-line="">{`下次 ${dateTimeText(timer.next)}（本地时间）`}</span>}
      {paused && timer.why === "unread" && <span className="muted" data-line="">前几次都没看，先停了</span>}
      {!on && !paused && <span className="muted" data-line="">{endedText(timer)}</span>}
      {changing ? (
        <ChangeTime timer={timer} onDone={timeChanged} />
      ) : (
        (on || paused) && (
          <span className="timer-acts">
            {paused && timer.mine && (
              <Btn small disabled={busy} onClick={resume}>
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
  const { timers, failed, read } = useRoomTimers(conv.id);
  const shown = ids.map((id) => timers?.find((t) => t.id === id)).filter((t) => t && (!running || goesOn(t)));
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
