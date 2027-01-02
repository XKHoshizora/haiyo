// Notifications in a browser (shell/webPush.js), as a person meets them: the bar over the chat list, the line in 设置 → 通知, and that one goes
// once it has been read.
import React, { useEffect, useId, useState, useSyncExternalStore } from "react";
import { useStore } from "../data/store.jsx";
import { X } from "../icons.js";
import { pageInFront } from "../inFront.js";
import { barClosed, clearShown, closeBar, turnOffWebPush, turnOnWebPush, watchShown, watchWebPush, webPush } from "../shell/webPush.js";
import { sectionRoot } from "../state/appHistory.js";
import { addressOf } from "../state/location.js";
import { Btn, IconBtn } from "../ui/primitives.jsx";
import { useOneColumn } from "../ui/pointer.js";

export const useWebPush = () => useSyncExternalStore(watchWebPush, webPush);

const SAYS = {
  blocked: "浏览器拦住了提醒。点地址栏旁边的图标，把「通知」改成「允许」。",
  failed: "这个浏览器现在收不到提醒。",
};

/** What stands (`words`, or why it does not work) and the one press there is. The button stays the same one, so the focus does. */
function Line({ as: Tag, className, words, children }) {
  const { state, working } = useWebPush();
  const id = useId();
  return (
    <Tag className={`notify-line ${className}`}>
      <span id={id} role="status">{SAYS[state] ?? words}</span>
      {state !== "blocked" && (
        <Btn small aria-describedby={id} aria-disabled={working} onClick={state === "on" ? turnOffWebPush : turnOnWebPush}>
          {state === "on" ? "关闭" : state === "failed" ? "重试" : "打开"}
        </Btn>
      )}
      {children}
    </Tag>
  );
}

/**
 * 「有新消息时提醒我」 over the chats, until it is on or closed once in this browser. Whether it is there is settled as the list comes on the screen
 * (`shown`): one that is drawn is never pushed down.
 */
export function NotifyBar({ shown }) {
  const { state } = useStore();
  const { state: stands } = useWebPush();
  const drawn = shown && state.loaded && state.order.length > 0;
  const [settled, setSettled] = useState(false);
  const [open, setOpen] = useState(false);
  if (drawn !== settled) {
    setSettled(drawn);
    setOpen(drawn && stands === "ask" && !barClosed());
  }
  if (!open || !["ask", "blocked", "failed"].includes(stands)) return null;
  const close = () => {
    closeBar();
    setOpen(false);
  };
  return (
    <Line as="div" className="notify-bar" words="有新消息时提醒我">
      <IconBtn label="关闭" onClick={close}><X size={16} aria-hidden="true" /></IconBtn>
    </Line>
  );
}

/** This browser's own line in the settings. */
export const NotifySetting = () => <Line as="li" className="rows-setting" words="新消息提醒" />;

/** How far I am done with a chat: I read it, or cleared it, up to there. */
const doneWith = (c) => Math.max(c.readSeq, c.clearedSeq ?? 0);
/**
 * A notification goes once it has been read: one of a message when my read mark in its chat has reached it (read here, or on another device of
 * mine) or I cleared the chat since, or it was recalled and I have the app before me (else the service sends the line that says so, which stays
 * until I am back), any other when what it points to is open before me. (Not when nothing is unread: a request or a group I was put into never
 * counts as that.)
 */
export function ReadNotifications() {
  const { state } = useStore();
  const oneColumn = useOneColumn();
  const { convs, nav, recalls } = state;
  const marks = Object.values(convs).map(doneWith).join();
  const here = [addressOf(nav), ...(oneColumn ? [] : [addressOf(sectionRoot(nav.section))])].map(({ path }) => path).join();
  useEffect(() => {
    const clear = () => {
      const front = pageInFront();
      const open = front ? here.split(",") : [];
      clearShown(({ tag, seq, path }) => (Number.isSafeInteger(seq) ? (tag in convs && doneWith(convs[tag]) >= seq) || (front && recalls?.[tag]?.has(seq)) : open.includes(path)));
    };
    clear();
    const off = watchShown(clear);
    window.addEventListener("focus", clear);
    document.addEventListener("visibilitychange", clear);
    return () => {
      off();
      window.removeEventListener("focus", clear);
      document.removeEventListener("visibilitychange", clear);
    };
  }, [marks, here, recalls]);
  return null;
}
