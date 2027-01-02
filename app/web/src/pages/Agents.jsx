import { AGENT_PAUSED_TEXT } from "./AgentChatBits.jsx";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { useUp } from "../state/appHistory.js";
import { useStore } from "../data/store.jsx";
import { request } from "../api/http.js";
import * as api from "../api/routes.js";
import { MODEL_GONE, commonErrorText } from "../data/errorTexts.js";
import { connectedByUrl, EXTERNAL_COPY, formatAt, formatPoints, ownerOnlyLine, proactiveLevelLabel } from "../data/viewmodel.js";
import { OTHERS_NOTICE_BUTTON, OTHERS_NOTICE_LINK, othersNoticeText, othersStateOf, othersStateText } from "../data/othersCopy.js";
import { openOthersSettings, useOthersUse } from "./useOthersUse.js";
import { Avatar, ConvAvatar, HeadCounts, LoadingRow, Tag, Btn, IconBtn, Notice, Reason, KV, Modal, TextLink, Field } from "../ui/primitives.jsx";
import { ListHeader } from "./ChatList.jsx";
import { Pills } from "../ui/Pills.jsx";
import { AgentForm, CHAIN_BUDGET_DEFAULT, GROUP_MENTIONS, groupMentionsQuestion, openAgentChat } from "./AgentForm.jsx";
import { agentLevel, agentThinks, levelLabel, levelPhrase, modelLab, modelLabel, openModelChoice } from "./ModelPicker.jsx";
import { LabLogo } from "../ui/LabLogo.jsx";
import { convTitle, groupCounts, isMyAgent, myAgents, shownNameOf } from "../state/selectors.js";
import { StartHere } from "./StartHere.jsx";
import { socialOn } from "../state/social.js";
import { refusalText, settled, useAction } from "./useAction.js";
import { MESSAGE_GONE } from "./useJumpTo.js";
import { ReadFailure } from "./ReadFailure.jsx";
import { MemoryRoom, useMemoryRoom } from "./MemoryRoom.jsx";
import { MemoryHearsay } from "./MemoryHearsay.jsx";
import { LearnedStrip } from "./LearnedStrip.jsx";
import { SelfText } from "./SelfText.jsx";
import { firstChars } from "../ui/graphemes.js";
import { AgentActivity } from "./AgentActivity.jsx";
import { AgentTimers, TIMERS, TimersPage, TimersRow } from "./TimersPage.jsx";
import { AgentOthersChats, AgentOthersTab } from "./AgentOthers.jsx";
import { CloudStep, CONNECT_COPY, CONNECT_FORGET_COMMAND, CONNECT_ROUTES, PairingStep, RestartLine, connectCopyOf, connectsVia, useHandedOut } from "./ConnectAgent.jsx";
import { FaceButton } from "./FaceButton.jsx";
import { AgentLook } from "./LookPicture.jsx";
import { Plus, ChevronLeft, MessageCircle, Pencil, Pause, Play, Trash2 } from "../icons.js";

const groupMentionsLabel = (agent) => (GROUP_MENTIONS.find(([id]) => id === agent.groupMentions) ?? GROUP_MENTIONS[0])[1];

/** The level a reply to someone else runs at (the owner's setting, as it runs on this model): said only where the model can think at all. */
function othersRows(level) {
  return level === null ? [] : [["回应别人时", levelPhrase(level)]];
}

/** 主动参与群聊 with how readily it joins in: only in the owner's view, and only while it is on. */
function proactiveRows(agent, thinking) {
  if (agent.proactive !== true) return [];
  const thinks = thinking === null ? "" : ` · 主动回复时${levelPhrase(thinking)}`;
  return [["主动参与群聊", `${proactiveLevelLabel(agent.proactiveLevel)}${thinks}`]];
}

/** 它怎么称呼你 and how many others it has an appellation for: only in the owner's view of the Agent (mine), when set. */
function appellationRows(agent) {
  const others = agent.appellations?.length ?? 0;
  return [
    ...(agent.ownerAppellation ? [[`${agent.name}怎么称呼你`, agent.ownerAppellation]] : []),
    ...(others > 0 ? [[`${agent.name}怎么称呼别人`, `${others} 个`]] : []),
  ];
}

/**
 * 模型不可用: the Agent's model is not there to call — its owner's to know alone. For the owner a button that opens where its
 * model is chosen (`openModelChoice`), plain text only inside a row that is a button already (`plain`); for anyone else
 * nothing at all.
 */
export function ModelGoneTag({ agent, plain = false }) {
  const { dispatch } = useStore();
  if (!agent.mine) return null;
  if (plain) return <Tag tone="warn">{MODEL_GONE.tag}</Tag>;
  return (
    <button type="button" className="tag tag-warn" aria-label={`${MODEL_GONE.tag}，${MODEL_GONE.action}`} onClick={() => openModelChoice(dispatch, agent.id)}>
      {MODEL_GONE.tag}
    </button>
  );
}

/** The status tag of an Agent; none while its record is not loaded (its model is not known yet). `action`: a tag that can act may. */
function StatusTag({ agent, long = false, action = false }) {
  if (agent.deleted) return <Tag tone="muted">已删除</Tag>;
  if (agent.paused) return <Tag tone="pending">{long ? "已暂停全部会话" : "已暂停"}</Tag>;
  if (!agent.loaded) return null;
  // (The site's operator turned it off: it answers nobody but its owner, who is told here and on its page.)
  if (agent.operatorDisabled) return <Tag tone="warn">已被停用</Tag>;
  // (An external Agent has no model: whether it is connected says whether it can reply — §2.2 — and a local one's computer may be off.)
  if (agent.external) return <ExternalStatusTag external={agent.external} />;
  if (!agent.model) return <Tag tone="warn">未选模型</Tag>;
  // (Its model is not there to call any more: it cannot reply, and its page says why.)
  if (!agent.modelUsable) return <ModelGoneTag agent={agent} plain={!action} />;
  return <Tag tone="ok">可回复</Tag>;
}

// ───────── External Agents (design 2026-12-01 revision 4, §2.2, §4.5, §8.2–§8.4; task W2): the 连接 card and the 留言 list

/**
 * An external Agent's status (§2.2): 未连接 while it is not bound (it answers nobody), 不能回复 while its computer's self-check failed
 * (wiring §3; review #31 — bound and online, yet nothing is sent to the model), 不在线 while a local one's computer is off, else 可回复 —
 * 已连接 for an assistant connected by URL, which looks in when it is asked to: nobody here knows when it will reply.
 */
function ExternalStatusTag({ external }) {
  if (external.bound === false) return <Tag tone="warn">未连接</Tag>;
  if (external.checkFailed === true) return <Tag tone="warn">不能回复</Tag>;
  if (external.family === "local" && external.online === false) return <Tag tone="pending">不在线</Tag>;
  if (external.bound === true) return <Tag tone="ok">{connectedByUrl(external) ? "已连接" : "可回复"}</Tag>;
  return null;
}

const ROUTE_LABELS = { cli: "命令行", acp: "ACP", plugin: "插件", mcp: "MCP", pap: "PAP" };
/** The form its experiment earned (§4.5, §8.1 step 6). */
/** Each form as the card says it, the Agent by its name (never 「它」). */
const FORM_LABELS = { full: () => "全部功能", owner_only: () => "仅主人", unconfined: (agent) => `仅主人（还没确认 ${agent} 碰不到电脑上的文件和命令）` };
/** What pays the product (§8.2's two answers; a hosted assistant's vendor). */
const BILLING_LABELS = { subscription: "我的订阅", key: "我自己的 Anthropic API key" };
/** What the latest self-check read (§4.5). */
const SEEN_LABELS = { subscription: "订阅", key: "API key", unknown: "还没检测到" };

const encId = encodeURIComponent;
/**
 * 断开 detaches the Agent and cancels its runs. 重新连接 uses the URL or pairs the computer again.
 * The Grok key form is limited to hosted connections without a URL. The service has no doorbell route yet.
 * The owner releases 留言 by hand, so the card offers no schedule.
 */
export const CONNECTION_ROUTES = {
  disconnect: api.disconnectExternal,
  doorbell: (agentId, key) => request("PUT", `/api/agents/${encId(agentId)}/external/doorbell`, { key }),
};
/** The card's lines (not in the design: for the owner's review). The Agent by its name. */
export const CONNECTION_COPY = Object.freeze({
  /**
   * Beside 「全部功能」 on a subscription (§2.3, §8.2): the full form lets anyone reach the Agent, but the vendor's terms make others'
   * calls 留言 the owner agrees to first — said where the form is shown, so 全部功能 is not read as "answers anyone by itself".
   */
  othersWait: (agent) => `别人找 ${agent}，会先给你留言，你同意后 ${agent} 再回复。`,
  disconnected: (agent) => `已断开。${agent} 不再回复，正在回复的已取消。想再用，按「重新连接」。`,
  /** The same for an assistant connected by URL: what it held opens nothing from now on. What it read stays with its vendor. */
  disconnectedByUrl: (agent, product) => `已断开。${product} 从现在起看不到你写给 ${agent} 的话，也不能回复。想再用，按「重新连接」。`,
  doorbellRotated: "门铃 key 已更换。",
  reconnected: (machine) => `已重新连接到「${machine}」。`,
  /**
   * The owner's chat with the Agent inside the plugin product's app (docs/design/2026-12-11-dsh-plugin-own-chat.md; one conversation at the
   * desk and here since docs/design/2026-12-12-dsh-native-session.md): one row, granted or not, and how to grant it.
   */
  ownerChatRow: "在 DeepSeek Harness 里聊天",
  ownerChatOn: "已允许",
  ownerChatOff: "未允许（重新连接时可以打开）",
});

/** Why a press of the card was refused (its route's codes), else the common sentence. */
function connectionRefusal(agentName, error) {
  if (error?.code === "owner_only") return EXTERNAL_COPY.ownerOnly(agentName);
  return commonErrorText(error);
}

/**
 * What a confirmed re-pair tells of the Agent's `external`: bound to this machine; not known to be online until its socket says so. What the
 * old connection said — how it is connected (`route`, perhaps another method now), its connector's version, its self-check and key checks —
 * is no longer known: cleared, never shown as the new one's, until the records read again bring it (W12fin B). What the service decided of
 * the Agent (its form, by `FORMS`) is not the machine's to change, so it is not touched. The plugin page's own chat (`ownerChat`): what the
 * 确认 carried, when it carried it — the new binding's grant.
 */
function repairedExternal(machine, ownerChat) {
  return {
    bound: true,
    online: null,
    route: undefined,
    version: undefined,
    checkFailed: undefined,
    keyRefused: undefined,
    ...(typeof machine === "string" && machine !== "" ? { machine } : {}),
    ...(typeof ownerChat === "boolean" ? { ownerChat } : {}),
  };
}

/**
 * The 连接 card of my external Agent (§8.4): product and version, route, the device (or 「托管在 {公司}」), 已连接 / 未连接 and 在线 / 不在线,
 * the form and why (a reduced form with §4.5's 仅主人 line; the full form on a subscription with what others' calls wait for,
 * `CONNECTION_COPY.othersWait`), 付费方式 declared and seen (§8.2's line when they disagree), Grok's doorbell key
 * (set or not, never shown; 更换), 断开 — which asks nothing twice: it is undone by 重新连接, offered at once — and 重新连接 (a local Agent: the
 * pairing again). 定时处理 is hidden in this pass. What each press came to is said, and every refusal; the record is read again after a change.
 * `actions`: the routes (`CONNECTION_ROUTES`, or a double); `connect`: the pairing's (ConnectAgent.jsx `CONNECT_ROUTES`).
 */
export function ConnectionCard({ agent, actions = CONNECTION_ROUTES, connect = CONNECT_ROUTES, pollMs = 2000 }) {
  const { actions: store } = useStore();
  const handedOut = useHandedOut();
  // The Agent's record in the store is the only source of its connection state: each press writes what its answer confirmed there
  // (`store.confirmExternal`), and the card, like the page's header and list row, only reads it — no copy of its own, so a read again that
  // fails, or any later model update, never shows 已连接 beside 已断开 (W1/W2 finishing).
  const [stale, setStale] = useState(null); // the record could not be read again: why
  const x = agent.external;
  const local = x.family === "local";
  const hosted = x.family === "hosted";
  const [open, setOpen] = useState(null); // null | "doorbell" | "reconnect"
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState(null); // {tone, text}
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const company = x.processor ?? EXTERNAL_COPY.someCompany(x.productLabel);
  const state = [x.bound === undefined ? null : x.bound ? "已连接" : "未连接", local && x.online !== undefined ? (x.online ? "在线" : "不在线") : null].filter(Boolean);
  // A plugin product spends its owner’s own set-up of the app (whichever route was picked there): no subscription to name, nothing to detect.
  const billing = hosted
    ? `${x.productLabel} 的账号`
    : connectsVia(x.product) === "plugin"
      ? `你自己的 ${x.productLabel}`
      : [BILLING_LABELS[x.billing], x.billingSeen ? `检测到：${SEEN_LABELS[x.billingSeen]}` : null].filter(Boolean).join(" · ");
  const byUrl = connectedByUrl(x);
  const doorbelled = hosted && !byUrl && x.product === "grok";
  const rows = [
    ["产品", x.version ? `${x.productLabel} ${x.version}` : x.productLabel],
    ...(x.route ? [["连接方式", ROUTE_LABELS[x.route]]] : []),
    ...(hosted ? [["运行在", `托管在 ${company}`]] : x.machine ? [["设备", x.machine]] : []),
    ...(state.length > 0 ? [["状态", state.join(" · ")]] : []),
    ...(x.form
      ? [
          [
            "能回复谁",
            <>
              {FORM_LABELS[x.form](agent.name)}
              {x.formWhy && <Reason>{x.formWhy}</Reason>}
              {x.form === "full" && x.billing === "subscription" && <Reason>{CONNECTION_COPY.othersWait(agent.name)}</Reason>}
            </>,
          ],
        ]
      : []),
    ...(billing ? [["付费方式", billing]] : []),
    ...(connectsVia(x.product) === "plugin" && typeof x.ownerChat === "boolean"
      ? [[CONNECTION_COPY.ownerChatRow, x.ownerChat ? CONNECTION_COPY.ownerChatOn : CONNECTION_COPY.ownerChatOff]]
      : []),
    ...(doorbelled ? [["门铃 key", x.doorbell ? "已设置" : "未设置"]] : []),
  ];

  /**
   * A read of the records (after a change, or 重新读取): one that fails is said, with 重新读取. Only the newest read this card sent says so,
   * or that the records are read: an older one answering later (well or not) changes nothing (W12fin, last line).
   */
  const lastRead = useRef(0);
  const reading = async (read) => {
    const mine = ++lastRead.current;
    const res = await read;
    if (alive.current && mine === lastRead.current) setStale(res?.ok === false ? (res.text ?? commonErrorText(null)) : null);
  };
  const reread = () => reading(store.loadAgents());
  /** What a confirmed answer changed (`patch`), written into the Agent's record, then the records read again. */
  const confirmed = (patch) => reading(store.confirmExternal(agent.id, patch));
  /** After a successful request, keep the confirmed change while the records are read again. */
  const press = async (work, done, change) => {
    if (busy) return;
    setBusy(true);
    setSaid(null);
    try {
      await work();
    } catch (err) {
      if (alive.current) setSaid({ tone: "alert", text: connectionRefusal(agent.name, err) });
      return;
    } finally {
      if (alive.current) setBusy(false);
    }
    if (alive.current) {
      setSaid({ tone: "status", text: done() });
      setOpen(null);
    }
    // Even if this card unmounted (another Agent selected before the answer came), keep the confirmed change in the shared record
    // and refresh the store (W1/W2 finishing, C / #3).
    await confirmed(change());
  };
  // 断开 at once (it asks nothing twice: 重新连接 undoes it, and is offered right there); not offered while nothing is connected.
  const disconnect = () => {
    setOpen(null);
    // (断开 also takes the plugin page's own chat away: the site clears it with the binding.)
    return press(
      () => actions.disconnect(agent.id),
      () => (byUrl ? CONNECTION_COPY.disconnectedByUrl(agent.name, x.productLabel) : CONNECTION_COPY.disconnected(agent.name)),
      () => ({ bound: false, online: undefined, ...(typeof x.ownerChat === "boolean" ? { ownerChat: false } : {}) }),
    );
  };
  const buttons = [
    ...(doorbelled && typeof actions.doorbell === "function" ? [["doorbell", "更换", () => (setSaid(null), setKey(""), setOpen("doorbell"))]] : []),
    ...((local && connect) || (byUrl && x.bound === false) ? [["reconnect", "重新连接", () => (setSaid(null), setOpen("reconnect"))]] : []),
    ...(typeof actions.disconnect === "function" && x.bound !== false ? [["disconnect", "断开", disconnect]] : []),
  ];
  return (
    <section className="connection-card" aria-label="连接">
      <h3>连接</h3>
      {x.form && x.form !== "full" && <Notice tone="info">{ownerOnlyLine(agent.name, x)}</Notice>}
      <KV rows={rows} />
      {local && x.online === false && <p className="muted">{EXTERNAL_COPY.asleep(agent.name)}</p>}
      {local && x.bound === true && x.checkFailed === true && <Notice tone="warn">{connectCopyOf(x.product).selfCheckFailedNow(agent.name, x.productLabel)}</Notice>}
      {local && x.bound === true && x.keyRefused === true && <Notice tone="warn">{CONNECT_COPY.keyRefused(agent.name, "Anthropic")}</Notice>}
      {local && x.bound === true && (x.online === false || x.checkFailed === true || x.keyRefused === true) && open !== "reconnect" && (
        <RestartLine agent={agent.name} product={x.product} withKey={x.billing === "key"} running={x.online === true} />
      )}
      {x.billing === "key" && x.billingSeen === "subscription" && <Notice tone="warn">{EXTERNAL_COPY.billingMismatch(x.productLabel, agent.name)}</Notice>}
      {local && x.billing === "key" && connectsVia(x.product) === "terminal" && (
        <div className="connect-forget">
          <p className="muted">{CONNECT_COPY.keyKept}</p>
          <pre className="connect-command connect-forget-command">
            <code>{CONNECT_FORGET_COMMAND(undefined, handedOut)}</code>
          </pre>
          {!handedOut && <p className="muted">{CONNECT_COPY.testerWhere}</p>}
        </div>
      )}
      {open === "doorbell" && (
        <div className="form-section connection-doorbell">
          <Field label="新的门铃 key">
            <input type="password" autoComplete="off" value={key} onChange={(event) => setKey(event.target.value)} />
          </Field>
          <div className="stack-actions">
            <Btn
              variant="primary"
              disabled={busy || key.trim() === ""}
              onClick={() =>
                press(
                  () => actions.doorbell(agent.id, key.trim()),
                  () => {
                    setKey("");
                    return CONNECTION_COPY.doorbellRotated;
                  },
                  () => ({ doorbell: true }),
                )
              }
            >
              {busy ? "处理中…" : "保存"}
            </Btn>
            <Btn disabled={busy} onClick={() => setOpen(null)}>
              取消
            </Btn>
          </div>
        </div>
      )}
      {open === "reconnect" && byUrl && <CloudStep product={x.product} address={store.externalCloud?.()?.address ?? null} />}
      {open === "reconnect" && !byUrl && (
        <PairingStep
          product={x.product}
          agentId={agent.id}
          agentName={agent.name}
          routes={connect}
          pollMs={pollMs}
          onPaired={({ machine, ownerChat }) => {
            if (alive.current) {
              setOpen(null);
              setSaid({ tone: "status", text: CONNECTION_COPY.reconnected(machine) });
            }
            confirmed(repairedExternal(machine, ownerChat));
          }}
        />
      )}
      {said && (
        <p className="field-msg" role={said.tone}>
          {said.text}
        </p>
      )}
      {stale && (
        <Notice tone="warn" action={<Btn small onClick={reread}>重新读取</Btn>}>
          {stale}
        </Notice>
      )}
      {buttons.length > 0 && open !== "doorbell" && (
        <div className="stack-actions row-actions">
          {buttons.map(([id, label, onClick]) => (
            <Btn key={id} variant={id === "disconnect" ? "danger" : "ghost"} disabled={busy} onClick={onClick}>
              {label}
            </Btn>
          ))}
        </div>
      )}
    </section>
  );
}

/**
 * The 留言 routes (agents/external/routes.ts, S4R): the list, 让 {名字} 处理 / 全部让 {名字} 处理 (the calls shown, by id) and 忽略. Requested here until
 * api/routes.js and data/actions.js carry them (written need of the W2 report); `WaitingList` takes any other `routes`.
 */
export const WAITING_ROUTES = {
  list: (agentId) => request("GET", `/api/agents/${encodeURIComponent(agentId)}/waiting`),
  release: (agentId, calls) => request("POST", `/api/agents/${encodeURIComponent(agentId)}/waiting/release`, { calls }),
  dismiss: (agentId, calls) => request("POST", `/api/agents/${encodeURIComponent(agentId)}/waiting/dismiss`, { calls }),
};

/** Where a 留言 was left, as the list says it. */
function waitingPlace(group) {
  const where = group.conversation?.type === "group" ? `「${group.conversation.title || "群聊"}」` : group.conversation?.type === "agent" ? "专属会话" : "私信";
  return group.errand ? `${where} · 托办` : where;
}

/** What a press came to (`calls[].outcome`, the service's), counted: one line, nothing left unsaid. */
function waitingOutcome(agentName, calls) {
  const count = (outcome) => calls.filter((c) => c?.outcome === outcome).length;
  const parts = [
    [count("queued"), (n) => `已让 ${agentName} 处理 ${n} 条`],
    [count("pending"), (n) => `${n} 条要等 ${agentName} 回完正在回的消息再处理`],
    [count("dismissed"), (n) => `已忽略 ${n} 条`],
    [count("gone"), (n) => `${n} 条已经处理过了`],
    [count("expired"), (n) => `${n} 条已过期`],
  ];
  const said = parts.filter(([n]) => n > 0).map(([n, line]) => line(n));
  return said.length > 0 ? `${said.join("；")}。` : "没有可处理的留言了。";
}

/** Why a press was refused (the route's 409s), else the common sentence. */
function waitingRefusal(agentName, error) {
  switch (error?.code) {
    case "owner_only":
      return EXTERNAL_COPY.ownerOnly(agentName);
    // (A press that met the Agent changed meanwhile. The Agent by its name; 「让 {名字} 处理」 is only the button's.)
    case "agent_offline":
      return `${agentName} 未连接，连接后才能让 ${agentName} 处理留言。`;
    case "agent_paused":
      return `${agentName} 已暂停全部会话，恢复后才能让 ${agentName} 处理留言。`;
    case "agent_deleted":
      return `${agentName} 已删除。`;
    default:
      return commonErrorText(error);
  }
}

/**
 * My external Agent's 留言 (§8.4): newest first, each a sender in a place — who, where, the first line, when, how many — with 让 {名字} 处理 (重试
 * for a call whose run did not post) and 忽略, and 全部让 {名字} 处理; in a reduced form (the service's `releasable` false) 忽略 only and the service's
 * 仅主人 line. A press names exactly the calls shown; what came of it is said, and the list is read again. The service's newest notice of the
 * Agent's inbox is shown with it.
 */
export function WaitingList({ agent, routes = WAITING_ROUTES }) {
  const { state } = useStore();
  const [list, setList] = useState(null);
  const [failure, setFailure] = useState(null);
  const [busy, setBusy] = useState(null);
  const [said, setSaid] = useState(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  // Reads of the list can overlap (a press's read again, a push's, a change of what decides the answer): only the newest one sent says
  // what the list is, or that it could not be read — an older answer that comes later is left (W1; W2: a second press before a reload).
  const lastRead = useRef(0);
  const load = useCallback(async () => {
    const read = ++lastRead.current;
    try {
      const answer = await routes.list(agent.id);
      if (!alive.current || read !== lastRead.current) return;
      setList({ ...answer, groups: Array.isArray(answer?.groups) ? answer.groups : [] });
      setFailure(null);
    } catch (err) {
      if (alive.current && read === lastRead.current) setFailure(commonErrorText(err));
    }
  }, [agent.id, routes]);
  // Read again whenever what decides the service's answer changes on this page (fix round 1, finding 4): paused or resumed, bound,
  // online, or its form — so 让 {名字} 处理 is offered (or not) as the service would now answer.
  const x = agent.external ?? {};
  // The service sends its 仅主人 line (`formLine`) for a reduced form; said here by the Agent's name — the service's own says 「它」 (review #32).
  const formLine = ownerOnlyLine(agent.name, x);
  const eligibility = `${Boolean(agent.paused)}|${x.bound}|${x.online}|${x.form}`;
  // …and whenever the 留言 push comes for this Agent (its inbox changed: a 留言 left, expired or handled — the push the tab's 新 follows
  // too; W1 carried K3), so an open list shows what arrived with no press and no reload.
  const news = state.waitingNews?.[agent.id] ?? 0;
  useEffect(() => {
    load();
  }, [load, eligibility, news]);

  const press = async (key, kind, calls) => {
    if (busy !== null) return;
    setBusy(key);
    setSaid(null);
    try {
      const answer = await (kind === "release" ? routes.release(agent.id, calls) : routes.dismiss(agent.id, calls));
      if (alive.current) setSaid({ tone: "status", text: waitingOutcome(agent.name, Array.isArray(answer?.calls) ? answer.calls : []) });
    } catch (err) {
      if (alive.current) setSaid({ tone: "alert", text: waitingRefusal(agent.name, err) });
    } finally {
      if (alive.current) setBusy(null);
      await load();
    }
  };

  const idsOf = (group) => (Array.isArray(group.calls) ? group.calls.map((c) => c.id) : []);
  const keyOf = (group) => `${group.conversation?.id}:${group.sender?.id ?? "-"}`;
  return (
    <section className="waiting-list" aria-label="留言">
      {failure && !list && (
        <Notice tone="warn" action={<Btn small onClick={load}>重新读取</Btn>}>
          {failure}
        </Notice>
      )}
      {!list && !failure && <p className="muted">正在读取…</p>}
      {list && (
        <>
          {list.formLine && <Notice tone="info">{formLine}</Notice>}
          {list.notice && <p className="muted">{list.notice}</p>}
          {failure && (
            <Notice tone="warn" action={<Btn small onClick={load}>重新读取</Btn>}>
              <span role="alert">{`留言没能重新读取：${failure}`}</span>
            </Notice>
          )}
          {said && (
            <p className="field-msg" role={said.tone}>
              {said.text}
            </p>
          )}
          {list.groups.length === 0 ? (
            <p className="muted">没有等着处理的留言。</p>
          ) : (
            <>
              {list.releasable && (
                <div className="stack-actions">
                  <Btn variant="primary" disabled={busy !== null} onClick={() => press("all", "release", list.groups.flatMap(idsOf))}>
                    {busy === "all" ? "处理中…" : `全部让 ${agent.name} 处理`}
                  </Btn>
                </div>
              )}
              <ul className="member-rows">
                {list.groups.map((g) => {
                  const key = keyOf(g);
                  const n = idsOf(g).length;
                  return (
                    <li key={key}>
                      <div className="member-body">
                        <strong>{g.sender ? shownNameOf(state, g.sender) || "某人" : "某人"}</strong>{" "}
                        <span className="muted">
                          {waitingPlace(g)} · {formatAt(Date.parse(g.at), Date.now())}
                          {n > 1 ? ` · ${n} 条` : ""}
                        </span>
                        {g.firstLine === null ? <p className="muted">{MESSAGE_GONE}</p> : <p>{g.firstLine}</p>}
                        {/* (A reduced form: each 留言 says why it can only be ignored — §8.3 "page and each 留言", the web's line by the Agent's name.) */}
                        {!list.releasable && list.formLine && <p className="muted">{formLine}</p>}
                      </div>
                      <div className="member-actions">
                        {list.releasable && (
                          <Btn small variant="primary" disabled={busy !== null} onClick={() => press(`release:${key}`, "release", idsOf(g))}>
                            {g.retry ? "重试" : `让 ${agent.name} 处理`}
                          </Btn>
                        )}
                        <Btn small disabled={busy !== null} onClick={() => press(`dismiss:${key}`, "dismiss", idsOf(g))}>
                          忽略
                        </Btn>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </>
      )}
    </section>
  );
}

/** The first characters of a long text, for a summary line. */
const excerpt = (text) => {
  const head = firstChars(text, 200);
  return head === text ? text : `${head}…`;
};

/**
 * The one-time notice at the top of 我的 Agent while the service says `notice`: system text in the web, never a message of an Agent's — one
 * sentence with the owner's number and the entry to the page where it is seen and changed — dismissed for good with 「知道了」
 * (`POST /api/me/others-limits/seen`; the notice stays if that fails, and says so).
 */
function OthersNotice({ use, settle, reload }) {
  const { dispatch, actions } = useStore();
  const [pending, setPending] = useState(false);
  if (!use?.notice) return null;
  const seen = async () => {
    if (pending) return;
    setPending(true);
    try {
      await actions.seenOthersNotice();
      settle({ ...use, notice: false });
      // A write like a save: a read already in flight may have been sent before it, so the next read starts after that one.
      reload({ afterWrite: true });
    } catch (err) {
      dispatch({ type: "toast", text: commonErrorText(err) });
    } finally {
      setPending(false);
    }
  };
  const open = openOthersSettings(dispatch);
  return (
    <div className="others-notice">
      <Notice tone="info" action={<Btn small disabled={pending} onClick={seen}>{OTHERS_NOTICE_BUTTON}</Btn>}>
        {othersNoticeText(use.limit)}
        <TextLink href="/settings/others" onClick={open}>
          {OTHERS_NOTICE_LINK}
        </TextLink>
      </Notice>
    </div>
  );
}

export function AgentsList() {
  const { state, dispatch, actions } = useStore();
  const { nav } = state;
  const { use, settle, reload } = useOthersUse({ maxAge: 10_000 });
  const agents = myAgents(state);
  // A deleted Agent is not one of mine any more (the usage page counts none of it): its row waits behind one collapsed entry, because its chat history
  // stays readable by design (the row opens its page, whose 进入查看 reaches the chat). The entry opens by itself when one of them is open.
  const live = agents.filter((a) => !a.deleted);
  const gone = agents.filter((a) => a.deleted);
  const [showGone, setShowGone] = useState(false);
  const goneOpen = showGone;
  // The entry opens by itself when one of those Agents becomes the open page (a reload on its address, a click from elsewhere), and can be closed again after.
  const openGone = nav.pane === "main" && gone.some((a) => a.id === nav.agentId && nav.agentView !== "create");
  useEffect(() => {
    if (openGone) setShowGone(true);
  }, [openGone, nav.agentId]);
  const unloaded = agents.some((a) => !a.loaded);
  // An Agent known only by name (its record not loaded, e.g. the list failed on this connection): asked for once more
  // when the page opens (only then: the connection loads the list by itself).
  useEffect(() => {
    if (unloaded || state.agentListFailed) actions.loadAgents();
  }, []);
  const row = (a) => (
    <li key={a.id}>
      <button
        type="button"
        className={`row ${nav.agentId === a.id && nav.agentView !== "create" ? "active" : ""}${a.deleted ? " quiet" : ""}`}
        onClick={() => dispatch({ type: "nav", patch: { agentId: a.id, agentView: "detail", pane: "main" } })}
      >
        <Avatar id={a.id} size={48} />
        <span className="row-body">
          <span className="row-top">
            <span className="row-name">{a.name}</span>
            <StatusTag agent={a} />
          </span>
          <span className="row-sub">
            <span className="row-preview">{a.loaded && a.external ? (
                // (An external Agent has no model of the site's: its mark says who replies.)
                `${a.field || "未填写擅长领域"} · ${a.external.mark}`
              ) : a.loaded ? (
                <>
                  {`${a.field || "未填写擅长领域"} · `}
                  <LabLogo lab={modelLab(state, a.model)} size={16} />
                  {modelLabel(state, a.model) ?? "未选择模型"}
                </>
              ) : state.agentListFailed ? "资料暂时无法读取" : "正在读取…"}</span>
          </span>
        </span>
      </button>
    </li>
  );
  return (
    <>
      <ListHeader
        title="我的 Agent"
        action={
          <IconBtn label="创建 Agent" className="boxed" onClick={() => dispatch({ type: "nav", patch: { agentView: "create", pane: "main" } })}>
            <Plus size={20} />
          </IconBtn>
        }
      />
      <OthersNotice use={use} settle={settle} reload={reload} />
      <TimersRow />
      {/* The number is one for all my Agents: when the day is used up it is said ONCE here, not on every card. */}
      {othersStateOf(use) === "reached" && <p className="list-note others-reached" role="status">{othersStateText(use)}</p>}
      {/* (Before the first one, what an Agent is: the word is new to whoever arrives.) */}
      <p className="list-note">{agents.length === 0 && state.loaded ? "Agent 是你自己的 AI 伙伴，能陪你聊天，也能帮你做事。" : "这里只列出你拥有的 Agent。"}</p>
      <ul className="rows agent-rows">
        {state.agentListFailed && <li><ReadFailure retry={actions.loadAgents}>Agent 列表暂时无法读取。</ReadFailure></li>}
        {live.map(row)}
        {agents.length === 0 && !state.loaded && <LoadingRow />}
        {live.length === 0 && state.loaded && !state.agentListFailed && <StartHere line="还没有 Agent" inList friends={false} />}
        {/* The entry stays where it is: the deleted Agents open below it (so it never moves away from the press, and keeps the focus). */}
        {gone.length > 0 && (
          <li key="gone-toggle">
            <button type="button" className="row-more" aria-expanded={goneOpen} onClick={() => setShowGone(!goneOpen)}>
              已删除（{gone.length}）
            </button>
          </li>
        )}
        {goneOpen && gone.map(row)}
      </ul>
    </>
  );
}

/**
 * Where it talks: its conversation with me, the groups it is a member of now, and its chats with others, which stand nowhere else (as the
 * conversations held here say, in the chat list's order).
 */
function Conversations({ agent }) {
  const { state, dispatch, actions } = useStore();
  const id = agent.conversationId;
  const groups = state.order.map((convId) => state.convs[convId]).filter((c) => c?.type === "group" && c.members.includes(agent.id));
  return (
    <>
      <p className="muted">{`这是你和${agent.name}的专属会话：只有你们两个成员，只包含其中的消息与附件。`}</p>
      {groups.length > 0 && <p className="muted">{`${agent.name}也在下面这些群里：只看得到进群之后的消息与附件，${agent.groupMentions === "owner" ? `只有你 @ ${agent.name}时才回复` : `群成员 @ ${agent.name}时回复`}。`}</p>}
      <ul className="member-rows">
        {id && (
          <li>
            <Avatar id={agent.id} size={44} />
            <div className="member-body">
              <strong>
                {agent.name} <Tag>Agent 私聊</Tag> {agent.deleted && <Tag tone="muted">只能查看</Tag>}
              </strong>
              {agent.deleted && <p className="muted">已删除，聊天记录仍可查看</p>}
            </div>
            <div className="member-actions">
              <Btn small variant="primary" onClick={() => openAgentChat(state, dispatch, actions, id)}>进入查看</Btn>
            </div>
          </li>
        )}
        {groups.map((c) => (
          <li key={c.id}>
            <ConvAvatar conv={c} size={44} />
            <div className="member-body">
              <strong>
                {convTitle(state, c)} <Tag tone="muted">群聊</Tag>
              </strong>
              <p className="muted"><HeadCounts {...groupCounts(state, c)} /></p>
            </div>
            <div className="member-actions">
              <Btn small variant="primary" onClick={() => dispatch({ type: "nav/openConv", convId: c.id })}>进入查看</Btn>
            </div>
          </li>
        ))}
        {!id && groups.length === 0 && <li className="rows-empty">{`${agent.name}还没有参与任何会话`}</li>}
      </ul>
      <AgentOthersChats agent={agent} />
    </>
  );
}

/** 记忆宫殿 of an Agent: its own notes (with their vault) and what it heard, read together and again after each write. */
function AgentMemory({ agent }) {
  const memory = useMemoryRoom(agent.id);
  const { room, failure } = memory;
  if (!room) return failure ? <ReadFailure retry={memory.reload}>{failure}</ReadFailure> : <p className="muted">正在读取…</p>;
  return (
    <>
      <LearnedStrip agent={agent} memory={memory} />
      <MemoryRoom agentId={agent.id} agentName={agent.name} title={`${agent.name}自己的笔记`} memory={memory} />
      {room.hearsay && <MemoryHearsay agentId={agent.id} agentName={agent.name} memory={memory} />}
    </>
  );
}

/**
 * The 资料 tab's intro and rows, with the Agent's look (形象, design 2026-12-07 §3) beside them when it has one: card size, 240px wide on a
 * wide page, above them and at most 280px tall on a phone; it opens large. Without a look they are drawn exactly as before.
 */
function ProfileWithLook({ agent, children }) {
  const revision = agent.look?.picture ? agent.look.revision : 0;
  if (revision === 0) return children;
  return (
    <div className="look-beside">
      <AgentLook agentId={agent.id} name={agent.name} revision={revision} mine />
      <div>{children}</div>
    </div>
  );
}

function DeleteModal({ agent, onClose }) {
  const { actions, dispatch } = useStore();
  const { busy, run } = useAction();
  /** How many things it was still to do at a set time. (Not read: the question stands without them.) */
  const [due, setDue] = useState(0);
  useEffect(() => {
    let here = true;
    actions.loadAgentTimers(agent.id).then((r) => here && r.ok && setDue(r.value.filter((t) => t.state === "on" || t.state === "paused").length));
    return () => {
      here = false;
    };
  }, [actions, agent.id]);
  const confirm = async () => {
    const res = await run("delete", () => settled(actions.deleteAgent(agent.id)), refusalText);
    if (!res.ok) return;
    dispatch({ type: "toast", text: `已删除${agent.name}` });
    onClose();
  };
  return (
    <Modal
      title={`删除${agent.name}`}
      onClose={onClose}
      footer={
        <>
          <Btn data-autofocus onClick={onClose}>取消</Btn>
          <Btn variant="danger" disabled={busy !== null} onClick={confirm}>
            {busy !== null ? "处理中…" : "确认删除"}
          </Btn>
        </>
      }
    >
      <p>
        你要删除 <strong>{agent.name}</strong>：
      </p>
      <ul className="plain-list">
        <li>删除后不可恢复。</li>
        <li>聊天记录会保留，只能查看。</li>
        <li>{agent.name}不会再回复。账号名 {agent.handle} 可以给你的新 Agent 再用。</li>
        {due > 0 && <li>{due} 个定时任务会一起停掉。</li>}
      </ul>
    </Modal>
  );
}

/**
 * What the owner has seen of each Agent's 留言 pushes (`state.waitingNews`): per data layer (its `actions`; a new account is a new layer), per
 * Agent, the count when its list was last open — kept beyond this page, so leaving it and coming back neither loses nor invents a 新.
 */
const waitingSeenBy = new WeakMap();
/** The count seen of Agent `agentId`'s pushes; 0 when the store's count started again below it. */
function waitingSeen(actions, agentId, news) {
  const n = waitingSeenBy.get(actions)?.get(agentId) ?? 0;
  return n > news ? 0 : n;
}
function markWaitingSeen(actions, agentId, news) {
  if (!waitingSeenBy.has(actions)) waitingSeenBy.set(actions, new Map());
  waitingSeenBy.get(actions).set(agentId, news);
}

function AgentDetail({ agent }) {
  const { state, dispatch, actions } = useStore();
  const up = useUp();
  const { busy, run } = useAction();
  const [deleting, setDeleting] = useState(false);
  const { nav } = state;
  const live = agent.loaded && !agent.deleted;
  // The 「别人」 tab is for a live Agent, and only while the site's Agent social switch is on.
  const othersOn = live && socialOn(state);
  // 留言 is for a live external Agent of the local family (§8.4), and for an assistant connected by URL, which is shown none of them and
  // answers none: its owner reads them here. A hosted assistant its vendor pays for has none (fix round 1, finding 9).
  const external = agent.external ?? null;
  // (An external Agent has no timers: its own product has the like, or not.)
  const timersOn = live && external === null;
  const waitingOn = live && (external?.family === "local" || connectedByUrl(external));
  // 新 on the 留言 tab: a 留言 push came for this Agent since its list was last open (W1 carried K3). Only the list open advances what was
  // seen, per Agent — opening the Agent's page does not (fix round 1, finding 11).
  const news = state.waitingNews?.[agent.id] ?? 0;
  const seenNews = waitingSeen(actions, agent.id, news);
  // The memory tab is for a live Agent: one deleted while it is open falls back to the profile, as a tab not offered does (so does 「别人」).
  const tab =
    ((nav.agentTab === "memory" || nav.agentTab === "activity") && !live) || (nav.agentTab === "timers" && !timersOn) || (nav.agentTab === "others" && !othersOn) || (nav.agentTab === "waiting" && !waitingOn) ? "profile" : (nav.agentTab ?? "profile");
  const note = nav.agentNote?.agentId === agent.id ? nav.agentNote.text : null;
  const listShown = tab === "waiting" && waitingOn;
  useEffect(() => {
    if (listShown) markWaitingSeen(actions, agent.id, news);
  }, [listShown, news, agent.id, actions]);
  const waitingLabel = news > seenNews && !listShown ? (
    <>
      留言<span className="badge inline">新</span>
    </>
  ) : (
    "留言"
  );
  const toggle = () => run("pause", () => settled(agent.paused ? actions.resumeAgent(agent.id) : actions.pauseAgent(agent.id)), refusalText);
  // 思考程度 is the level it runs at, which depends on what its model lists: a provider's model is looked up in my providers, read
  // once when they are not held here (its saved level shows until then, and stays when the provider is gone).
  const providerNeeded = agent.model?.source === "provider" && !state.providers[agent.model.providerId] ? agent.model.providerId : null;
  useEffect(() => {
    if (providerNeeded) actions.loadProviders();
  }, [providerNeeded, actions]);
  // Whether its model can think at all: only then are the levels of its replies for others said (as saved, when it lost its route).
  const thinks = agentThinks(state, agent);

  return (
    <section className="page agent-detail" aria-label="Agent 管理">
      <button type="button" className="back only-mobile" onClick={up}>
        <ChevronLeft size={20} aria-hidden="true" /> 返回我的 Agent
      </button>
      <header className="profile-head">
        <FaceButton id={agent.id} name={agent.name}>
          <Avatar id={agent.id} size={84} />
        </FaceButton>
        <div className="grow">
          <p className="eyebrow">我的 Agent</p>
          <h2>
            {agent.name} <Tag>Agent</Tag>{" "}
            {external && (
              <>
                <Tag>{external.mark}</Tag>{" "}
              </>
            )}
            <StatusTag agent={agent} long action />
          </h2>
          <p className="muted">{agent.handle} · 主人：你</p>
        </div>
        {live && (
          <div className="head-actions">
            {/* (What a person comes here for is mostly to talk to it, as on a friend's card; what is done to it stands beside, quiet.) */}
            <Btn variant="primary" onClick={() => openAgentChat(state, dispatch, actions, agent.conversationId)}>
              <MessageCircle size={16} aria-hidden="true" /> 发消息
            </Btn>
            <Btn onClick={() => dispatch({ type: "nav", patch: { agentView: "edit" } })}>
              <Pencil size={16} aria-hidden="true" /> 编辑
            </Btn>
            <Btn disabled={busy !== null} onClick={toggle}>
              {busy === "pause" ? (
                "处理中…"
              ) : agent.paused ? (
                <>
                  <Play size={16} aria-hidden="true" /> 恢复全部会话
                </>
              ) : (
                <>
                  <Pause size={16} aria-hidden="true" /> 暂停全部会话
                </>
              )}
            </Btn>
          </div>
        )}
      </header>
      {!agent.loaded ? (
        <div className="page-body">
          {state.agentListFailed ? <ReadFailure retry={actions.loadAgents}>资料暂时无法读取。</ReadFailure> : <p className="muted">正在读取资料…</p>}
        </div>
      ) : (
        <>
          <Pills
            label="Agent 分区"
            value={tab}
            onChange={(id) => dispatch({ type: "nav", patch: { agentTab: id } })}
            options={[
              ["profile", "资料"],
              ["convs", "参与的会话"],
              ...(live ? [["activity", "最近做了什么"], ...(timersOn ? [["timers", TIMERS]] : []), ["memory", "记忆宫殿"]] : []),
              ...(othersOn ? [["others", "别人"]] : []),
              ...(waitingOn ? [["waiting", waitingLabel]] : []),
            ]}
          />
          <div className="page-body">
            {note && (
              <Notice tone="warn" action={<Btn small onClick={() => dispatch({ type: "nav", patch: { agentNote: null } })}>知道了</Btn>}>
                {note}
              </Notice>
            )}
            {agent.deleted && <Notice tone="info">{`${agent.name}已删除：不再回复，聊天记录会保留，只能查看。`}</Notice>}
            {!agent.deleted && agent.operatorDisabled && <Notice tone="warn">{`管理员停用了${agent.name}：现在只回复你，不回复别人。`}</Notice>}
            {!agent.deleted && agent.paused && (
              <Notice tone="pause">{AGENT_PAUSED_TEXT}</Notice>
            )}
            {tab === "profile" && (
              <>
                {live && <SelfText key={agent.id} agent={agent} />}
                <ProfileWithLook agent={agent}>
                  <p className="lead">{agent.intro || "还没有简介。"}</p>
                  <KV
                    rows={[
                      ["主人", "你（不可修改）"],
                      ["擅长领域", agent.field || "未填写"],
                      // (An external Agent: its owner's own product replies — no model, level or proactive reply of the site's; §2.1, §9.)
                      ...(external
                        ? [["回复", `你自己的 ${external.productLabel}`]]
                        : [
                            ["模型", <><LabLogo lab={modelLab(state, agent.model)} size={16} />{modelLabel(state, agent.model) ?? "未选择"}{agent.model && !agent.modelUsable && <Reason>{MODEL_GONE.sentence}</Reason>}</>],
                            ["思考程度", levelLabel(agentLevel(state, agent))],
                          ]),
                      ["人设", agent.persona ? excerpt(agent.persona) : "未填写（会先在会话里问你几个问题）"],
                      ["私聊回复方式", agent.privateReply],
                      [groupMentionsQuestion(agent.name), groupMentionsLabel(agent)],
                      ["和别的 Agent 聊天最多花", `${formatPoints(agent.chainBudget ?? CHAIN_BUDGET_DEFAULT)} 点`],
                      ...(external ? [] : othersRows(thinks ? agentLevel(state, agent, agent.othersReasoning ?? agent.reasoning) : null)),
                      ...(external ? [] : proactiveRows(agent, thinks ? agentLevel(state, agent, agent.proactiveReasoning ?? agent.reasoning) : null)),
                      ...appellationRows(agent),
                    ]}
                  />
                </ProfileWithLook>
                {/* (Keyed by the Agent: nothing open on one Agent's card is carried to another's — fix round 1, finding 3.) */}
                {external && <ConnectionCard key={agent.id} agent={agent} />}
                {live && (
                  <div className="stack-actions row-actions">
                    <Btn variant="danger" onClick={() => setDeleting(true)}>
                      <Trash2 size={16} aria-hidden="true" /> 删除 Agent
                    </Btn>
                  </div>
                )}
              </>
            )}
            {tab === "convs" && <Conversations agent={agent} />}
            {tab === "activity" && live && <AgentActivity key={agent.id} agent={agent} />}
            {tab === "timers" && timersOn && <AgentTimers key={agent.id} agent={agent} />}
            {tab === "memory" && live && <AgentMemory key={agent.id} agent={agent} />}
            {tab === "others" && othersOn && <AgentOthersTab key={agent.id} agent={agent} />}
            {tab === "waiting" && waitingOn && <WaitingList key={agent.id} agent={agent} />}
          </div>
        </>
      )}
      {deleting && <DeleteModal agent={agent} onClose={() => setDeleting(false)} />}
    </section>
  );
}

export function AgentMain() {
  const { state, actions } = useStore();
  const { nav } = state;
  // (Someone else's Agent, known from a group, has no page here.)
  const agent = isMyAgent(state, nav.agentId) ? state.agents[nav.agentId] : null;
  // 「连接我自己的 Agent」 only while the site says external Agents are on (`/api/models` `external`: only `true` is on; absent or not read
  // yet: off). The form reads the site's models as it opens; that read holds it (data/actions.js `externalOn`) — the view's field when
  // the view model carries one.
  const externalOn = typeof state.externalAvailable === "boolean" ? state.externalAvailable : actions.externalOn?.() === true;
  if (nav.agentView === "create") return <AgentForm key="create" connectOffered={externalOn} />;
  if (nav.agentView === "timers") return <TimersPage />;
  if (!agent) return state.loaded && !state.agentListFailed && myAgents(state).length === 0 ? <StartHere line="还没有 Agent" friends={false} /> : <div className="empty-main">选择一个 Agent</div>;
  // A form opens only on a loaded record (never an empty form that could wipe the persona) of an Agent not deleted.
  if (nav.agentView === "edit" && agent.loaded && !agent.deleted) return <AgentForm key={agent.id} agent={agent} />;
  return <AgentDetail agent={agent} />;
}
