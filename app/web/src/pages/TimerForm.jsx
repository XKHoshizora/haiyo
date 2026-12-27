// The one form of 「定时任务」 (pages/TimersPage.jsx): 新建 asks which Agent (left out where there is one to choose, or the tab is one
// Agent's), what is to be done, in the owner's own words, and when — once, every day, every week or every month, on the owner's clock, with
// sensible values in it; 改 opens it filled in, and sends only what was changed. What is chosen is done at once: no second question. A
// refusal is said in the form, with everything typed still there; so is what was typed when the form was closed by a slip.
import React, { useId, useRef, useState } from "react";
import { myAgents } from "../state/selectors.js";
import { useStore } from "../data/store.jsx";
import { forgetDraft, peekDraft, saveDraft } from "../data/drafts.js";
import { Btn, Field, Modal, Notice, focusInvalid } from "../ui/primitives.jsx";
import { Select } from "../ui/Select.jsx";
import { endedText, goesOn, nextText } from "./Timers.jsx";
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
  // Of a new one, by the Agent it was asked of: the timer's own id and what was asked for first. Asked again (the answer was lost), it is that one.
  asked: {},
});

/** The rule the form says, as the service takes it. */
function ruleIn({ repeat, time, date, weekdays, day }) {
  if (repeat === "once") return { repeat, date, time };
  if (repeat === "weekly") return { repeat, weekdays: [...weekdays].sort((a, b) => a - b), time };
  if (repeat === "monthly") return { repeat, day, time };
  return { repeat, time };
}

/** What a timer, or the form, says: `{what, rule}`. */
const saidBy = (timer) => ({ what: timer.what, rule: ruleIn(timer.rule) });
const saidIn = (form) => ({ what: form.what.trim(), rule: ruleIn(form) });
/** What of `to` is another than in `from`, or null. */
function changes(from, to) {
  const changed = Object.entries(to).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(from[key]));
  return changed.length > 0 ? Object.fromEntries(changed) : null;
}

/**
 * What the form `key` was closed with by a slip (×, Back and a tap beside it keep it, 取消 lets it go), or null. A new one asked for whose
 * answer was lost, and that is in a list here after all, is done with; other words typed since then are for another new one.
 */
function keptAs(key, actions) {
  const kept = peekDraft(key);
  const there = Object.values(kept?.asked ?? {}).filter((one) => isHeld(actions, one.id));
  if (there.length === 0) return kept;
  return there.some((one) => !changes(one, saidIn(kept))) ? null : { ...kept, asked: {} };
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
  const draftKey = timer ? `timer.change.${timer.id}` : `timer.${agent?.id ?? "any"}`;
  const [start] = useState(() => startOf(timer, agent?.id ?? (choice.find((a) => cannotAct(a) === null) ?? choice[0])?.id ?? null));
  const [form, setForm] = useState(() => ({ ...start, ...keptAs(draftKey, actions) }));
  const [wrong, setWrong] = useState({});
  const [refused, setRefused] = useState("");
  const body = useRef(null);
  const lone = choice.length === 1 && (form.agentId ?? choice[0].id) === choice[0].id ? choice[0] : null;
  const fixed = agent ?? (timer ? state.agents[timer.agentId] : lone);
  const by = fixed ?? choice.find((a) => a.id === form.agentId) ?? null;
  // (What was written for one Agent is never another's by itself: with that one gone the person chooses. One not read yet is no such one.)
  const meant = state.agents[form.agentId];
  const gone = !timer && !by && form.agentId !== null && (!meant || meant.loaded || meant.deleted) ? `${meant?.name ?? "原来选的 Agent "}已经不在了${choice.length > 0 ? "，选一下让谁来做" : ""}。` : null;
  const keep = (next) => {
    setForm(next);
    // (Of a change only what was changed is kept: the rest is the timer's, as it is when the form is opened again.)
    saveDraft(draftKey, timer ? changes(start, next) : next);
  };
  const set = (patch) => {
    keep({ ...form, ...patch });
    setWrong({});
    setRefused("");
  };
  const typed = (field) => (e) => set({ [field]: e.target.value });
  const close = () => {
    if (busy === null) onClose();
  };
  /** The form closes with nothing left to keep: 取消, or saved. */
  const done = () => {
    forgetDraft(draftKey);
    onClose();
  };

  /**
   * 新建. Sent again because its answer was lost, it is the same request (`id`): the service answers with the timer it made, as it is by now.
   * What was typed since it was first asked for is then a change of that one — or a new one, had it ended meanwhile.
   */
  const create = async (said) => {
    const ask = (one) => {
      keep({ ...form, asked: { ...form.asked, [by.id]: one } });
      return settled(actions.createTimer({ id: one.id, agentId: by.id, ...said }));
    };
    const anew = () => ({ id: globalThis.crypto.randomUUID(), ...said });
    const { id, ...first } = form.asked[by.id] ?? anew();
    const made = await ask({ id, ...first });
    const typedSince = changes(first, said);
    const lacks = typedSince && changes(saidBy(made), typedSince);
    if (!lacks) return made;
    return goesOn(made) ? settled(actions.changeTimer(id, lacks)) : ask(anew());
  };

  const send = async () => {
    const missing = timer || by ? missingIn(form) : { agentId: gone ?? "选一下让谁来做。" };
    if (missing) {
      setWrong(missing);
      focusInvalid(body.current);
      return;
    }
    const said = saidIn(form);
    const changed = timer && changes(saidBy(timer), said);
    // (Saved as it was: it stays as it is. One that had paused goes on.)
    if (timer?.state === "on" && !changed) return done();
    setRefused("");
    const res = await run(
      "send",
      () => (!timer ? create(said) : settled(changed ? actions.changeTimer(timer.id, changed) : actions.resumeTimer(timer.id))),
      (error) => {
        setRefused(refusalText(error));
        return "";
      },
    );
    if (!res.ok) return;
    const now = res.value;
    keepTimer(actions, now);
    const when = now.next ? `${now.rule.repeat === "once" ? "" : "下次 "}${nextText(now.next, Date.now())}` : "";
    // (One asked for before, its answer lost, may have ended by now.)
    dispatch({ type: "toast", text: goesOn(now) ? [timer ? "改好了" : "定好了", when].filter(Boolean).join("，") : `之前已经定过了，${endedText(now)}` });
    done();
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
          <Btn disabled={busy !== null} onClick={done}>取消</Btn>
          <Btn variant="primary" disabled={busy !== null || (!timer && !by && choice.length === 0)} onClick={send}>
            {timer ? (busy ? "保存中…" : "保存") : busy ? "新建中…" : "新建"}
          </Btn>
        </>
      }
    >
      <fieldset className="timer-form" ref={body} disabled={busy !== null}>
        {fixed ? (
          <p className="muted">{group ? `由${fixed.name}在${group}里做，群里的人看得到要做什么。` : `由${fixed.name}来做，在你们的私聊里告诉你。`}</p>
        ) : timer ? null : (
          <Field label="让谁来做" error={wrong.agentId ?? gone}>
            <Select
              value={by?.id ?? null}
              placeholder="选一个"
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
      </fieldset>
    </Modal>
  );
}
