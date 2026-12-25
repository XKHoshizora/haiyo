// 备注名 on a card (docs/design/2026-12-09-remark-names.md): under the name, a row 「备注名」 that shows mine for them or 「未设置」 and opens a
// one-field editor (保存 / 取消; an empty box removes it); with one set, the card's large name is it (data/remarks.js `shownName`) and
// 「昵称：{their own name}」 goes under it (`RealNameLine`). For anyone whose card I can open and who is not me or one of my own Agents: a
// person, or another person's Agent. Only I ever see it: nothing here is shown to anyone else.
import React, { useState } from "react";
import { remarkName as remarkProblem } from "../auth/validation.js";
import { friendErrorText } from "../data/errorTexts.js";
import { ME } from "../data/identities.js";
import { REMARK_LABEL, REMARK_MAX, REMARK_UNSET, realNameLine, remarkOf } from "../data/remarks.js";
import { useStore } from "../data/store.jsx";
import { ChevronRight } from "../icons.js";
import { isMyAgent, ownNameOf, remarkFor } from "../state/selectors.js";
import { Btn, Field, Modal, focusInvalid } from "../ui/primitives.jsx";
import { useAction } from "./useAction.js";

/** Whether I may give `id` a 备注名: someone else — a person, or another person's Agent — never me nor one of my own Agents. */
export const remarkable = (state, id) => typeof id === "string" && id !== ME && id !== state.account?.id && !isMyAgent(state, id);

/**
 * Mine for `id` and their own name, as this page knows them (`remarkFor`, `ownNameOf`); `profile`: the card or row the service answered (a
 * search's, a share link's), when it holds them nowhere.
 */
function useNames(id, profile) {
  const { state } = useStore();
  const p = { ...profile, id };
  return { remark: remarkFor(state, p), own: ownNameOf(state, p) };
}

/** 「昵称：{their own name}」 under a card's large name while it is my 备注名 for them; nothing otherwise. */
export function RealNameLine({ id, profile = null, className = "muted" }) {
  const { state } = useStore();
  const { remark, own } = useNames(id, profile);
  if (!remarkable(state, id) || !remark || !own) return null;
  return <p className={`${className} remark-real`}>{realNameLine(own)}</p>;
}

/**
 * The row 「备注名」 and its editor, for `id` (a principal id as the page holds it); `profile`: the service's answer in hand when the page
 * does not hold them. Nothing for me or one of my own Agents.
 */
export function RemarkRow({ id, profile = null }) {
  const { state } = useStore();
  const [editing, setEditing] = useState(false);
  const { remark, own } = useNames(id, profile);
  if (!remarkable(state, id)) return null;
  return (
    <>
      <ul className="remark-rows">
        <li>
          <button type="button" className="row slim" onClick={() => setEditing(true)}>
            <span className="row-body">
              <span className="row-name">{REMARK_LABEL}</span>
              <span className="row-preview">{remark ?? REMARK_UNSET}</span>
            </span>
            <ChevronRight className="row-chevron" size={18} aria-hidden="true" />
          </button>
        </li>
      </ul>
      {editing && <RemarkEditor id={id} current={remark} own={own} onClose={() => setEditing(false)} />}
    </>
  );
}

/** The one field: up to `REMARK_MAX` characters, 保存 / 取消; saving an empty box removes it (their own name shows again). */
function RemarkEditor({ id, current, own, onClose }) {
  const { actions, dispatch } = useStore();
  const { busy, run } = useAction();
  const [value, setValue] = useState(current ?? "");
  const [error, setError] = useState("");
  const save = async (event) => {
    event.preventDefault();
    if (busy !== null) return;
    const problem = remarkProblem(value);
    setError(problem);
    if (problem) {
      focusInvalid();
      return;
    }
    const res = await run("remark", () => actions.setRemark(id, value.trim()), (e) => friendErrorText("remark", e));
    if (!res.ok) return;
    dispatch({ type: "toast", text: remarkOf(res.value) ? "备注名已保存" : "备注名已清除" });
    onClose();
  };
  const hint = own ? `只有你自己看得到，最多 ${REMARK_MAX} 个字。清空后显示对方的昵称「${own}」。` : `只有你自己看得到，最多 ${REMARK_MAX} 个字。清空后显示对方的昵称。`;
  return (
    <Modal
      title={`设置${REMARK_LABEL}`}
      onClose={onClose}
      footer={
        <>
          <Btn onClick={onClose}>取消</Btn>
          <Btn variant="primary" type="submit" form="remark-form" disabled={busy !== null}>
            {busy !== null ? "保存中…" : "保存"}
          </Btn>
        </>
      }
    >
      <form id="remark-form" onSubmit={save} noValidate>
        <Field label={REMARK_LABEL} hint={hint} error={error}>
          <input value={value} onChange={(e) => setValue(e.target.value)} autoComplete="off" placeholder={own || undefined} data-autofocus />
        </Field>
      </form>
    </Modal>
  );
}
