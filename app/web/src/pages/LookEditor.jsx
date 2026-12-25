// The owner's side of an Agent's look (形象, design 2026-12-07 §3), in the Agent form's card 「Agent 档案」 under 头像: the picture (pick, the
// courtesy shrink, upload with its progress, replace, remove) and the description written for the Agent so it knows what it looks like
// (the box and its states; 看图重写). The picture is stored at once, by itself, as the avatar is; the description is saved with the form's
// 保存 (AgentForm.jsx holds its text through `useLookDescription`). The create form holds its choice locally until the Agent exists.
import React, { useEffect, useId, useRef, useState } from "react";
import { useStore } from "../data/store.jsx";
import { LOOK_NOT_SAVED, LOOK_TEXT } from "../data/errorTexts.js";
import { Btn, Notice } from "../ui/primitives.jsx";
import { IMAGE_UNREADABLE, LOOK_SIDE, PICK_ACCEPT } from "../ui/avatarCrop.js";
import { shrinkLook } from "../ui/avatarImage.js";
import { AgentLook } from "./LookPicture.jsx";
import { usePhotoPicker } from "./usePhotoPicker.js";
import { reloadWaitsFor } from "../reloadGuard.js";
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

/**
 * Before creation (design 2026-12-13): one choice held by the form, either the shrunk picture or a press at the price shown.
 * The picker is the edit field's, including the phone shell. No upload yet, and changing one's mind cannot leave a drawing
 * behind the picture. A rejected pick never silently goes back to a paid choice.
 */
export function CreateLook({ name, choice, profile, value, onChange, disabled }) {
  const { state } = useStore();
  const file = value?.file;
  const [preview, setPreview] = useState(null);
  const picker = usePhotoPicker({ maxPixel: LOOK_SIDE, onFile: (picked) => prepare(picked) });
  useEffect(() => {
    if (!file) return undefined;
    const url = URL.createObjectURL(file);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  const prepare = async (picked) => {
    if (disabled) return;
    onChange({ processing: true });
    try {
      onChange({ file: await shrinkLook(picked) });
    } catch (problem) {
      picker.unreadable();
      picker.setError(problem?.text ?? IMAGE_UNREADABLE);
      onChange(null);
    }
  };
  const busy = disabled || Boolean(value?.processing);
  const who = name || "Agent";
  const price = state.picturesAvailable && state.picturePoints;
  const cannot = !price ? "这里暂时不能画图，可以上传图片。" : choice?.canDraw === false ? "当前模型不能画图，可以换个模型，或上传图片。" : "";
  return (
    <div className="look-field">
      {file && preview && <span className="look-picture"><img alt="形象预览" src={preview} /></span>}
      <div className="stack-actions row-actions">
        <LookInput picker={picker} />
        <Btn ref={picker.browseRef} disabled={busy} onClick={() => {
          if (value?.points) onChange(null);
          picker.browse();
        }}>
          {file ? "更换形象" : "上传形象"}
        </Btn>
        {file ? (
          <Btn disabled={busy} onClick={() => onChange(null)}>移除形象</Btn>
        ) : value?.points ? (
          <Btn disabled={busy} onClick={() => onChange(null)}>取消生成</Btn>
        ) : !cannot && (
          <Btn disabled={busy || !choice || !profile || !name} onClick={() => {
            picker.setError("");
            onChange({ points: price });
          }}>按档案生成</Btn>
        )}
      </div>
      {picker.error && <p className="field-msg" role="alert">{picker.error}</p>}
      {value?.processing ? <p className="field-hint" role="status">正在处理图片…</p> : (
        <>
          <p className="field-hint">{LOOK_COPY.hint(who)}</p>
          {!file && <p className="field-hint" role="status">
            {cannot || (value?.points
              ? `创建后，${who}会按档案画一张自己并设为形象，从你的点数里扣约 ${price} 点。`
              : `${!choice || !name ? "先填好名称、选好模型。" : ""}${!profile ? "写几句简介、擅长领域或人设，就能按档案生成。" : ""}让${who}画一张自己，创建后画好就设为形象，从你的点数里扣约 ${price} 点。`)}
          </p>}
          {!file && !cannot && <p className="field-hint">画面描述会发给{state.pictureVendor || "画图服务"}。创作失败不收画图的点数，聊天照常计费。</p>}
        </>
      )}
    </div>
  );
}

/** What is left to do AFTER creation. A posted drawing is paid for even when copying it failed: send the owner to that picture,
 * never suggest paying to have the same one drawn again. A lost read is a separate state for the same reason. */
const outcomeLine = (status, name) => ({
  drawing: `${name}正在画自己的形象，可以先去聊天。`,
  uploading: "正在上传形象…",
  done: `已设为${name}的形象。可以在「编辑」里查看或修改描述。`,
  upload_failed: "形象上传失败，可以在「编辑」里重新上传。",
  failed: `这张图创作失败。可以在聊天里请${name}再画一张，或在「编辑」里上传。`,
  no_points: `点数不够。可以先上传图片，或等免费额度恢复后在聊天里请${name}画。`,
  model_cannot_draw: "当前模型不能画图。可以在「编辑」里换个模型，或上传图片。",
  unavailable: "暂时画不了图。可以在「编辑」里上传，或稍后再去聊天里画。",
  not_set: "图已画好，没能保存为形象。去聊天里点这张图的「设为形象」，不用再画。",
  superseded: `${name}画的那张在聊天里。你已经自己改过形象，所以保留你的。`,
  unknown: "还没查到这张图的进度，可以重新查看，或去聊天里看看。",
  slow: `${name}还在画，可以先去聊天，过一会儿再点「重新查看」。`,
})[status];

/** How long the page keeps asking on its own (every two seconds) before it leaves the next check to the owner. */
export const FIRST_LOOK_CHECKS = 90;

/**
 * The creation form gives way to the result as soon as the Agent exists. Only a read is repeated (one in flight, stopped on
 * leaving). The greeting belongs to the service, so even closing the page while the Agent draws cannot lose its picture.
 */
export function CreatedLook({ result, onChat, onEdit }) {
  const { actions, state } = useStore();
  const { created, status, avatarText } = result;
  const [read, setRead] = useState(null);
  const phase = read ?? status;
  const name = created.name;
  const look = state.agents[created.id]?.look;
  useEffect(() => {
    if (phase !== "drawing") return undefined;
    let gone = false;
    let timer;
    let checks = 0;
    const check = async () => {
      checks += 1;
      const answer = await actions.readFirstLook(created.id);
      if (gone) return;
      const next = answer.ok && answer.value?.firstLook;
      if (next === "drawing") {
        // A greeting still queued behind others can take a while: stop asking after a few minutes and let the owner ask again.
        if (checks < FIRST_LOOK_CHECKS) timer = setTimeout(check, 2000);
        else setRead("slow");
      } else setRead(next && outcomeLine(next, name) ? next : "unknown");
    };
    check();
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, [actions, created.id, phase, name]);
  return (
    <section className="page" aria-label="创建结果">
      <header className="profile-head"><h2>{name}已创建</h2></header>
      <div className="page-body form">
        <div className="look-field">
          {look?.picture && <AgentLook agentId={created.id} name={name} revision={look.revision} mine />}
          <p role="status">{outcomeLine(phase, name)}</p>
          {avatarText && <Notice tone="warn">头像没有上传成功，可以在「编辑」里重新上传。</Notice>}
          <div className="stack-actions row-actions">
            {(phase === "unknown" || phase === "slow") && <Btn onClick={() => setRead("drawing")}>重新查看</Btn>}
            <Btn variant="primary" onClick={onChat}>去聊天</Btn>
            <Btn onClick={onEdit}>编辑资料</Btn>
          </div>
        </div>
      </div>
    </section>
  );
}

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
 * edited (null: the create form, which has no description yet); `run`: the form's own action runner (看图重写 is one of its actions, as 帮我起草 is);
 * `asSent(text)`: the text as it would be stored (the persona's rule); `onChangedElsewhere()`: the text I typed changed elsewhere meanwhile;
 * `kept`: what `patch()` gave when the form was left unsaved (typed for another picture than the one there now, it is void as below).
 *
 * Returns `{picture, revision, box, gone, patch(), refused(code), ownChange(on)}`: whether there is a picture (only then is the box shown), the
 * `LookDescription` props that are the description's (`value`, `onChange`, `line`, `onRewrite`, `noModel`), the box's line when there is no
 * box to say it (`gone`: the 形象 field says it — LOOK-23), what 保存 sends of it (`{}` when
 * nothing), whether a refusal of the save was the description's (`look_changed`: said under the box; the rest is sent again by 保存), and
 * what the 形象 field calls around its own change of the picture.
 */
export function useLookDescription({ agent, run, asSent, onChangedElsewhere, kept = null }) {
  const { actions } = useStore();
  const look = agent?.look ?? null;
  const revision = look?.revision ?? 0;
  const description = look?.description ?? "";
  const picture = Boolean(look?.picture);
  const was = typeof kept?.lookDescription === "string" ? kept : null;
  const still = was !== null && picture && was.lookRevision === revision;
  const [text, setText] = useState(still ? was.lookDescription : description);
  const now = useRef(text);
  now.current = text;
  /** The owner typed (or 看图重写 filled) the box for the revision shown: only then is it sent. */
  const typed = useRef(still);
  /** The revision, text and picture of the look as this form last saw them. */
  const seen = useRef({ revision, description, picture });
  /** This form's own 形象 field is changing the picture (its own change says nothing about the text typed). */
  const own = useRef(false);
  /** The line under the box: `{tone, text, undo?}`, or null (the job's own line then, when the box is empty). */
  const [line, setLine] = useState(was && !still ? { tone: "warn", text: picture ? LOOK_TEXT.changed : LOOK_TEXT.removedElsewhere } : null);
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
 * from one made elsewhere (only the latter says the description typed was not saved). `canDraw` false: the Agent's model takes no tools,
 * so the line about a drawing in chat is not said (asked, the Agent could not draw).
 */
export function LookField({ agent, disabled = false, onOwnChange, canDraw = true }) {
  const { state, dispatch, actions } = useStore();
  const { busy, run } = useAction();
  /** null, or what goes on: {step: "shrinking"} | {step: "sending", progress 0..1}. */
  const [sending, setSending] = useState(null);
  const [refocus, setRefocus] = useState(false);
  const look = agent.look;
  const picture = Boolean(look?.picture);
  const picker = usePhotoPicker({ maxPixel: LOOK_SIDE, onFile: (file) => send(file) });
  useEffect(() => reloadWaitsFor(() => sending !== null), [sending]);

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
          throw Object.assign(new Error("look_unreadable"), { text: problem?.text ?? IMAGE_UNREADABLE, local: true });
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
        <LookInput picker={picker} />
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
      {!picture && state.picturesAvailable === true && !agent.external && canDraw && <p className="field-hint">{LOOK_COPY.drawn(agent.name)}</p>}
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

function LookInput({ picker }) {
  return <input ref={picker.inputRef} type="file" accept={PICK_ACCEPT} hidden aria-label="选择形象图片" onChange={picker.choose} />;
}
