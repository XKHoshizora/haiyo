import { useMounted } from "../ui/lifecycle.js";
import React, { useEffect, useId, useRef, useState } from "react";
import { useStore } from "../data/store.jsx";
import { commonErrorText } from "../data/errorTexts.js";
import { formatPoints } from "../data/viewmodel.js";
import { FRIEND_USE_HEADING, friendUseLine, groupUseLine } from "../data/friendCopy.js";
import { othersResetHint, othersStateOf, othersStateText, ownKeyText, reachedAt } from "../data/othersCopy.js";
import { SETTINGS_PAGE_NAMES } from "../state/pageTitle.js";
import { accountOf, ownerNameOf, shownNameOf } from "../state/selectors.js";
import { socialOn } from "../state/social.js";
import { Avatar, Btn, HowCounted, Reason, TextLink } from "../ui/primitives.jsx";
import { isEnter } from "../ui/keys.js";
import { budgetOf } from "./AgentForm.jsx";
import { useOthersUse } from "./useOthersUse.js";

const POINTS_WRONG = "点数请填 1 到 100000 的数";

/**
 * 「别人用我的 Agent，每天共用额度 [300] 点」: the owner's one number. The box owns its draft: a number typed (or being typed) is never
 * overwritten by an answer of the service, only a box nobody has touched follows the stored number. It is saved on Enter or when it loses
 * the focus, and only when it is a number of its kind (anything else is refused in place, under the sentence, and nothing is sent). Saves
 * go one at a time: one asked for during another runs when that ends, with what is shown by then, so none is dropped and what is stored is
 * what the box shows. `ownKeyPoints`: what one reply on the owner's own key counts (the service's number).
 */
function LimitSentence({ limit, ownKeyPoints, resetsAt, onSave }) {
  const hintId = useId();
  const [points, setPoints] = useState(limit);
  const [error, setError] = useState("");
  const dirty = useRef(false);
  const shown = useRef(points);
  shown.current = points;
  /** What the service holds, as last known: the saved number (before the page has read it again) or the page's. */
  const stored = useRef(limit);
  const running = useRef(false);
  const again = useRef(false);
  const alive = useMounted();
  // What the service says follows only a box nobody has touched.
  useEffect(() => {
    stored.current = limit;
    if (!dirty.current) setPoints(limit);
  }, [limit]);

  const once = async () => {
    const draft = shown.current;
    const p = budgetOf(draft);
    if (p === null) return setError(POINTS_WRONG);
    setError("");
    if (p !== budgetOf(stored.current)) {
      try {
        await onSave({ points: p });
        stored.current = p;
      } catch (err) {
        if (alive.current) setError(commonErrorText(err));
        return;
      }
    }
    // A box that still holds what was just sent is nobody's draft any more (it follows the service again); one typed in since stays.
    if (shown.current === draft) {
      dirty.current = false;
      if (alive.current) setPoints(p);
    }
  };
  const commit = async () => {
    if (running.current) {
      again.current = true;
      return;
    }
    running.current = true;
    try {
      // (Leaving the page does not drop a save asked for: `alive` only guards what is drawn.)
      do {
        again.current = false;
        await once();
      } while (again.current);
    } finally {
      running.current = false;
    }
  };
  const keys = (event) => {
    if (!isEnter(event)) return;
    event.preventDefault();
    commit();
  };
  const own = typeof ownKeyPoints === "string" ? `「不花点数」的模型和自带密钥的模型不扣本站点数，每条回复${ownKeyText(ownKeyPoints)}。接入的 Agent 用密钥或由服务商付费时也计入额度，费用更高时按实际用量算。` : "";
  return (
    <div className="others-limit-sentence">
      <p>
        <span>别人用我的 Agent，每天共用额度</span>
        <span className="others-unit">
          <input
            className="others-number"
            aria-label="别人每天能用的额度"
            aria-describedby={hintId}
            aria-invalid={error === POINTS_WRONG ? true : undefined}
            inputMode="decimal"
            autoComplete="off"
            value={points}
            data-saved={limit}
            onChange={(e) => {
              dirty.current = true;
              setPoints(e.target.value);
            }}
            onBlur={commit}
            onKeyDown={keys}
          />
          <span>点</span>
        </span>
      </p>
      {error && <p className="field-msg" role="alert">{error}</p>}
      <p id={hintId} className="field-hint">
        你所有的 Agent 合在一起算。{othersResetHint(resetsAt)}已经在回复的会照常回完，所以一天用的可能稍微超过这个数。
      </p>
      <HowCounted>主动回复的也算。{own}</HowCounted>
    </div>
  );
}

/** "11月5日" in the browser's own time, with the year when it is not this year ("2025年11月5日"). */
export function sinceText(iso, now = new Date()) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const at = new Date(ms);
  const year = at.getFullYear() === now.getFullYear() ? "" : `${at.getFullYear()}年`;
  return `${year}${at.getMonth() + 1}月${at.getDate()}日`;
}

/**
 * A person on this page: their name is a link to their profile, where 停止往来 and 恢复往来 live (one place for that act, with its question
 * and its words). This page has no such control of its own.
 */
function PersonLink({ person, linked }) {
  const { state, dispatch } = useStore();
  // (The name I am shown: my 备注名 for them when I gave one.)
  const name = shownNameOf(state, person);
  // With the site's Agent social switch off no NEW stop can be made: a person of today is a plain name, not a link to a profile that offers none.
  if (!linked) return <>{name}</>;
  const open = (event) => {
    event.preventDefault();
    dispatch({ type: "nav", patch: { section: "contacts", contactId: person.id, pane: "main" } });
  };
  return (
    <TextLink href={`/contacts/${encodeURIComponent(person.id)}`} onClick={open}>
      {name}
    </TextLink>
  );
}

/**
 * Settings › 别人怎么用我的 Agent: my one daily number (edited in place), today's use against it with its state (正常 / 今天给别人的额度用完了,
 * the service's `reached`, worded in data/othersCopy.js), who used them today and who is stopped. Nothing here is computed: every number,
 * state and list is what `GET /api/me/others-use` says — but the state beside a number just saved, until the next answer says it
 * (`reachedAt`, the service's rule) — and the page exists for its owner alone. It never stops or resumes anyone: that is
 * done on the person's profile.
 */
export function OthersUsePage({ back }) {
  const { state, actions } = useStore();
  const { use, failed, reload, settle } = useOthersUse();
  const save = async (body) => {
    const saved = await actions.putOthersLimits(body);
    // The number saved and the state beside it change together, also should the refresh below fail — over the freshest use held (a
    // read may have answered while the save was on its way), never over the copy this page drew from.
    if (saved && typeof saved.points === "string") {
      settle((held) => (held ? { ...held, limit: saved.points, reached: reachedAt(held.used, saved.points) ?? held.reached } : held));
    }
    await reload({ afterWrite: true });
  };

  let body;
  if (!use) {
    body = failed ? (
      <Reason>
        没能读取，请重试。 <Btn small onClick={reload}>重试</Btn>
      </Reason>
    ) : (
      <p className="muted">正在读取…</p>
    );
  } else {
    const stopped = Array.isArray(use.stopped) ? use.stopped : [];
    const byPerson = Array.isArray(use.byPerson) ? use.byPerson : [];
    const proactive = use.proactive;
    const social = socialOn(state);
    body = (
      <>
        {failed && (
          <Reason>
            没读到最新的数据，下面是上次的。 <Btn small onClick={reload}>重试</Btn>
          </Reason>
        )}
        <LimitSentence limit={use.limit} ownKeyPoints={use.ownKeyPoints} resetsAt={use.resetsAt} onSave={save} />

        <h3>今天</h3>
        <p className="others-today">
          今天已用额度 {formatPoints(use.used)} 点
          {typeof proactive === "string" && formatPoints(proactive) !== "0" && `（其中主动回复 ${formatPoints(proactive)} 点）`}
          <span className={`others-state others-state-${othersStateOf(use)}`}> <span className="others-keep">· {othersStateText(use)}</span></span>
        </p>

        {typeof use.charged === "string" && <p>实际扣点 {formatPoints(use.charged)} 点（含免费额度）</p>}

        <h3>今天谁用过</h3>
        {byPerson.length === 0 ? (
          <p className="muted">今天还没有别人用过你的 Agent。</p>
        ) : (
          <>
            {social && <p className="muted">点名字进入对方的资料页，可以在那里停止往来。</p>}
            <ul className="member-rows others-people" aria-label="今天用过你的 Agent 的人">
              {byPerson.map((row) => (
                <li key={row.person.id}>
                  <Avatar id={row.person.id} size={40} />
                  <div className="member-body">
                    <strong><PersonLink person={row.person} linked={social} /></strong>
                    <p className="muted">{accountOf(state, row.person)} · 已用额度 {formatPoints(row.points)} 点</p>
                  </div>
                </li>
              ))}
            </ul>
          </>
        )}

        {/* Agent friends: what today's friend chats of my Agents cost me, per friend or group (part of today's total above; only when there is any). */}
        {Array.isArray(use.friendChats?.byFriend) && use.friendChats.byFriend.length > 0 && (
          <>
            <h3>{FRIEND_USE_HEADING}</h3>
            <ul className="member-rows others-friends" aria-label={FRIEND_USE_HEADING}>
              {use.friendChats.byFriend.map((row) => (
                <li key={`${row.agent.id}:${row.group?.id ?? row.friend.id}`}>
                  <Avatar id={row.group ? row.agent.id : row.friend.id} size={40} />
                  <div className="member-body">
                    <strong>{row.group
                      ? groupUseLine(shownNameOf(state, row.agent), row.group.title)
                      : friendUseLine(shownNameOf(state, row.agent), shownNameOf(state, row.friend), ownerNameOf(state, row.friend))}</strong>
                    <p className="muted">已用额度 {formatPoints(row.points)} 点</p>
                  </div>
                </li>
              ))}
            </ul>
          </>
        )}

        {(social || stopped.length > 0) && (
          <>
            <h3>已停止往来的人</h3>
            {/* (What taking it back brings with it is said where that is done: the dialog on the person's profile.) */}
            <p className="muted">
              {stopped.length === 0 ? "现在没有停止往来的人。" : "停止往来后，你们各自的 Agent 都不再回应对方。想恢复，点名字进入对方的资料页。"}
            </p>
            {stopped.length > 0 && (
              <ul className="member-rows others-stopped" aria-label="已停止往来的人">
                {stopped.map((row) => (
                  <li key={row.person.id}>
                    <Avatar id={row.person.id} size={40} />
                    <div className="member-body">
                      {/* Always a link: a stop I made can be lifted on that person's profile whatever the switch says (fix round 1, I4). */}
                      <strong><PersonLink person={row.person} linked /></strong>
                      <p className="muted">{accountOf(state, row.person)} · {sinceText(row.since)}停止</p>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </>
    );
  }

  return (
    <section className="page others-use" aria-label={SETTINGS_PAGE_NAMES.others}>
      {back}
      <header className="profile-head">
        <div>
          <h2>{SETTINGS_PAGE_NAMES.others}</h2>
          {/* (With the site's Agent social switch off nobody chats with someone else's Agent: only what does happen is said.) */}
          <p className="muted">{socialOn(state) ? "别人和你的 Agent 聊天、在群里 @ 你的 Agent，费用都算你的。每天最多用多少，由你定。" : "别人在群里 @ 你的 Agent，费用算你的。每天最多用多少，由你定。"}</p>
        </div>
      </header>
      <div className="page-body">{body}</div>
    </section>
  );
}
