// How I sign in, in 我的资料 (docs/design/2027-01-02-email-change-and-signed-in-devices.md): 更换, of the address I sign in with, and
// 登录的设备, where I am signed in.
import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import { PRODUCT_NAME } from "../brand.js";
import { email as emailProblem } from "../auth/validation.js";
import { useStore } from "../data/store.jsx";
import { formatDay } from "../data/viewmodel.js";
import { lost, restoreFocus } from "../ui/focusRules.js";
import { Btn, Field, Modal, focusInvalid } from "../ui/primitives.jsx";
import { ReadFailure } from "./ReadFailure.jsx";
import { refusalText, settled, useAction, useNow } from "./useAction.js";

/** 更换, beside my e-mail. */
export function ChangeEmail() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Btn small variant="text" aria-label="更换邮箱" onClick={() => setOpen(true)}>更换</Btn>
      {open && <ChangeEmailDialog onClose={() => setOpen(false)} />}
    </>
  );
}

/** The refusals of the first step that stand under a box of it, whichever step is shown when they come (重新发送 asks again from the second). */
const FIRST_STEP = { wrong_password: "password", same_email: "email", invalid_request: "email" };

/**
 * The new address and my password, then the six digits of the mail that went there. Whether somebody has the address already is not said
 * here, for the service does not say it: the mail it sends there instead does, to whoever reads that mailbox.
 */
function ChangeEmailDialog({ onClose }) {
  const { dispatch, actions } = useStore();
  const { busy, run } = useAction();
  const formId = useId();
  const form = useRef(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  /** The address the digits went to: the second step. Null in the first. */
  const [sentTo, setSentTo] = useState(null);
  const [code, setCode] = useState("");
  /** What was refused (`text`), and the box it stands under (`at`). */
  const [wrong, setWrong] = useState({});
  useEffect(() => form.current.querySelector("input").focus(), [sentTo]);

  const close = () => busy === null && onClose();
  const say = (at, text) => {
    setWrong({ at, text });
    focusInvalid(form.current);
  };
  /** `last`: the step's last box, for what is about none of them. */
  const refused = (res, last) => {
    if (res.error?.code === "busy_here") return;
    const at = FIRST_STEP[res.error?.error?.code];
    if (at) setSentTo(null);
    say(at ?? last, refusalText(res.error));
  };
  const send = async () => {
    const to = email.trim();
    const problem = emailProblem(to);
    if (problem) return say("email", problem);
    const res = await run("send", () => settled(actions.askEmailChange(to, password)), () => "");
    if (!res.ok) return refused(res, sentTo === null ? "password" : "code");
    setWrong({});
    setCode("");
    setSentTo(to);
    // (The mail that could not go, this address having had its share for the hour, leaves the one before it good: 「最近收到」 is true of both.)
    if (sentTo !== null) dispatch({ type: "toast", text: "已重新发送，请填最近收到的那封信里的数字" });
  };
  const confirm = async () => {
    const res = await run("confirm", () => settled(actions.confirmEmailChange(code)), () => "");
    if (!res.ok) return refused(res, "code");
    dispatch({ type: "toast", text: "登录邮箱已更换" });
    onClose();
  };
  const ready = sentTo === null ? email.trim() !== "" && password !== "" : code.length === 6;
  const submit = (event) => {
    event.preventDefault();
    if (busy === null && ready) void (sentTo === null ? send() : confirm());
  };
  const errorAt = (at) => (wrong.at === at ? wrong.text : undefined);
  const typed = (set) => (event) => {
    set(event.target.value);
    setWrong({});
  };

  return (
    <Modal
      title="更换邮箱"
      onClose={close}
      locked={busy !== null}
      footer={
        <>
          <Btn onClick={close} disabled={busy !== null}>取消</Btn>
          <Btn variant="primary" type="submit" form={formId} disabled={busy !== null || !ready}>
            {sentTo === null ? (busy !== null ? "正在发送…" : "发送验证码") : busy === "confirm" ? "正在更换…" : "更换"}
          </Btn>
        </>
      }
    >
      <form id={formId} ref={form} onSubmit={submit} noValidate>
        {sentTo === null ? (
          <>
            <Field label="新邮箱" error={errorAt("email")}>
              <input type="email" autoComplete="email" inputMode="email" autoCapitalize="none" spellCheck={false} value={email} onChange={typed(setEmail)} />
            </Field>
            <Field label="当前密码" error={errorAt("password")} hint="确认是你本人。">
              <input type="password" autoComplete="current-password" value={password} onChange={typed(setPassword)} />
            </Field>
          </>
        ) : (
          <>
            <p>我们给 <strong>{sentTo}</strong> 寄了一封信，把信里的 6 位数字填在这里，10 分钟内有效。没收到？先看看垃圾邮件。</p>
            <Field label="验证码" error={errorAt("code")}>
              <input autoComplete="one-time-code" inputMode="numeric" value={code} onChange={typed((value) => setCode(value.replace(/\D/g, "").slice(0, 6)))} />
            </Field>
            <div className="stack-actions row-actions">
              <Btn small onClick={send} disabled={busy !== null}>{busy === "send" ? "正在发送…" : "重新发送"}</Btn>
              <Btn
                small
                disabled={busy !== null}
                onClick={() => {
                  setWrong({});
                  setSentTo(null);
                }}
              >
                换个邮箱
              </Btn>
            </div>
          </>
        )}
      </form>
    </Modal>
  );
}

const SYSTEMS = { iphone: "iPhone", ipad: "iPad", android: "安卓设备", windows: "Windows 电脑", mac: "Mac 电脑", linux: "Linux 电脑" };
const BROWSERS = { chrome: "Chrome", edge: "Edge", firefox: "Firefox", safari: "Safari" };
/** 「Windows 电脑 · Chrome」, 「iPhone · Haiyo 应用」; 「其他设备」 for a system the service does not know. */
const deviceName = ({ system, browser, app }) => [SYSTEMS[system] ?? "其他设备", app ? `${PRODUCT_NAME} 应用` : BROWSERS[browser]].filter(Boolean).join(" · ");
/** (A day, never an hour: the service notes the last use once a day.) */
const lastUse = (device, now) => (device.current ? "这台设备" : device.inUse ? "正在使用" : `${formatDay(Date.parse(device.lastUsedAt), now)}用过`);

/** More devices than this are folded: browsers that forgot me add up, and the ones in use and used last stand first. */
const FOLDED_DEVICES = 5;

/** 登录的设备: where I am signed in, this one first, each of the others with its 退出. Not asked about: whoever pressed the wrong one signs in again. */
export function SignedInDevices() {
  const { dispatch, actions } = useStore();
  const { busy, run } = useAction();
  const now = useNow();
  const titleId = useId();
  /** The list; null until it is read, false where it could not be. */
  const [devices, setDevices] = useState(null);
  const [all, setAll] = useState(false);
  // (One more than that is no reason to fold: the button would take its place.)
  const shown = devices && (all || devices.length <= FOLDED_DEVICES + 1 ? devices : devices.slice(0, FOLDED_DEVICES));
  const read = useCallback(async () => {
    const res = await actions.loadDevices();
    setDevices(res.ok ? res.value : false);
  }, [actions]);
  useEffect(() => void read(), [read]);

  const section = useRef(null);
  /** The button last pressed, and which 退出 it is (查看全部: the first it brings). Once its work is over the focus is on it, or where it was: on the next 退出, else the last, else the heading. */
  const pressed = useRef(null);
  useEffect(() => {
    if (pressed.current === null || busy !== null) return;
    const { button, at } = pressed.current;
    pressed.current = null;
    const left = section.current.querySelectorAll(".member-actions button");
    if (lost()) restoreFocus({ candidates: [button, left[Math.min(at, left.length - 1)]], anchors: [section.current] });
  });
  const end = async (button, at, call, stays, done) => {
    pressed.current = { button, at };
    const work = async () => {
      const res = await call();
      // (One that is not signed in any more is what was asked for.)
      if (!res.ok && res.error?.code !== "not_found") throw res;
      setDevices((all) => all.filter(stays));
    };
    const res = await run("end", work, refusalText);
    if (res.ok) dispatch({ type: "toast", text: done });
  };

  return (
    <section ref={section} aria-labelledby={titleId}>
      <h3 id={titleId}>登录的设备</h3>
      {devices === null && <p className="muted" role="status">正在读取…</p>}
      {devices === false && <ReadFailure retry={read}>暂时读不到你在哪些设备上登录。</ReadFailure>}
      {devices && (
        <ul className="member-rows people-rows" aria-labelledby={titleId}>
          {shown.map((device, i) => {
            const name = deviceName(device);
            return (
              <li key={device.id}>
                <div className="member-body">
                  <strong>{name}</strong>
                  <p className="muted" id={`${titleId}-${i}`}>{lastUse(device, now)}</p>
                </div>
                {!device.current && (
                  <div className="member-actions">
                    <Btn
                      small
                      aria-label={`退出 ${name}`}
                      aria-describedby={`${titleId}-${i}`}
                      disabled={busy !== null}
                      onClick={(e) => end(e.currentTarget, i - 1, () => actions.endDevice(device.id), (d) => d.id !== device.id, `${name} 已退出登录`)}
                    >
                      退出
                    </Btn>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {devices && devices.length > 1 && (
        <div className="stack-actions">
          {shown.length < devices.length && (
            <Btn
              small
              disabled={busy !== null}
              onClick={(e) => {
                pressed.current = { button: e.currentTarget, at: shown.length - 1 };
                setAll(true);
              }}
            >
              查看全部 {devices.length} 台设备
            </Btn>
          )}
          <Btn disabled={busy !== null} onClick={(e) => end(e.currentTarget, 0, actions.endOtherDevices, (d) => d.current, "其他设备都已退出登录")}>退出其他所有设备</Btn>
        </div>
      )}
    </section>
  );
}
