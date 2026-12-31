import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { pad } from "../data/date.js";
import { useStore } from "../data/store.jsx";
import { ChevronLeft, ChevronRight } from "../icons.js";
import { useMounted } from "../ui/lifecycle.js";
import { IconBtn, Modal } from "../ui/primitives.jsx";
import { ReadFailure } from "./ReadFailure.jsx";

const WEEK = ["一", "二", "三", "四", "五", "六", "日"];
/** Six rows, whatever the month: nothing under a finger moves from one to the next. */
const CELLS = 42;

const monthKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
const dayKey = (d) => `${monthKey(d)}-${pad(d.getDate())}`;
/** The weekday's place in a week that begins on Monday. */
const placeOf = (d) => (d.getDay() + 6) % 7;
const daysAfter = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
/** The same day of the month `n` months away, or that month's last one. */
const monthsAfter = (d, n) => new Date(d.getFullYear(), d.getMonth() + n, Math.min(d.getDate(), new Date(d.getFullYear(), d.getMonth() + n + 1, 0).getDate()));

/** Where a key takes the reader from the day `d`, or null. */
function keyTarget(key, d) {
  if (key === "ArrowLeft") return daysAfter(d, -1);
  if (key === "ArrowRight") return daysAfter(d, 1);
  if (key === "ArrowUp") return daysAfter(d, -7);
  if (key === "ArrowDown") return daysAfter(d, 7);
  if (key === "Home") return daysAfter(d, -placeOf(d));
  if (key === "End") return daysAfter(d, 6 - placeOf(d));
  if (key === "PageUp") return monthsAfter(d, -1);
  if (key === "PageDown") return monthsAfter(d, 1);
  return null;
}

/**
 * 日期 of 搜索本会话: a month of days, on which only those with messages here can be pressed. `onPick(seq)`: the first message of the day pressed.
 * The frame is there at once; a month's days are read as it is first shown. Every day can be come to with the arrows, so that
 * a screen reader says which have nothing.
 */
export function ChatCalendar({ conv, onPick, onClose }) {
  const { actions } = useStore();
  const [today] = useState(() => daysAfter(new Date(), 0));
  /** The day the arrows stand on; its month is the one shown. */
  const [at, setAt] = useState(today);
  /** month → {seqs, first} once read, false when it could not be. */
  const [read, setRead] = useState({});
  const mounted = useMounted();
  const month = monthKey(at);
  const answer = read[month];
  const seqs = answer ? answer.seqs : {};
  const first = Object.values(read).find(Boolean)?.first ?? null;
  const last = monthKey(today);

  const load = async () => {
    const res = await actions.conversationDays(conv.id, month);
    if (mounted.current) setRead((held) => ({ ...held, [month]: (res.ok && res.value) || false }));
  };
  useEffect(() => {
    if (!answer) load();
  }, [month]);

  const reachable = (d) => monthKey(d) === month || (monthKey(d) <= last && first !== null && monthKey(d) >= first);
  const grid = useRef(null);
  /** The arrows took the focus to another day: it goes there with them, into another month too. */
  const follow = useRef(false);
  useLayoutEffect(() => {
    if (follow.current) grid.current.querySelector('[tabindex="0"]')?.focus();
    follow.current = false;
  }, [at]);
  const onKeyDown = (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    const to = keyTarget(e.key, at);
    if (!to) return;
    e.preventDefault();
    if (!reachable(to)) return;
    follow.current = true;
    setAt(to);
  };

  const title = `${at.getFullYear()}年${at.getMonth() + 1}月`;
  const start = new Date(at.getFullYear(), at.getMonth(), 1);
  const cells = Array.from({ length: CELLS }, (_, i) => daysAfter(start, i - placeOf(start)));
  // (Not `disabled` at an end: the focus would be lost with the last step.)
  const step = (label, n, Icon) => {
    const to = monthsAfter(at, n);
    const can = reachable(to);
    return <IconBtn label={label} aria-disabled={can ? undefined : true} onClick={() => can && setAt(to)}><Icon size={20} aria-hidden="true" /></IconBtn>;
  };
  const day = (d) => {
    const seq = seqs[dayKey(d)];
    const here = dayKey(d) === dayKey(at);
    return (
      <button
        type="button"
        tabIndex={here ? 0 : -1}
        data-autofocus={here ? "" : undefined}
        aria-disabled={seq ? undefined : true}
        aria-current={dayKey(d) === dayKey(today) ? "date" : undefined}
        aria-label={`${title}${d.getDate()}日 星期${WEEK[placeOf(d)]}`}
        onClick={() => seq && onPick(seq)}
      >
        {d.getDate()}
      </button>
    );
  };

  return (
    <Modal title="日期" onClose={onClose}>
      <div className="find-cal">
        <div className="find-cal-head">
          {step("上个月", -1, ChevronLeft)}
          <strong aria-live="polite">{title}</strong>
          {step("下个月", 1, ChevronRight)}
        </div>
        <table role="grid" aria-label={title} aria-busy={answer === undefined || undefined} ref={grid} onKeyDown={onKeyDown}>
          <thead>
            <tr>{WEEK.map((w) => <th key={w} scope="col" abbr={`星期${w}`}>{w}</th>)}</tr>
          </thead>
          <tbody>
            {Array.from({ length: CELLS / 7 }, (_, row) => (
              <tr key={row}>
                {cells.slice(row * 7, row * 7 + 7).map((d) => <td key={dayKey(d)}>{monthKey(d) === month && day(d)}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
        {answer === false && <div className="find-cal-failed"><ReadFailure retry={load} /></div>}
      </div>
    </Modal>
  );
}
