// The owner's side of an Agent's look (形象, design 2026-12-07 §3), in the Agent form's card 「Agent 档案」 under 头像: the picture (pick, the
// courtesy shrink, upload with its progress, replace, remove) and the description written for the Agent so it knows what it looks like
// (the box and its states; 看图重写). The picture is stored at once, by itself, as the avatar is; the description is saved with the form's
// 保存 (AgentForm.jsx holds its text through `useLookDescription`). The look is added once the Agent exists: the 创建 form does not offer it.
import React, { useEffect, useId, useRef, useState } from "react";
import { useStore } from "../data/store.jsx";
import { LOOK_NOT_SAVED, LOOK_TEXT } from "../data/errorTexts.js";
import { Btn, Notice } from "../ui/primitives.jsx";
import { LOOK_SIDE, PICK_ACCEPT } from "../ui/avatarCrop.js";
import { shrinkLook } from "../ui/avatarImage.js";
import { AgentLook } from "./LookPicture.jsx";
import { usePhotoPicker } from "./usePhotoPicker.js";
import { refusalText, settled, useAction } from "./useAction.js";

/** What the field and the box say (design §3), in the Agent's name. */
export const LOOK_COPY = Object.freeze({
  hint: (name) => `半身或全身的图都可以，不用裁剪。别人在${name}的资料里也看得到这张图，请用你有权使用的图片。`,
  /** Under an empty look: the other way to one (设为形象, design 2026-12-10 slice 1). */
  drawn: (name) => `没有现成的图？在聊天里让${name}画一张自己，再点图上的“设为形象”。`,
  updated: "形象已更新",
  removed: "形象已移除",
  held: "管理员隐藏了这张形象。新上传的形象要等管理员看过才会给别人看。",
  label: (name) => `${name}长什么样`,
  boxHint: (name) => `上传形象后会自动写好，可以改。${name}被问到长相时会照这个说。`,
  writing: "正在看图写描述…",
  filled: "已填入新的描述，保存后才会生效。",
});

/** A picture this browser could not open (the avatar's sentence, when the decoder gave none). */
const LOOK_UNREADABLE = "这张图片无法读取，请换一张。";

/** The writer is at work on this revision: the box waits for its text (read-only). */
export const lookWriting = (look) => Boolean(look?.picture) && (look.job === "queued" || look.job === "running") && look.description === "";

/**
 * The line an empty box says while the writer is not at work (it invites the owner to write); null for none. No vision model now
 * (`writer` false) says so whatever the job; the job's `no_model` is history — a model there now offers 看图重写 instead (review finding 19).
 */
export const lookJobLine = (look) =>
  lookWriting(look) ? null : !look.writer ? LOOK_TEXT.noModel : look.job === "failed" ? LOOK_TEXT.failed : look.job === "no_budget" ? LOOK_TEXT.noBudget : null;

/**
 * The description as the Agent form holds it (design §3-4): its own field, saved with 保存 together with the revision it is about, and
 * kept apart from the other settings — a new picture (a new revision) makes whatever was typed for the old one void. `agent`: the Agent
 * edited (null: the create form, which has no look); `run`: the form's own action runner (看图重写 is one of its actions, as 帮我起草 is);
 * `asSent(text)`: the text as it would be stored (the persona's rule); `onChangedElsewhere()`: the text I typed changed elsewhere meanwhile.
 *
 * Returns `{picture, revision, box, gone, patch(), refused(code), ownChange(on)}`: whether there is a picture (only then is the box shown), the
 * `LookDescription` props that are the description's (`value`, `onChange`, `line`, `onRewrite`, `noModel`), the box's line when there is no
 * box to say it (`gone`: the 形象 field says it — LOOK-23), what 保存 sends of it (`{}` when
 * nothing), whether a refusal of the save was the description's (`look_changed`: said under the box; the rest is sent again by 保存), and
 * what the 形象 field calls around its own change of the picture.
 */
export function useLookDescription({ agent, run, asSent, onChangedElsewhere }) {
  const { actions } = useStore();
  const look = agent?.look ?? null;
  const revision = look?.revision ?? 0;
  const description = look?.description ?? "";
  const picture = Boolean(look?.picture);
  const [text, setText] = useState(description);
  const now = useRef(text);
  now.current = text;
  /** The owner typed (or 看图重写 filled) the box for the revision shown: only then is it sent. */
  const typed = useRef(false);
  /** The revision, text and picture of the look as this form last saw them. */
  const seen = useRef({ revision, description, picture });
  /** This form's own 形象 field is changing the picture (its own change says nothing about the text typed). */
  const own = useRef(false);
  /** The line under the box: `{tone, text, undo?}`, or null (the job's own line then, when the box is empty). */
  const [line, setLine] = useState(null);
  /** 看图重写 found no model that sees pictures: it is not offered any more. */
  const [noModel, setNoModel] = useState(false);
  const elsewhere = useRef(onChangedElsewhere);
  elsewhere.current = onChangedElsewhere;
  const editing = agent !== null;

  useEffect(() => {
    if (!editing) return;
    const before = seen.current;
    seen.current = { revision, description, picture };
    if (revision !== before.revision || picture !== before.picture) {
      // A new picture, or none: what was typed was about the old one. Said only when the change came from elsewhere — a picture taken
      // away in its own words, under the 形象 field (`gone`), since the box goes with it (LOOK-23).
      if (typed.current && !own.current) setLine({ tone: "warn", text: picture ? LOOK_TEXT.changed : LOOK_TEXT.removedElsewhere });
      else if (own.current) setLine(null);
      own.current = false;
      typed.current = false;
      setNoModel(false);
      setText(description);
      return;
    }
    if (description === before.description) return;
    // The writer's text came (it fills the box by itself), or a save elsewhere: a box I did not touch shows it; one I did keeps mine.
    if (!typed.current) setText(description);
    else if (asSent(now.current) !== description) elsewhere.current?.();
  }, [revision, description, picture, editing, asSent]);

  const onChange = (event) => {
    typed.current = true;
    setText(event.target.value);
    setLine(null);
  };

  /** 看图重写: a new draft only fills the box (保存 makes it the description); 撤销 puts back what was there. */
  const onRewrite = async () => {
    const before = { text, typed: typed.current, revision };
    setLine(null);
    const res = await run("lookDraft", () => settled(actions.draftAgentLook(agent.id)), () => "");
    // (A picture changed meanwhile: the draft is of the old one, and the box already shows the new one's.)
    if (seen.current.revision !== before.revision) return;
    if (!res.ok) {
      if (res.error?.code === "busy_here") return;
      if (res.error?.error?.code === "look_draft_unavailable" && res.error.error.reason === "no_model") setNoModel(true);
      setLine({ tone: "warn", text: refusalText(res.error) });
      return;
    }
    if (typeof res.value !== "string") {
      setLine({ tone: "warn", text: LOOK_TEXT.failed });
      return;
    }
    typed.current = true;
    setText(res.value);
    const undo = () => {
      typed.current = before.typed;
      setText(before.text);
      setLine(null);
    };
    setLine({ tone: "hint", text: LOOK_COPY.filled, undo });
  };

  return {
    picture,
    revision,
    box: { value: text, onChange, line, onRewrite, noModel },
    /** With no picture (the box is not shown): the line it would say, for the 形象 field to say instead (a picture taken away elsewhere). */
    gone: picture ? null : line,
    /** The text as it would be stored, for the form's checks. */
    sent: asSent(text),
    patch: () => (picture && typed.current && asSent(text) !== description ? { lookDescription: asSent(text), lookRevision: revision } : {}),
    refused: (code) => {
      if (code !== "look_changed") return false;
      typed.current = false;
      setText(seen.current.description);
      setLine({ tone: "warn", text: LOOK_TEXT.changed });
      return true;
    },
    ownChange: (on) => {
      own.current = on;
    },
  };
}

/**
 * The 形象 field: the picture at card size when there is one (it opens large), 「上传形象」 or 「更换形象」 and 「移除形象」, the progress
 * while a picture goes out, under an empty look the other way to one (a drawing in chat, 设为形象), and the takedown's line. `disabled`: the form's own save is under way (it leaves the page). `onOwnChange(true)`
 * just before this field sends a new picture or takes it away, `onOwnChange(false)` when that was refused: the form tells its own change
 * from one made elsewhere (only the latter says the description typed was not saved).
 */
export function LookField({ agent, disabled = false, onOwnChange }) {
  const { state, dispatch, actions } = useStore();
  const { busy, run } = useAction();
  /** null, or what goes on: {step: "shrinking"} | {step: "sending", progress 0..1}. */
  const [sending, setSending] = useState(null);
  const [refocus, setRefocus] = useState(false);
  const look = agent.look;
  const picture = Boolean(look?.picture);
  const picker = usePhotoPicker({ maxPixel: LOOK_SIDE, onFile: (file) => send(file) });

  /** The picture picked: shrunk as a courtesy (nothing to adjust), then sent at once. */
  const send = async (file) => {
    const res = await run(
      "upload",
      async () => {
        setSending({ step: "shrinking" });
        let out;
        try {
          out = await shrinkLook(file);
        } catch (problem) {
          // (In the avatar's sentences; a photo of the shell's picker that could not be read: the next press opens the file input.)
          picker.unreadable();
          throw Object.assign(new Error("look_unreadable"), { text: problem?.text ?? LOOK_UNREADABLE, local: true });
        }
        setSending({ step: "sending", progress: 0 });
        onOwnChange?.(true);
        return settled(actions.uploadAgentLook(agent.id, out, (progress) => setSending({ step: "sending", progress })));
      },
      () => "",
    );
    setSending(null);
    if (res.ok) {
      picker.setError("");
      dispatch({ type: "toast", text: LOOK_COPY.updated });
      return;
    }
    if (res.error?.code === "busy_here") return;
    if (!res.error?.local) onOwnChange?.(false);
    // Said twice, as a refused pick is: in the line under the buttons, which stays, and as a notice.
    const text = res.error?.text ?? LOOK_NOT_SAVED;
    picker.setError(text);
    dispatch({ type: "toast", text });
  };

  const remove = async () => {
    onOwnChange?.(true);
    // The revision shown: a picture replaced elsewhere since is not taken away (409 look_changed; the new one is read again).
    const res = await run("remove", () => settled(actions.removeAgentLook(agent.id, look.revision)), (error) => error?.text ?? "");
    if (res.ok) {
      dispatch({ type: "toast", text: LOOK_COPY.removed });
      setRefocus(true); // the button that was pressed is gone: the first one takes the focus once it is enabled again
    } else onOwnChange?.(false);
  };
  useEffect(() => {
    if (refocus && busy === null) {
      picker.browseRef.current?.focus();
      setRefocus(false);
    }
  }, [refocus, busy, picker.browseRef]);

  const percent = sending?.step === "sending" ? Math.round((sending.progress ?? 0) * 100) : null;
  return (
    <div className="look-field">
      {picture && <AgentLook agentId={agent.id} name={agent.name} revision={look.revision} mine />}
      <div className="stack-actions row-actions">
        <input ref={picker.inputRef} type="file" accept={PICK_ACCEPT} hidden aria-label="选择形象图片" onChange={picker.choose} />
        <Btn ref={picker.browseRef} disabled={disabled || busy !== null} onClick={picker.browse}>
          {picture ? "更换形象" : "上传形象"}
        </Btn>
        {picture && (
          <Btn disabled={disabled || busy !== null} onClick={remove}>
            {busy === "remove" ? "移除中…" : "移除形象"}
          </Btn>
        )}
      </div>
      {sending && (
        <div className="look-progress" role="status">
          <span className="look-progress-bar" aria-hidden="true">
            <span style={{ width: `${percent ?? 0}%` }} />
          </span>
          <span>{percent === null ? "正在处理图片…" : `正在上传 ${percent}%`}</span>
        </div>
      )}
      <p className={picker.error ? "field-msg" : "field-hint"}>{picker.error || LOOK_COPY.hint(agent.name)}</p>
      {/* Only where the site draws: the line names a thing the owner can do. */}
      {!picture && state.picturesAvailable === true && !agent.external && <p className="field-hint">{LOOK_COPY.drawn(agent.name)}</p>}
      {look?.held && <Notice tone="warn">{LOOK_COPY.held}</Notice>}
    </div>
  );
}

/**
 * The description box (「{name}长什么样」), right under the picture; shown only while there is a picture. It is the form's field
 * (`value`, `onChange`), saved with 保存. While the writer works on the picture it is read-only and says so; it fills in by itself.
 * `line`: what is said under it — `{tone: "warn" | "hint", text, undo?}` — or nothing; the job's own line when the box is empty.
 * `onRewrite()`: 看图重写 (hidden while there is no model that sees pictures now — the look's `writer`, or a refusal that said so,
 * `noModel` — and while the writer works); `rewriting`: it
 * is under way (the box waits for it). `error`: the far limit's sentence.
 */
export function LookDescription({ agent, value, onChange, line, onRewrite, rewriting = false, noModel = false, disabled = false, error = "" }) {
  const id = useId();
  const look = agent.look;
  const writing = lookWriting(look) && !rewriting;
  const jobLine = value.trim() === "" ? lookJobLine(look) : null;
  const shown = line ?? (jobLine ? { tone: "hint", text: jobLine } : null);
  // What the writer can do now (`writer`), not what it could when this picture came (`job`).
  const offered = !noModel && look.writer && !writing;
  const describedBy = [error && `${id}-error`, shown && `${id}-line`, `${id}-hint`].filter(Boolean).join(" ");
  return (
    <div className={`field look-text ${error ? "field-error" : ""}`}>
      <label htmlFor={id}>{LOOK_COPY.label(agent.name)}</label>
      <textarea
        id={id}
        rows={3}
        value={writing ? "" : value}
        placeholder={writing ? LOOK_COPY.writing : undefined}
        readOnly={writing || rewriting}
        aria-busy={writing || rewriting ? true : undefined}
        onChange={onChange}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
      />
      {offered && (
        <div className="member-actions">
          <Btn small disabled={disabled || rewriting} onClick={onRewrite}>
            {rewriting ? "重写中…" : "看图重写"}
          </Btn>
        </div>
      )}
      {error && (
        <p id={`${id}-error`} className="field-msg" role="alert">
          {error}
        </p>
      )}
      {shown && (
        <p id={`${id}-line`} className={`look-line ${shown.tone === "warn" ? "field-msg" : "field-hint"}`} role="status">
          <span>{shown.text}</span>
          {shown.undo && (
            <Btn small onClick={shown.undo}>
              撤销
            </Btn>
          )}
        </p>
      )}
      <p id={`${id}-hint`} className="field-hint">
        {LOOK_COPY.boxHint(agent.name)}
      </p>
    </div>
  );
}
