import { pushRegistration, retryPush, watchRegistration } from "../shell/push.js";
import React, { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { PRODUCT_NAME } from "../brand.js";
import { ReadFailure } from "./ReadFailure.jsx";
import { MyQrButton } from "./MyQrCard.jsx";
import { inShell } from "../shell/bridge.js";
import { usePushPermission } from "../shell/useShell.js";
import { SETTINGS_PAGE_NAMES } from "../state/pageTitle.js";
import { useUp } from "../state/appHistory.js";
import { useStore } from "../data/store.jsx";
import { ME } from "../data/identities.js";
import { BLOCK_MEANS } from "../data/blockCopy.js";
import { dayText, profileErrorText } from "../data/errorTexts.js";
import { displayName as displayNameProblem, handle as handleProblem } from "../auth/validation.js";
import { entity, hasUnsent, nameOf } from "../state/selectors.js";
import { Avatar, Btn, Field, KV, Modal, Reason, Switch, Tag } from "../ui/primitives.jsx";
import { ListHeader } from "./ChatList.jsx";
import { NotifySetting, useWebPush } from "./BrowserNotifications.jsx";
import { BlockModal } from "./BlockModal.jsx";
import { AvatarEditor } from "./AvatarEditor.jsx";
import { ChangeEmail, SignedInDevices } from "./SignInSettings.jsx";
import { ProvidersPage } from "./Providers.jsx";
import { UsagePage } from "./Usage.jsx";
import { OthersUsePage } from "./OthersUse.jsx";
import { AppearanceSetting } from "./AppearanceSetting.jsx";
import { TextSizeSetting } from "./TextSizeSetting.jsx";
import { ChevronLeft, ChevronRight } from "../icons.js";
import { useOneColumn } from "../ui/pointer.js";
import { undoDeletionText } from "../auth/deletion.js";
import { useSession } from "../auth/AuthRoot.jsx";
import { useSignOut } from "../auth/useSignOut.jsx";
import { navigate } from "../auth/router.js";
import { MemoryRoom, useMemoryRoom } from "./MemoryRoom.jsx";
import { MEMORY_LANGUAGES, languageName } from "../data/memoryLanguages.js";
import { PROVIDERS_PAGE, choiceList, modelKey, pickerGroups, useModelSources } from "./ModelPicker.jsx";
import { ModelSelect, rowDescription } from "./ModelSelect.jsx";
import { Select } from "../ui/Select.jsx";
import { refusalText, settled, useAction, useRowWrite } from "./useAction.js";
import { copyAction, save } from "./messageActions.js";
import { MY_DATA_URL } from "../api/routes.js";
import { LEGAL_DOCS, LEGAL_LINK_NAMES, LEGAL_PATHS } from "../legal/docs.js";

/** The rows under 关于: each public page and what it is about. */
const LEGAL_ROWS = [
  ["terms", "使用规则、18 岁以上"],
  ["privacy", "保存什么、交给谁、保存多久"],
  ["contact", "support@haiyo.org、举报"],
];

/** 退出登录 of the profile page, and of the 设置 list where it stands alone (auth/useSignOut.jsx); null outside the sign-in gate. */
function useMySignOut() {
  const { state } = useStore();
  const session = useSession();
  // (Before the first sync of a page loaded again, the page does not hold what I had not sent: what was kept of it says so.)
  const question = useSignOut({ signOut: () => session.signOut(), unsent: () => hasUnsent(state) || session.unsentKept() });
  return session && question;
}

/** A settings entry: a row of the list's own style, its chevron saying that it opens. With `href` it is a link to a public page, in a new tab. */
/** One entry of the list; `current`: its page is the one open beside the list. */
function SettingsRow({ name, note, onOpen, href, current = false }) {
  const body = (
    <>
      <span className="row-body">
        <span className="row-name">{name}</span>
        <span className="row-preview row-note">{note}</span>
      </span>
      <ChevronRight className="row-chevron" size={18} aria-hidden="true" />
    </>
  );
  return (
    <li>
      {href ? (
        <a className="row slim" href={href} target="_blank" rel="noopener">{body}</a>
      ) : (
        <button type="button" className={`row slim${current ? " active" : ""}`} aria-current={current ? "page" : undefined} onClick={onOpen}>{body}</button>
      )}
    </li>
  );
}

/** 通知里显示什么: each option says what the notification shows (the service's `notificationDetail`; the default `full`). */
export const NOTIFICATION_QUESTION = "通知里显示什么";
export const NOTIFICATION_OPTIONS = [
  ["full", "谁发的，和消息内容"],
  ["sender", "只显示是谁发的"],
  ["none", "只提示有新消息"],
];

/**
 * Under 通知, where this device is notified: one question, three answers, saved at once (a row that saves itself, as the memory settings are: the
 * account's own, `PATCH /api/me` on a choice; nothing is toasted, a refusal is said under it and the choice stays as the service holds
 * it). The service reads it at the next push, on every phone and browser of the account.
 *
 * What the page shows is what the account has (NOTIF fix round 1, G): `GET /api/me` is read when the list is opened, and again whenever
 * the app learns the account anew — the sync's `me` (`state.account`, data/model.js `applySync`), replaced by every full sync, which
 * the data layer runs on each (re)connection (data/sync.js `connect`), so also when the app comes back to the front. And choosing the
 * answer already checked saves it again, so a page that was stale can always be made true.
 */
function NotificationSetting() {
  const { state, actions } = useStore();
  const id = useId();
  const [detail, setDetail] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const { pending, error, write } = useRowWrite();
  // A read that began before a save is not shown over it.
  const saves = useRef(0);
  const account = state.account;
  useEffect(() => {
    let alive = true;
    const at = saves.current;
    actions.loadNotificationDetail().then((res) => {
      if (!alive || saves.current !== at) return;
      setDetail((shown) => (res.ok ? res.value : shown === null || shown === "" ? "" : shown));
    });
    return () => {
      alive = false;
    };
  }, [actions, attempt, account]);
  const choose = async (value) => {
    saves.current += 1;
    if (await write(() => actions.setNotificationDetail(value))) setDetail(value);
  };
  const unread = detail === null || detail === "";
  return (
    <li className="rows-setting">
      <fieldset className="checks notification-detail" role="radiogroup" aria-labelledby={`${id}-q`} aria-describedby={error ? `${id}-error` : undefined} disabled={unread || pending}>
        <legend id={`${id}-q`}>{NOTIFICATION_QUESTION}</legend>
        {NOTIFICATION_OPTIONS.map(([value, label]) => (
          <label key={value}>
            {/* (A click on the answer already checked fires no change: it is saved again from its click.) */}
            <input
              type="radio"
              name={`${id}-detail`}
              value={value}
              checked={detail === value}
              onChange={() => choose(value)}
              onClick={() => {
                if (detail === value) choose(value);
              }}
            />
            <span>{label}</span>
          </label>
        ))}
      </fieldset>
      {detail === null && <p className="field-hint">正在读取…</p>}
      {detail === "" && (
        <Reason>
          没能读取这项设置，请重试。 <Btn small onClick={() => { setDetail(null); setAttempt((n) => n + 1); }}>重试</Btn>
        </Reason>
      )}
      {error && <p id={`${id}-error`} className="field-msg" role="alert">{error}</p>}
    </li>
  );
}

export function SettingsList() {
  const { state, dispatch } = useStore();
  const oneColumn = useOneColumn();
  const signOut = useMySignOut();
  const self = entity(state, ME) || { name: "", handle: "" };
  const myName = state.account?.displayName ?? "";
  const open = (patch) => dispatch({ type: "nav", patch: { pane: "main", ...patch } });
  // (In one column the list stands alone: no page is open beside it, so none is marked.)
  const page = (key, note) => (
    <SettingsRow name={SETTINGS_PAGE_NAMES[key]} note={note} current={!oneColumn && state.nav.settingsPage === key} onOpen={() => open({ settingsPage: key })} />
  );
  // When the system's notifications are off for the app: one quiet line, no banner, no question.
  const notificationsOff = usePushPermission() === "denied";
  const registration = useSyncExternalStore(watchRegistration, pushRegistration);
  const { state: browser } = useWebPush();
  return (
    <>
      <ListHeader title="设置" />
      {/* (My own face and name are what one presses to change them: the same page as the first row.) */}
      <button type="button" className="row settings-me" aria-label={`${SETTINGS_PAGE_NAMES.profile}：${myName} ${self.handle}`} onClick={() => open({ settingsPage: "profile" })}>
        <Avatar id={ME} size={56} />
        <span className="row-body">
          <strong>{myName}</strong>
          <span className="muted">{self.handle}</span>
        </span>
        <ChevronRight className="row-chevron" size={18} aria-hidden="true" />
      </button>
      <ul className="rows">
        {page("profile", "昵称、头像与账号")}
        {page("providers", "你自己的模型服务账号与密钥")}
        {page("usage", "今日免费额度、余额与最近用量")}
        {page("others", "别人每天最多用多少，今天用了多少")}
        {page("memory", "记住的关于你的事，可以在这里整理")}
        {page("blocks", "你拉黑的人和 Agent，可在这里解除")}
        {LEGAL_DOCS.includes("help") && <SettingsRow name={LEGAL_LINK_NAMES.help} note="难受的时候，可以打电话找人说说话" href={LEGAL_PATHS.help} />}
        {/* (The app and a browser that can: one that cannot is asked nothing.) */}
        {browser !== "unsupported" && (
          <>
            <li className="rows-label">通知</li>
            <NotifySetting />
            {browser === "on" && <NotificationSetting />}
          </>
        )}
        {inShell() && (
          <>
            <li className="rows-label">通知</li>
            {notificationsOff && <li className="rows-note">通知已关闭。想收到新消息提醒，请在系统设置里找到 {PRODUCT_NAME}，打开通知。</li>}
            {!notificationsOff && registration === "failed" && (
              <li className="rows-note"><ReadFailure retry={retryPush}>新消息提醒没能开启。</ReadFailure></li>
            )}
            <NotificationSetting />
          </>
        )}
        <AppearanceSetting />
        <TextSizeSetting />
        {/* (In one column no profile page is open beside this list: the way out of the account is here.) */}
        {oneColumn && signOut && (
          <li>
            <button type="button" className="row slim danger-row" onClick={signOut.ask}>
              <span className="row-body">
                <span className="row-name">退出登录</span>
              </span>
            </button>
            {signOut.dialog}
          </li>
        )}
        {/* The public pages (src/legal/), in a new tab: the app stays where it was. */}
        <li className="rows-label">关于</li>
        {LEGAL_ROWS.map(([doc, preview]) => (
          <SettingsRow key={doc} name={LEGAL_LINK_NAMES[doc]} note={preview} href={LEGAL_PATHS[doc]} />
        ))}
      </ul>
    </>
  );
}

function BackButton() {
  const up = useUp();
  return (
    <button type="button" className="back only-mobile" onClick={up}>
      <ChevronLeft size={20} aria-hidden="true" /> 返回
    </button>
  );
}

function NameForm({ account }) {
  const { dispatch, actions } = useStore();
  const { busy, run } = useAction();
  const [name, setName] = useState(account.displayName);
  const [error, setError] = useState("");
  useEffect(() => setName(account.displayName), [account.displayName]);
  const unchanged = name.trim() === account.displayName;

  const submit = async (event) => {
    event.preventDefault();
    if (busy !== null || unchanged) return;
    const problem = displayNameProblem(name);
    setError(problem);
    if (problem) return;
    const res = await run("name", () => actions.updateDisplayName(name.trim()), (e) => profileErrorText("name", e));
    if (res.ok) dispatch({ type: "toast", text: "昵称已更新" });
  };

  return (
    <form onSubmit={submit}>
      <Field label="昵称" error={error} hint="1–40 个字，只能一行。">
        <input value={name} data-saved={account.displayName} onChange={(e) => setName(e.target.value)} autoComplete="off" />
      </Field>
      <Btn type="submit" variant="primary" disabled={busy !== null || unchanged}>
        {busy === "name" ? "保存中…" : "保存"}
      </Btn>
    </form>
  );
}

/**
 * My account name (账号名), changed once a year (`PATCH /api/me {handle}`, Task N): my Agents' full handles follow it. `availableAt`: when it
 * may change again, as the page read it (`setAvailableAt` where a refusal says it); it is read again after a change (`reload`). While the
 * service says a date the box is locked and the date is shown. Unread or unreadable: no date, and the service decides.
 * Refusals (`这个名字已经有人用了`, the year not up) are shown under the box, never toasted.
 */
function HandleForm({ account, availableAt, setAvailableAt, reload }) {
  const { dispatch, actions } = useStore();
  const { busy, run } = useAction();
  const [handle, setHandle] = useState(account.handle);
  const [error, setError] = useState("");
  useEffect(() => setHandle(account.handle), [account.handle]);
  const day = availableAt === null ? null : dayText(availableAt);
  const waiting = day !== null;
  const unchanged = handle === account.handle;

  const submit = async (event) => {
    event.preventDefault();
    if (busy !== null || unchanged || waiting) return;
    const problem = handleProblem(handle);
    setError(problem);
    if (problem) return;
    const res = await run("handle", () => settled(actions.changeHandle(handle)), () => "");
    if (!res.ok) {
      if (res.error?.code === "busy_here") return;
      setError(refusalText(res.error));
      // Too soon: the date the service says locks the box, as a read of it would.
      if (res.error?.error?.code === "handle_change_too_soon" && dayText(res.error.error.availableAt)) setAvailableAt(res.error.error.availableAt);
      return;
    }
    dispatch({ type: "toast", text: "账号名已更新" });
    await reload();
  };

  return (
    <form onSubmit={submit}>
      <Field label="账号名" error={error} hint={waiting ? `一年可以改一次，${day}起可以再改` : "3 到 24 位小写字母、数字或下划线。一年可以改一次。"}>
        <input
          value={handle}
          data-saved={account.handle}
          disabled={waiting}
          onChange={(e) => {
            setHandle(e.target.value);
            setError("");
          }}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
        />
      </Field>
      <Btn type="submit" variant="primary" disabled={busy !== null || unchanged || waiting}>
        {busy === "handle" ? "保存中…" : "修改账号名"}
      </Btn>
    </form>
  );
}

/**
 * 删除账号 (accounts/deletion.ts; the owner's rulings of 2026-12-16, after WeChat's 注销): what goes and what stays, including work that ends immediately,
 * before anything is asked. AuthRoot shows the receipt after the service signs out every device.
 */
export const DELETE_LINES = [
  "你的账号、Agent、记忆和保险箱、点数、模型服务的密钥、形象，以及只有你能看到的聊天、图片和文件，都会被删除。",
  "你在群里和别人聊天时说过的话会留下，别人仍能看到，名字显示为“已注销用户”。",
  "提交后，所有设备立刻退出登录；别人搜不到你，也不能再给你发消息或叫你的 Agent。",
  "未完成的托办和回复都会立即停止。",
  `${undoDeletionText()}14 天后彻底删除，不能恢复。`,
];

function DeleteAccount() {
  const session = useSession();
  const { busy, run } = useAction();
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const submit = async (event) => {
    event?.preventDefault();
    if (busy !== null || !password) return;
    setError("");
    const res = await run("delete", () => settled(session.deleteAccount(password)), () => "");
    if (!res.ok && res.error?.code !== "busy_here") setError(refusalText(res.error));
  };
  return (
    <>
      <Btn variant="danger" onClick={() => setOpen(true)}>删除账号</Btn>
      {open && (
        <Modal
          title="删除账号"
          onClose={() => busy === null && setOpen(false)}
          locked={busy !== null}
          footer={
            <>
              <Btn onClick={() => setOpen(false)} disabled={busy !== null}>取消</Btn>
              <Btn variant="danger" onClick={submit} disabled={busy !== null || !password}>{busy !== null ? "提交中…" : "删除账号"}</Btn>
            </>
          }
        >
          <ul className="plain-list">
            {DELETE_LINES.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          <form onSubmit={submit}>
            <Field label="密码" error={error} hint="确认是你本人。">
              <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
            </Field>
          </form>
        </Modal>
      )}
    </>
  );
}

/**
 * 下载我的数据 (docs/design/2026-12-24-my-data.md): one tap, and the browser saves one file. The service is asked first whether it may start,
 * for a refusal of the file itself would only be a download that failed.
 */
function DownloadMyData() {
  const { dispatch, actions } = useStore();
  const { busy, run } = useAction();
  const start = async () => {
    const res = await run("data", () => settled(actions.mayDownloadMyData()), refusalText);
    if (!res.ok) return;
    save(MY_DATA_URL, "");
    dispatch({ type: "toast", text: "开始下载了，聊天多的话要等一会儿" });
  };
  return (
    <div className="stack-actions row-actions">
      <Btn onClick={start} disabled={busy !== null}>{busy !== null ? "准备中…" : "下载我的数据"}</Btn>
      <p className="muted">你的资料、记忆和聊天都在一个文件里，解开后不联网也能看。图片和文件只列名字，已经退出的群不在里面。</p>
    </div>
  );
}

function ProfilePage() {
  const { state, dispatch, actions } = useStore();
  const signOut = useMySignOut();
  // (Before the first load there is no account yet: the page shows what the people table knows.)
  const self = entity(state, ME);
  const account = state.account ?? { displayName: self?.displayName ?? "", handle: String(self?.handle ?? "").replace(/^@/, ""), email: "" };
  /** What the service says of my account as the page opens (data/actions.js `loadProfile`). */
  const [told, setTold] = useState({ handleAt: null, emailChangeable: false });
  const read = useCallback(async () => {
    const res = await actions.loadProfile();
    if (res.ok) setTold(res.value);
  }, [actions]);
  useEffect(() => void read(), [read]);
  return (
    <section className="page" aria-label="设置">
      <BackButton />
      <header className="profile-head">
        <div>
          <h2>我的资料</h2>
          <p className="muted">
            {account.displayName} @{account.handle}{" "}
            {/* (What a friend types to add me; not known before the first load.) */}
            {state.account?.handle && <Btn small variant="text" aria-label="复制账号名" onClick={copyAction(dispatch, state.account.handle).run}>复制</Btn>}
            <MyQrButton small variant="text" />
          </p>
        </div>
      </header>
      <div className="page-body">
        <h3>头像</h3>
        <AvatarEditor upload={actions.uploadAvatar} errorText={(e) => profileErrorText("avatar", e)} />
        <NameForm account={account} />
        <HandleForm account={account} availableAt={told.handleAt} setAvailableAt={(handleAt) => setTold((was) => ({ ...was, handleAt }))} reload={read} />
        <h3>账号</h3>
        <KV rows={[["邮箱", <>{account.email ?? ""}{told.emailChangeable && <> <ChangeEmail /></>}</>]]} />
        {signOut && (
          <div className="stack-actions row-actions">
            <Btn onClick={() => navigate("/forgot")}>修改密码</Btn>
          </div>
        )}
        <DownloadMyData />
        {signOut && (
          <div className="stack-actions row-actions">
            <Btn variant="danger" onClick={signOut.ask}>退出登录</Btn>
            {signOut.dialog}
            <DeleteAccount />
          </div>
        )}
        <SignedInDevices />
      </div>
    </section>
  );
}

/** The people I blocked, each with a way to lift it (confirmed first, as everywhere). */
function BlockedPage() {
  const { state } = useStore();
  const [target, setTarget] = useState(null);
  const mine = state.blocks.filter((b) => b.by === ME);
  return (
    <section className="page" aria-label="拉黑">
      <BackButton />
      <header className="profile-head">
        <div>

          <h2>拉黑</h2>
          <p className="muted">{BLOCK_MEANS}</p>
        </div>
      </header>
      <div className="page-body">
        {mine.length === 0 ? (
          <p className="muted">你没有拉黑任何人或 Agent。</p>
        ) : (
          <ul className="member-rows blocks-rows" aria-label="我拉黑的人和 Agent">
            {mine.map((b) => (
              <li key={b.target}>
                <Avatar id={b.target} size={40} />
                <div className="member-body">
                  <strong>
                    {nameOf(state, b.target)}
                    {state.agents[b.target] && <> <Tag>Agent</Tag></>}
                  </strong>
                  <p className="muted">{entity(state, b.target)?.handle ?? ""}</p>
                </div>
                <div className="member-actions">
                  <Btn small onClick={() => setTarget(b.target)}>解除拉黑</Btn>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
      {target && <BlockModal target={target} onClose={() => setTarget(null)} />}
    </section>
  );
}

const NEW_NOTES = [
  ["auto", "自动判断要不要进保险箱"],
  ["vault", "全部进保险箱"],
  ["open", "全部不进保险箱"],
];

/**
 * My memory settings, read once (`GET /api/me`): 什么时候记 (the switch 每天整理一次 and 记忆用的语言, with the question about converting the notes
 * already there), 新记下的内容 (where a note goes when it is written, the vault or not) and
 * 用哪个模型整理记忆 (the model that tidies it). Each box shows what the service holds; a change is shown once it is saved,
 * a refusal is toasted and the box stays as it was. `settings`: null while being read, "" when it could not be (every control
 * stay off and say so).
 */
/** What the conversion's refusals say (`POST /api/memory/language/convert`); any other refusal is said as everywhere else. */
const CONVERT_REFUSED = {
  no_language: "先选一种语言。",
  busy: "正在整理记忆，稍等一会儿再试。",
  unavailable: "现在转不了，稍后再试。",
};
const convertRefusalText = (error) => CONVERT_REFUSED[error?.error?.code] ?? refusalText(error);

/** How often a conversion under way is asked how it stands. */
const CONVERT_POLL_MS = 3000;
/** A conversion the service no longer knows of (it restarted while it ran). */
const LOST = "lost";

/** How a conversion went: what was converted and kept, and — only when there is something — what it could not do. */
function convertedLine(result) {
  if (result === LOST) return "转换可能还在进行，稍后在这里看结果。";
  return [
    `转了 ${result.converted} 条，${result.kept} 条保持原样。`,
    result.noRoom > 0 ? `有 ${result.noRoom} 条因为房间装不下没有转，可以先整理再试。` : "",
    result.failedRooms > 0 ? `有 ${result.failedRooms} 个房间这次没转成，稍后可以再试。` : "",
  ]
    .filter(Boolean)
    .join("");
}

/** The first row of 用哪个模型整理记忆: the site's calibrated model (stored as no choice, null). */
const CALIBRATED = { key: "", name: "站点的模型（推荐）", terms: ["站点的模型（推荐）"] };
/** Why a paid site model cannot tidy memory (the service refuses it). */
const PAID_FOR_MEMORY = "记忆由站点出钱，只能用免费模型";

function MemorySettings() {
  const { dispatch, actions } = useStore();
  const { busy, run } = useAction();
  const sources = useModelSources();
  const pickId = useId();
  const [settings, setSettings] = useState(null);
  const [attempt, setAttempt] = useState(0);
  // The language just chosen, while I am asked whether to convert the notes already there; and how the conversion went.
  const [asked, setAsked] = useState(null);
  const [converted, setConverted] = useState(null);
  useEffect(() => {
    let alive = true;
    actions.loadMemorySettings().then((res) => {
      if (alive) setSettings(res.ok ? res.value : "");
    });
    return () => {
      alive = false;
    };
  }, [actions, attempt]);
  const retry = () => {
    setSettings(null);
    setAttempt((n) => n + 1);
  };
  const off = !settings || busy !== null;
  /** What a box says before the settings are read (or when they could not be). */
  const unread = settings === null ? "正在读取…" : "读取失败";

  const changeDream = async (event) => {
    const res = await run("dream", () => settled(actions.setDream(event.target.checked)), refusalText);
    if (res.ok) setSettings((cur) => ({ ...cur, dream: res.value }));
  };

  const changeLanguage = async (value) => {
    const next = value === "auto" ? null : value;
    const res = await run("memoryLanguage", () => settled(actions.setMemoryLanguage(next)), refusalText);
    if (!res.ok) return;
    setSettings((cur) => ({ ...cur, memoryLanguage: res.value }));
    setConverted(null);
    setAsked(res.value);
  };

  // The conversion runs on the service by itself: started, then asked how it stands every `CONVERT_POLL_MS` until it is done (never once
  // this page is gone). Not knowing it any more (`idle`: the service restarted meanwhile) is said as such.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const followConversion = async () => {
    await settled(actions.convertMemoryLanguage());
    for (;;) {
      await new Promise((wake) => setTimeout(wake, CONVERT_POLL_MS));
      if (!mounted.current) return null;
      const now = await actions.loadMemoryConversion();
      if (!mounted.current) return null;
      if (!now.ok || now.value.state === "running") continue;
      if (now.value.state === "idle") return LOST;
      // Nothing could be done at all: refused as a request that could not start is.
      if (now.value.unavailable) throw { error: { code: "unavailable" } };
      return now.value.result;
    }
  };
  const convertNotes = async () => {
    const res = await run("convert", followConversion, convertRefusalText);
    if (!res.ok || res.value === null) return;
    setConverted(res.value);
    setAsked(null);
  };

  const changeNewNotes = async (value) => {
    const res = await run("newNotes", () => settled(actions.setNewNotes(value)), refusalText);
    if (res.ok) setSettings((cur) => ({ ...cur, newNotes: res.value }));
  };

  // Memory the site pays for runs only on its free models: a paid site model is shown, but cannot be chosen, and says why. The site's
  // calibrated model (no choice: null) is the first of its models. A chosen model no longer offered is not listed: the button names it.
  const site = sources.choices.site.map((c) => (c.paid ? { ...c, usable: false, reason: PAID_FOR_MEMORY } : c));
  const memorySources = { ...sources, choices: { ...sources.choices, site } };
  const options = settings ? choiceList(memorySources, settings.memoryModel) : [];
  const groups = pickerGroups(memorySources).map((g) => (g.id === "site" ? { ...g, options: [CALIBRATED, ...g.options] } : g));
  const modelValue = settings ? modelKey(settings.memoryModel) : null;
  const listed = groups.flatMap((g) => g.options).find((o) => o.key === modelValue);
  const gone = options.find((o) => o.key === modelValue && o.stale);
  const shownModel = listed ? { name: listed.name } : gone ? { name: gone.label } : null;
  const changeModel = async (key) => {
    const next = options.find((o) => o.key === key)?.model ?? null;
    const res = await run("memoryModel", () => settled(actions.setMemoryModel(next)), refusalText);
    if (!res.ok) return;
    // Whether it can be used is the service's to say (its key may be unset or unreadable): read the settings again; when
    // that fails, what was saved is shown and the warning waits for the next read.
    const again = await actions.loadMemorySettings();
    setSettings((cur) => (again.ok ? again.value : { ...cur, memoryModel: res.value }));
  };
  return (
    <>
      <section aria-label="什么时候记">
        <h3>什么时候记</h3>
        <p className="field-hint">聊完一段后，Agent 会回想刚才的对话，记下值得留的事。</p>
        <fieldset className="memory-switches" disabled={off}>
          <Switch
            checked={settings?.dream === true}
            onChange={changeDream}
            label="每天整理一次"
            hint="你休息的时候，Agent 会把这一天记下的整理一遍：合并重复的，分清一时的情绪和长久的事。"
            hintClass="field-hint"
          />
        </fieldset>
        <Field label="记忆用的语言" hint="Agent 记下的笔记统一用这种语言写；名字和原话保留原文。">
          <Select
            value={settings ? (settings.memoryLanguage ?? "auto") : null}
            placeholder={unread}
            disabled={off}
            onChange={changeLanguage}
            listLabel="记忆用的语言"
            options={[{ value: "auto", label: "自动" }, ...MEMORY_LANGUAGES.map(([code, name]) => ({ value: code, label: name }))]}
          />
        </Field>
        {busy === "convert" ? (
          <p className="field-hint" role="status">正在转换…</p>
        ) : converted ? (
          <p className="field-hint" role="status">{convertedLine(converted)}</p>
        ) : asked ? (
          <p className="field-hint">
            <span>把已有的笔记也转成{languageName(asked)}吗？</span>{" "}
            <Btn small disabled={off} onClick={convertNotes}>转换</Btn> <Btn small disabled={off} onClick={() => setAsked(null)}>先不用</Btn>
          </p>
        ) : null}
      </section>
      <Field label="新记下的内容" hint="只管以后新记下的；已经记下的不会因此移动。">
        <Select
          value={settings?.newNotes ?? null}
          placeholder={unread}
          disabled={off}
          onChange={changeNewNotes}
          listLabel="新记下的内容"
          options={NEW_NOTES.map(([id, label]) => ({ value: id, label }))}
        />
      </Field>
      <div className="field">
        <label id={`${pickId}-label`} htmlFor={pickId}>用哪个模型整理记忆</label>
        <ModelSelect
          id={pickId}
          labelledBy={`${pickId}-label`}
          describedBy={`${pickId}-hint`}
          value={modelValue}
          current={shownModel}
          placeholder={unread}
          groups={groups}
          disabled={off || sources.status !== "ready"}
          onManage={() => dispatch({ type: "nav", patch: PROVIDERS_PAGE })}
          onChange={changeModel}
        />
        {gone?.replacedBy && <p className="field-hint">原来的 {gone.name} 已换成 {gone.replacedBy}</p>}
        {gone?.processor && <p className="field-hint">{rowDescription(gone)}</p>}
        <p id={`${pickId}-hint`} className="field-hint">换成自己的模型后，记得好不好我们没法保证；安全检查不变。</p>
      </div>
      {settings && !settings.memoryModelUsable && <Reason>选的模型现在用不了，记忆暂时不会更新。</Reason>}
      {settings === "" && (
        <Reason>
          没能读取这项设置，请重试。 <Btn small onClick={retry}>重试</Btn>
        </Reason>
      )}
    </>
  );
}

/** 记忆宫殿: how new notes are sorted, and the room 关于我 (shared by all my Agents). */
function MemoryPage() {
  const memory = useMemoryRoom(null);
  const { room, failure } = memory;
  return (
    <section className="page" aria-label="记忆宫殿">
      <BackButton />
      <header className="profile-head">
        <div>
          <h2>记忆宫殿</h2>
          <p className="muted">Agent 记住的事都在这里，可以随时整理。</p>
        </div>
      </header>
      <div className="page-body">
        <MemorySettings />
        {room ? (
          <MemoryRoom title="关于我" helper="你名下的所有 Agent 共用这一份。" memory={memory} />
        ) : failure ? (
          <ReadFailure retry={memory.reload}>{failure}</ReadFailure>
        ) : (
          <p className="muted">正在读取…</p>
        )}
      </div>
    </section>
  );
}

/** The settings page `nav.settingsPage` names: "profile" (the default), "providers", "usage", "others", "memory" or "blocks". */
export function SettingsMain() {
  const { state } = useStore();
  switch (state.nav.settingsPage) {
    case "blocks":
      return <BlockedPage />;
    case "providers":
      return <ProvidersPage back={<BackButton />} />;
    case "usage":
      return <UsagePage back={<BackButton />} />;
    case "others":
      return <OthersUsePage back={<BackButton />} />;
    case "memory":
      return <MemoryPage />;
    default:
      return <ProfilePage />;
  }
}
