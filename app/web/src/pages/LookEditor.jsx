// The owner's side of an Agent's look (形象, design 2026-12-07 §3), in the Agent form's card 「Agent 档案」 under 头像: the picture (pick, the
// courtesy shrink, upload with its progress, replace, remove) and the description written for the Agent so it knows what it looks like
// (the box and its states; 看图重写). The picture is stored at once, by itself, as the avatar is; the description is saved with the form's
// 保存 (AgentForm.jsx holds its text). The look is added once the Agent exists: the 创建 form does not offer it.
import React, { useEffect, useId, useState } from "react";
import { useStore } from "../data/store.jsx";
import { LOOK_TEXT } from "../data/errorTexts.js";
import { Btn, Notice } from "../ui/primitives.jsx";
import { LOOK_SIDE, PICK_ACCEPT } from "../ui/avatarCrop.js";
import { shrinkLook } from "../ui/avatarImage.js";
import { AgentLook } from "./LookPicture.jsx";
import { usePhotoPicker } from "./usePhotoPicker.js";
import { settled, useAction } from "./useAction.js";

/** What the field and the box say (design §3), in the Agent's name. */
export const LOOK_COPY = Object.freeze({
  hint: (name) => `半身或全身的图都可以，不用裁剪。别人在${name}的资料里也看得到这张图，请用你有权使用的图片。`,
  updated: "形象已更新",
  removed: "形象已移除",
  held: "管理员隐藏了这张形象。新上传的形象要等管理员看过才会给别人看。",
  label: (name) => `${name}长什么样`,
  boxHint: (name) => `上传形象后会自动写好，可以改。${name}被问到长相时会照这个说。`,
  writing: "正在看图写描述…",
  filled: "已填入新的描述，保存后才会生效。",
});

/** A picture that went out and was not kept, for no reason known (design §3). */
const LOOK_NOT_SAVED = "形象没有保存成功，请再试一次。";
/** A picture this browser could not open (the avatar's sentence, when the decoder gave none). */
const LOOK_UNREADABLE = "这张图片无法读取，请换一张。";

/** The writer is at work on this revision: the box waits for its text (read-only). */
export const lookWriting = (look) => Boolean(look?.picture) && (look.job === "queued" || look.job === "running") && look.description === "";

/** The line a job that ended without a text says (it invites the owner to write); null for none. */
export const lookJobLine = (job) => (job === "failed" ? LOOK_TEXT.failed : job === "no_budget" ? LOOK_TEXT.noBudget : job === "no_model" ? LOOK_TEXT.noModel : null);

/**
 * The 形象 field: the picture at card size when there is one (it opens large), 「上传形象」 or 「更换形象」 and 「移除形象」, the progress
 * while a picture goes out, and the takedown's line. `disabled`: the form's own save is under way (it leaves the page). `onOwnChange(true)`
 * just before this field sends a new picture or takes it away, `onOwnChange(false)` when that was refused: the form tells its own change
 * from one made elsewhere (only the latter says the description typed was not saved).
 */
export function LookField({ agent, disabled = false, onOwnChange }) {
  const { dispatch, actions } = useStore();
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
    const res = await run("remove", () => settled(actions.removeAgentLook(agent.id)), (error) => error?.text ?? "");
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
      {look?.held && <Notice tone="warn">{LOOK_COPY.held}</Notice>}
    </div>
  );
}

/**
 * The description box (「{name}长什么样」), right under the picture; shown only while there is a picture. It is the form's field
 * (`value`, `onChange`), saved with 保存. While the writer works on the picture it is read-only and says so; it fills in by itself.
 * `line`: what is said under it — `{tone: "warn" | "hint", text, undo?}` — or nothing; the job's own line when the box is empty.
 * `onRewrite()`: 看图重写 (hidden while there is no model that sees pictures, `noModel`, and while the writer works); `rewriting`: it
 * is under way (the box waits for it). `error`: the far limit's sentence.
 */
export function LookDescription({ agent, value, onChange, line, onRewrite, rewriting = false, noModel = false, disabled = false, error = "" }) {
  const id = useId();
  const look = agent.look;
  const writing = lookWriting(look) && !rewriting;
  const jobLine = value.trim() === "" ? lookJobLine(look.job) : null;
  const shown = line ?? (jobLine ? { tone: "hint", text: jobLine } : null);
  const offered = !noModel && look.job !== "no_model" && !writing;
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
