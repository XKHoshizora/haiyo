// The one form of 「定时任务」 (pages/TimersPage.jsx): 新建 asks which Agent (left out where there is one to choose, or the tab is one
// Agent's), what is to be done, in the owner's own words, and when — once, every day, every week or every month, on the owner's clock, with
// sensible values in it; 改 opens it filled in. What is chosen is done at once: no second question. A refusal is said in the form, with
// everything typed still there.
import React, { useId, useRef, useState } from "react";
import { myAgents } from "../state/selectors.js";
import { useStore } from "../data/store.jsx";
import { forgetDraft, peekDraft, saveDraft } from "../data/drafts.js";
import { Btn, Field, Modal, Notice, focusInvalid } from "../ui/primitives.jsx";
import { Select } from "../ui/Select.jsx";
import { nextText } from "./Timers.jsx";
import { refusalText, settled, useAction } from "./useAction.js";
import { isHeld, keepTimer } from "./useTimers.js";

/** My Agents that can have a timer: not a deleted one, nor one that runs in its owner's own product. */
export const timerAgents = (state) => myAgents(state).filter((a) => a.loaded && !a.deleted && !a.external);

/** Why Agent `agent` of mine would do nothing at the hour as it is now, in plain words, or null. */
export function cannotAct(agent) {
  if (!agent?.loaded) return null;
  if (agent.paused) return `${agent.name}暂停中，恢复之前到点不会做。`;
  if (!agent.model || !agent.modelUsable) return `${agent.name}还没有可用的模型，选好之前到点不会做。`;
  return null;
}

/** How long what is to be done may be (the service's SAID_MAX, in characters as it counts them). */
const WORDS_MAX = 500;
const REPEATS = [["once", "一次"], ["daily", "每天"], ["weekly", "每周"], ["monthly", "每月"]];
const DAYS = ["一", "二", "三", "四", "五", "六", "日"];

const two = (n) => String(n).padStart(2, "0");
/** The day `ahead` days from now on this clock, as a date field has it. */
function dayFrom(now, ahead) {
  const d = new Date(now);
  d.setDate(d.getDate() + ahead);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

/** What the form starts with: the timer's own values, or sensible ones for a new one; what the rule does not say yet waits filled in for a change of mind. */
const startOf = (timer, agentId) => ({
  agentId,
  what: timer?.what ?? "",
  repeat: timer?.rule.repeat ?? "daily",
  time: timer?.rule.time ?? "08:00",
  date: timer?.rule.date ?? dayFrom(Date.now(), 1),
  weekdays: timer?.rule.weekdays ?? [1],
  day: timer?.rule.day ?? 1,
  // The new timer's own id, one for each Agent it is asked of: the same request sent again (a lost answer) is the same timer.
  ids: {},
});

/** The rule the form says, as the service takes it. */
function ruleIn({ repeat, time, date, weekdays, day }) {
  if (repeat === "once") return { repeat, date, time };
  if (repeat === "weekly") return { repeat, weekdays: [...weekdays].sort((a, b) => a - b), time };
  if (repeat === "monthly") return { repeat, day, time };
  return { repeat, time };
}

/** What is missing, at its place: `{[field]: text}`, or null. The first alone: one thing to put right at a time. */
function missingIn(form) {
  const long = [...form.what.trim()].length;
  if (long === 0) return { what: "写下要做什么。" };
  if (long > WORDS_MAX) return { what: `太长了：最多 ${WORDS_MAX} 个字，现在 ${long} 个。` };
  if (form.repeat === "once" && !form.date) return { date: "选一下哪天。" };
  if (form.repeat === "weekly" && form.weekdays.length === 0) return { weekdays: "至少选一天。" };
  if (!form.time) return { time: "选一下几点。" };
  return null;
}

/** One of a few, or some of them, as boxes to press in one row: a radio or a checkbox each. */
function Picks({ label, type, options, chosen, onPick, error }) {
  const id = useId();
  return (
    <div className="field">
      <fieldset className="timer-picks" role={type === "radio" ? "radiogroup" : "group"} aria-labelledby={`${id}-l`} aria-describedby={error ? `${id}-e` : undefined}>
        <legend className="field-label" id={`${id}-l`}>{label}</legend>
        <div>
          {options.map(([value, text, name]) => (
            <label key={value}>
              <input type={type} name={`${id}-pick`} aria-label={name} aria-invalid={error ? true : undefined} checked={chosen(value)} onChange={() => onPick(value)} />
              <span>{text}</span>
            </label>
          ))}
        </div>
      </fieldset>
      {error && <p className="field-msg" id={`${id}-e`} role="alert">{error}</p>}
    </div>
  );
}

/** `timer`: 改 of this one; else 新建, for `agent` where the tab is one Agent's. */
export function TimerForm({ timer = null, agent = null, onClose }) {
  const { state, dispatch, actions } = useStore();
  const { busy, run } = useAction();
  const choice = timerAgents(state);
  const fixed = agent ?? (timer ? state.agents[timer.agentId] : choice.length === 1 ? choice[0] : null);
  // (A new one closed by a slip is there again: ×, Back and a tap beside it keep what was typed, 取消 lets it go. A change begins from the timer as it is.)
  const draftKey = timer ? null : `timer.${agent?.id ?? "any"}`;
  const [form, setForm] = useState(() => {
    const kept = draftKey && peekDraft(draftKey);
    // (Kept because its answer was lost, and it is there after all: these words are done with, and its id is that timer's.)
    const done = kept && Object.values(kept.ids).some((id) => isHeld(actions, id));
    return { ...startOf(timer, (choice.find((a) => cannotAct(a) === null) ?? choice[0])?.id ?? null), ...(done ? null : kept) };
  });
  const [wrong, setWrong] = useState({});
  const [refused, setRefused] = useState("");
  const body = useRef(null);
  const by = fixed ?? choice.find((a) => a.id === form.agentId) ?? choice[0] ?? null;
  const set = (patch) => {
    const next = { ...form, ...patch };
    setForm(next);
    if (draftKey) saveDraft(draftKey, next);
    setWrong({});
    setRefused("");
  };
  const typed = (field) => (e) => set({ [field]: e.target.value });
  const close = () => {
    if (busy === null) onClose();
  };
  const cancel = () => {
    if (draftKey) forgetDraft(draftKey);
    onClose();
  };

  const send = async () => {
    const missing = missingIn(form);
    if (missing) {
      setWrong(missing);
      focusInvalid(body.current);
      return;
    }
    const said = { what: form.what.trim(), rule: ruleIn(form) };
    // (Saved as it was: it stays as it is. One that had paused goes on.)
    if (timer?.state === "on" && said.what === timer.what && JSON.stringify(said.rule) === JSON.stringify(ruleIn(startOf(timer, null)))) return onClose();
    let id = null;
    if (!timer) {
      id = form.ids[by.id] ?? globalThis.crypto.randomUUID();
      const next = { ...form, ids: { ...form.ids, [by.id]: id } };
      setForm(next);
      saveDraft(draftKey, next);
    }
    setRefused("");
    const res = await run(
      "send",
      () => settled(timer ? actions.changeTimer(timer.id, said) : actions.createTimer({ id, agentId: by.id, ...said })),
      (error) => {
        setRefused(refusalText(error));
        return "";
      },
    );
    if (!res.ok) return;
    if (draftKey) forgetDraft(draftKey);
    keepTimer(actions, res.value);
    const when = res.value.next ? `${form.repeat === "once" ? "" : "下次 "}${nextText(res.value.next, Date.now())}` : "";
    dispatch({ type: "toast", text: [timer ? "改好了" : "定好了", when].filter(Boolean).join("，") });
    onClose();
  };

  const group = timer?.where?.own === false ? `「${timer.where.title ?? "群聊"}」` : null;
  const idle = by && cannotAct(by);
  return (
    <Modal
      title={timer ? "改定时任务" : "新建定时任务"}
      onClose={close}
      locked={busy !== null}
      footer={
        <>
          <Btn disabled={busy !== null} onClick={cancel}>取消</Btn>
          <Btn variant="primary" disabled={busy !== null || !by} onClick={send}>
            {timer ? (busy ? "保存中…" : "保存") : busy ? "新建中…" : "新建"}
          </Btn>
        </>
      }
    >
      <div className="timer-form" ref={body}>
        {fixed ? (
          <p className="muted">{group ? `由${fixed.name}在${group}里做，群里的人看得到要做什么。` : `由${fixed.name}来做，在你们的私聊里告诉你。`}</p>
        ) : (
          <Field label="让谁来做">
            <Select
              value={by?.id ?? null}
              listLabel="让谁来做"
              options={choice.map((a) => ({ value: a.id, label: choice.some((b) => b.id !== a.id && b.name === a.name) ? `${a.name} ${a.handle}` : a.name }))}
              onChange={(agentId) => set({ agentId })}
            />
          </Field>
        )}
        {idle && <Notice tone="pause">{idle}</Notice>}
        <Field label="要做什么" error={wrong.what}>
          <textarea rows={3} value={form.what} onChange={typed("what")} placeholder="比如：告诉我今天的天气，要不要带伞" {...(timer ? {} : { "data-autofocus": true })} />
        </Field>
        <Picks label="什么时候" type="radio" options={REPEATS} chosen={(v) => form.repeat === v} onPick={(repeat) => set({ repeat })} />
        {form.repeat === "weekly" && (
          <Picks
            label="周几"
            type="checkbox"
            options={DAYS.map((d, i) => [i + 1, d, `周${d}`])}
            chosen={(n) => form.weekdays.includes(n)}
            onPick={(n) => set({ weekdays: form.weekdays.includes(n) ? form.weekdays.filter((d) => d !== n) : [...form.weekdays, n] })}
            error={wrong.weekdays}
          />
        )}
        <div className="timer-when-fields">
          {form.repeat === "once" && (
            <Field label="哪天" error={wrong.date}>
              <input type="date" value={form.date} min={dayFrom(Date.now(), 0)} onChange={typed("date")} />
            </Field>
          )}
          {form.repeat === "monthly" && (
            <Field label="几号" hint={form.day > 28 ? `没有 ${form.day} 日的月份，在当月最后一天做。` : null}>
              <Select value={form.day} listLabel="几号" options={Array.from({ length: 31 }, (_, i) => ({ value: i + 1, label: `${i + 1} 日` }))} onChange={(day) => set({ day })} />
            </Field>
          )}
          <Field label="几点" error={wrong.time}>
            <input type="time" value={form.time} onChange={typed("time")} />
          </Field>
        </div>
        {refused && <p className="field-msg" role="alert">{refused}</p>}
      </div>
    </Modal>
  );
}
