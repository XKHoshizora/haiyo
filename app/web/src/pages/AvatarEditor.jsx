import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useStore } from "../data/store.jsx";
import { ME } from "../data/identities.js";
import { Avatar, Btn } from "../ui/primitives.jsx";
import { PICK_ACCEPT, pickProblem } from "../ui/avatarCrop.js";
import { PICK_MAX_PIXEL, pickPhoto, shellOffers } from "../shell/bridge.js";
import { lost, shown } from "../ui/focusRules.js";
import { AvatarDialog } from "./AvatarDialog.jsx";
import { useAction } from "./useAction.js";

/** What the line under the buttons says when the shell's picker failed: its answer came too late to open the file input, the next press does. */
export const PICK_AGAIN = "没能打开相册，再点一次";
/**
 * How long after asking the shell for a photo a press does nothing (ms): the system's picker covers the page within a second, so a press on the
 * page after this means it never appeared — that press opens the file input, and the shell's answer, should it still come, is dropped.
 */
export const PICK_GRACE_MS = 3_000;

/**
 * Pick a picture, adjust it in the 调整头像 dialog (`AvatarDialog`), and use what the dialog saves: a 512 × 512 crop, never
 * the file that was picked.
 * - With `upload(file)` (a promise that rejects on a refusal): the dialog's 保存 sends it at once; `errorText(error)` is
 *   shown in the dialog when it fails (the dialog stays), `doneText` toasted when it worked. My own avatar, an existing
 *   Agent's, a group's.
 * - With `onPick(file | null)` instead: the saved crop is only held (and shown), for the page to send later (an Agent's,
 *   once it exists); nothing can be stored yet, so the dialog's button says 确定, not 保存.
 * - `onRemove()` (a promise): adds a 移除 button that takes the avatar away (a group's); `canRemove` false hides it while
 *   there is none.
 * `disabled` (in either mode): the page is busy with its own save, which is about to leave the page — the picker does not open.
 * `id`: whose avatar shows while nothing is held (null: the blank one of an Agent not created yet); `current` shows
 * something else instead (a group's). `hint` replaces the line under it.
 */
export function AvatarEditor({
  id = ME,
  current,
  upload,
  errorText,
  doneText = "头像已更新",
  onPick,
  disabled = false,
  hint,
  onRemove,
  canRemove = true,
  removedText = "头像已移除",
  removeErrorText,
}) {
  const { dispatch } = useStore();
  const { busy, run } = useAction();
  const [picked, setPicked] = useState(null); // the file in the dialog
  const [held, setHeld] = useState(null); // {file, url}: the saved crop of a form that sends it later
  const [error, setError] = useState("");
  const urlRef = useRef(null);
  const inputRef = useRef(null);
  const rootRef = useRef(null);
  const browseRef = useRef(null);
  const [refocus, setRefocus] = useState(false);
  const picking = useRef(null); // {since, before}: the shell's picker was asked for at `since`, the focus on `before` then
  const inputNext = useRef(false); // the shell's picker failed: the next press opens the file input
  const fromShell = useRef(false); // the file in the dialog came from the shell's picker
  const alive = useRef(true);
  const holding = typeof onPick === "function";

  const discard = () => {
    if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    urlRef.current = null;
    setHeld(null);
  };
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    };
  }, []);

  // Focus goes to the first button only when it is enabled again (it is disabled while the removal was busy).
  useEffect(() => {
    if (refocus && busy === null) {
      browseRef.current?.focus();
      setRefocus(false);
    }
  }, [refocus, busy]);

  // The dialog is in the body, so it would outlive this page when the layout stops drawing it (a wide window narrowed to one column while
  // the dialog of the page beside the list was open): it closes with the page.
  const open = picked !== null && busy === null;
  useEffect(() => {
    if (!open) return undefined;
    const lost = () => {
      if (rootRef.current && rootRef.current.getClientRects().length === 0) setPicked(null);
    };
    window.addEventListener("resize", lost);
    return () => window.removeEventListener("resize", lost);
  }, [open]);

  const choose = (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) consider(file, false);
  };

  /** A picked file (from the file input or, `shell`, the shell's picker): refused with a reason, or into the dialog. */
  const consider = (file, shell) => {
    const problem = pickProblem(file);
    setError(problem);
    // A refusal is shown twice: in the line under the buttons, which stays, and as a notice — on a phone the line is small and, coming
    // back from the photo picker, easy to take for "nothing happened" (and to pick again). It is read out once: by the notice (the
    // line is no alert of its own), every time, also for the same file picked again.
    if (problem) dispatch({ type: "toast", text: problem });
    else {
      fromShell.current = shell;
      setPicked(file);
    }
  };
  // A photo of the shell's picker that cannot be read (it passed the bridge's checks, not the decoder): the next press opens the file input,
  // not the same picker again.
  const unreadable = () => {
    if (fromShell.current) inputNext.current = true;
  };

  /** What the dialog's 保存 does with the crop: "" when taken, else the sentence to show in the dialog. */
  const take = async (cropped) => {
    if (holding) {
      discard();
      urlRef.current = URL.createObjectURL(cropped);
      setHeld({ file: cropped, url: urlRef.current });
      onPick(cropped);
      setPicked(null);
      return "";
    }
    const res = await run("avatar", () => upload(cropped), () => "");
    if (!res.ok) return errorText ? errorText(res.error) : "头像没有保存成功，请再试一次。";
    setPicked(null);
    setError("");
    dispatch({ type: "toast", text: doneText });
    return "";
  };

  const drop = () => {
    discard();
    onPick(null);
  };
  const remove = async () => {
    const res = await run("remove", onRemove, removeErrorText ?? (() => "没有移除成功，请再试一次。"));
    if (res.ok) {
      dispatch({ type: "toast", text: removedText });
      setRefocus(true); // the button that was pressed is gone: the first one takes the focus once nothing is busy
    }
  };
  // Inside our iOS shell that offers it, the shell shows the system's photo picker (one tap to choose; WebKit's own panel asks to confirm a
  // single photo again on iOS 27). Its answer comes after the press's user activation has ended, so a failure cannot open the file input then:
  // the line under the buttons says to press again, and that press opens the file input. Everywhere else: the file input, as always.
  const browse = () => {
    const pending = picking.current;
    if (pending) {
      // A second press while the picker is up does nothing; one after PICK_GRACE_MS means the picker never appeared: the file input,
      // and the shell's answer is no longer awaited.
      if (Date.now() - pending.since < PICK_GRACE_MS) return;
      picking.current = null;
    } else if (!inputNext.current && shellOffers("photo.pick")) {
      pickFromShell();
      return;
    }
    inputNext.current = false;
    setError((e) => (e === PICK_AGAIN ? "" : e));
    inputRef.current?.click();
  };
  const pickFromShell = async () => {
    const pending = { since: Date.now(), before: document.activeElement };
    picking.current = pending;
    let result;
    try {
      result = await pickPhoto({ maxPixel: PICK_MAX_PIXEL });
    } catch {
      result = { fallback: true };
    }
    // Gone, or a later press took the file input instead: the answer is stale.
    if (!alive.current || picking.current !== pending) return;
    picking.current = null;
    const opener = browseRef.current;
    // The layout no longer draws this editor (the page beside the list, gone in one column): nothing of the answer is applied — a dialog
    // would open over another page.
    if (!shown(opener)) return;
    if (result.file) {
      consider(result.file, true);
      return;
    }
    if (!result.cancelled) {
      inputNext.current = true;
      setError(PICK_AGAIN);
      dispatch({ type: "toast", text: PICK_AGAIN }); // read out (the line is no alert of its own), as a refused file is
    }
    // Back to the button only when the focus is where it was, or lost: not taken from a field the person went on to meanwhile.
    if (document.activeElement === pending.before || lost()) opener.focus();
  };

  // The first button is one element in every state (its label changes), so the dialog's focus return always finds it. It is not
  // disabled while the dialog stores the avatar: the page is inert under the dialog then, and the dialog's own closing commit is
  // what puts the focus back — a button disabled in it could not take the focus, and the focus would fall to the page's heading.
  // It is disabled while the page's own save is under way (that save leaves the page, dialog and crop with it) and while a removal runs.
  const buttons = (
    <>
      <Btn ref={browseRef} disabled={disabled || (!holding && busy === "remove")} onClick={browse}>
        {holding ? (held ? "换一张" : "选择头像") : "更换头像"}
      </Btn>
      {/* Not "取消": the form around it has its own. */}
      {holding && held && <Btn disabled={disabled} onClick={drop}>不用这张</Btn>}
      {!holding && onRemove && canRemove && <Btn disabled={busy !== null} onClick={remove}>{busy === "remove" ? "移除中…" : "移除头像"}</Btn>}
    </>
  );

  const limits = "支持常见图片格式，不超过 20 MB；选好后可以拖动和缩放。";
  return (
    <div className="avatar-editor" ref={rootRef}>
      {held ? (
        <span className="avatar avatar-preview" style={{ width: 84, height: 84 }}>
          <span className="avatar-img avatar-fallback" style={{ width: 84, height: 84 }}>
            <img src={held.url} alt="新头像预览" />
          </span>
        </span>
      ) : (
        current ?? <Avatar id={id} size={84} />
      )}
      <div className="stack-actions row-actions">
        <input ref={inputRef} type="file" accept={PICK_ACCEPT} hidden aria-label="选择头像图片" onChange={choose} />
        {buttons}
      </div>
      <p className={error ? "field-msg" : "field-hint"}>
        {error || hint || (holding ? `${limits}不选择则使用默认头像。` : limits)}
      </p>
      {/* In the body, not inside a form around this (Enter on the slider would submit it). */}
      {picked &&
        createPortal(
          <AvatarDialog
            key={picked.name + picked.size + picked.lastModified}
            file={picked}
            onCancel={() => setPicked(null)}
            onUnreadable={unreadable}
            onSave={take}
            saveLabel={holding ? "确定" : "保存"}
            savingLabel={holding ? "确定" : "保存中…"}
            returnTo={() => browseRef.current}
          />,
          document.body,
        )}
    </div>
  );
}
