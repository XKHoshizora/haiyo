// 群公告 in the web: the bar at the top of the chat until I have seen it, what the group's page says of it, and the dialog its creator writes it
// in. The service keeps the words in the message it was published in (conversations/notice.ts); the chat's entry carries them (`conv.notice`).
import React, { useState } from "react";
import { hasVisibleText, messageText } from "../auth/validation.js";
import { groupErrorText } from "../data/errorTexts.js";
import { useStore } from "../data/store.jsx";
import { formatMessageAt } from "../data/viewmodel.js";
import { X } from "../icons.js";
import { speaksToAll } from "../state/social.js";
import { MentionText } from "../ui/MentionText.jsx";
import { Btn, Field, IconBtn, Modal } from "../ui/primitives.jsx";
import { useAction } from "./useAction.js";

/** The service's limit for a notice, in characters after trimming (messages/notice.ts). */
export const NOTICE_MAX = 500;

function NoticeWords({ notice }) {
  return (
    <>
      <p className="notice-words"><MentionText text={notice.text} links /></p>
      <p className="muted">{formatMessageAt(Date.parse(notice.at), Date.now())} 发布</p>
    </>
  );
}

/** Over the messages until I open or close it. Opened, the whole of it: whoever joined later has not the message it was published in. */
export function NoticeBar({ conv }) {
  const { actions } = useStore();
  const [open, setOpen] = useState(null);
  const notice = conv.notice && !conv.notice.seen ? conv.notice : null;
  // (Not kept: the bar is there again.)
  const see = ({ seq }) => void actions.seeNotice(conv.id, seq).catch(() => {});
  // Seen once it is closed, not when it opens: what opened the dialog would be gone under it, and the keyboard's place with it.
  const close = () => {
    setOpen(null);
    see(open);
  };
  return (
    <>
      {notice && (
        <div className="group-notice" role="note" aria-label="群公告">
          <button type="button" className="group-notice-open" onClick={() => setOpen(notice)}>
            <strong>群公告</strong>
            <span>{notice.text}</span>
          </button>
          <IconBtn label="收起群公告" onClick={() => see(notice)}><X size={16} /></IconBtn>
        </div>
      )}
      {open && (
        <Modal title="群公告" onClose={close} footer={<Btn variant="primary" data-autofocus onClick={close}>知道了</Btn>}>
          <NoticeWords notice={open} />
        </Modal>
      )}
    </>
  );
}

/** Written here, it goes out as a message to everybody. `words`, `onWords`: what is written, kept by the page while the dialog is shut. */
function NoticeModal({ conv, words, onWords, onClose }) {
  const { dispatch, actions } = useStore();
  const { busy, run } = useAction();
  const now = conv.notice?.text ?? "";
  const text = messageText(words ?? now);
  const length = [...text].length;
  const over = length > NOTICE_MAX;
  const held = !hasVisibleText(text) ? "先写公告" : text === now ? "公告没有变化" : over ? "公告太长" : null;
  const done = (said) => {
    dispatch({ type: "toast", text: said });
    onWords(null);
    onClose();
  };
  const publish = async (event) => {
    event.preventDefault();
    if (busy !== null || held) return;
    const res = await run("publish", () => actions.publishNotice(conv.id, text), (e) => groupErrorText("notice", e));
    if (res.ok) done("群公告已发布");
  };
  const clear = async () => {
    const res = await run("clear", () => actions.takeDownNotice(conv.id), (e) => groupErrorText("notice", e));
    if (res.ok) done("群公告已撤下");
  };
  return (
    <Modal title={conv.notice ? "修改群公告" : "发布群公告"} onClose={onClose} locked={busy !== null} footer={
      <>
        {conv.notice && <Btn className="foot-first" disabled={busy !== null} onClick={clear}>{busy === "clear" ? "撤下中…" : "撤下公告"}</Btn>}
        <Btn disabled={busy !== null} onClick={onClose}>取消</Btn>
        <Btn variant="primary" type="submit" form="group-notice-form" disabled={busy !== null || held !== null} reason={held ?? undefined}>{busy === "publish" ? "发布中…" : "发布"}</Btn>
      </>
    }>
      <form id="group-notice-form" onSubmit={publish} noValidate>
        <Field label="公告内容" hint="会用「@所有人」发到群里，大家都会收到提醒。以后进群的人也能看到。" error={over ? `最多 ${NOTICE_MAX} 个字，现在有 ${length} 个。` : ""}>
          <textarea data-autofocus rows={6} value={words ?? now} onChange={(e) => onWords(e.target.value)} disabled={busy !== null} />
        </Field>
      </form>
    </Modal>
  );
}

/** On the group's page: what it says, for everybody; for its creator also the way to write one. */
export function GroupNotice({ conv }) {
  const { state } = useStore();
  const [writing, setWriting] = useState(false);
  const [words, setWords] = useState(null);
  const may = speaksToAll(state, conv);
  if (!conv.notice && !may) return null;
  return (
    <>
      <h3>群公告</h3>
      {conv.notice && <NoticeWords notice={conv.notice} />}
      {may && <div className="stack-actions"><Btn onClick={() => setWriting(true)}>{conv.notice ? "修改群公告" : "发布群公告"}</Btn></div>}
      {writing && may && <NoticeModal conv={conv} words={words} onWords={setWords} onClose={() => setWriting(false)} />}
    </>
  );
}
