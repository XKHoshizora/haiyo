// External Agents (design 2026-12-01 revision 4, §8.1; wiring 2026-12-08 §3 "For the owner", task W1): 创建 Agent → 「连接我自己的 Agent」.
// The card against the service's routes (agents/external/contracts.ts — `OWNER_PAIRINGS_PATH`, `OwnerPairingView`, `ownerConfirm`,
// `externalAgentCreate`, `TestTurn`; api/routes.js carries them): (1) the product — this pass offers Claude Code alone (`V1_PRODUCTS`), the
// others and the hosted assistants are not listed; (2) a code, and the ONE line to run on the computer, with a copy button; (3) once a
// connector claimed the code, the machine's name and the same six digits the computer shows — 确认 sends them (`check`) and only it binds;
// then the profile, what the Agent may answer (`FORMS`), the owner's notice (§8.3) and 知道了, which makes the Agent; then the test turn:
// 可回复, or why not and what to do. `PairingStep` is also the 连接 card's 重新连接 (Agents.jsx): an Agent that exists, paired again.
// The entry is drawn only where the site says external Agents are on (Agents.jsx: `/api/models` `external`).
import React, { useCallback, useEffect, useRef, useState } from "react";
import { useStore } from "../data/store.jsx";
import * as api from "../api/routes.js";
import { PRODUCT_NAME } from "../brand.js";
import { agentErrorText, commonErrorText } from "../data/errorTexts.js";
import { EXTERNAL_COPY, externalFailureLine, productLabel } from "../data/viewmodel.js";
import { agentName as agentNameProblem, namePart as namePartProblem } from "../auth/validation.js";
import { Btn, Field, Notice, focusInvalid } from "../ui/primitives.jsx";
import { ChevronLeft } from "../icons.js";
import { AvatarEditor } from "./AvatarEditor.jsx";
import { copyText } from "./messageActions.js";
import { NamePartInput, PERSONA_MAX, chars, openAgentChat, personaOf, randomPart, suggestHandle } from "./AgentForm.jsx";

/** The connect routes (api/routes.js, the shapes of contracts.ts); injectable so the card is tested against a double. */
export const CONNECT_ROUTES = {
  pair: api.createPairing,
  pairing: api.getPairing,
  confirm: api.confirmPairing,
  create: api.createExternalAgent,
  test: api.startExternalTest,
  testRun: api.getExternalTest,
};

/**
 * The connector as the one person who can run it today runs it — the owner, from a checkout (wiring §3: the live check runs the `bin` from
 * the checkout; Node 24 runs its TypeScript directly, nothing is installed): a path relative to the checkout's top folder, which
 * `CONNECT_COPY.run` names — so the line runs exactly as shown, no placeholder in it. `npx haiyo-connect@<pinned>` replaces it at C5.
 */
const CONNECTOR_BIN = "node app/connector/bin/haiyo-connect.mjs";
/** THE ONE LINE the owner runs on the computer to pair it (the code is spent once confirmed). */
export const CONNECT_COMMAND = (code, origin = window.location.origin) => `${CONNECTOR_BIN} --site ${origin} --code ${code}`;
/** The line that brings a paired computer back online (main.ts: without `--code` it connects with the key kept for that site). */
export const CONNECT_RESTART_COMMAND = (origin = window.location.origin) => `${CONNECTOR_BIN} --site ${origin}`;

/**
 * The products this pass offers, as the service decides them (contracts.ts `V1_PRODUCTS`, profile.ts `FORMS` keyed (product, billing)):
 * mirrored here because the web cannot import the service's constants; the service refuses any other at creation. `processor`: who reads
 * what it is given (§8.3's {公司}); `vendor`: whose subscription it runs on. Claude Code on a subscription is `full` since 2026-12-07 (the
 * E1 addendum): anyone may reach it, and on a subscription others' calls are 留言 its owner lets it answer.
 */
export const OFFERED = Object.freeze([{ product: "claude_code", forms: Object.freeze({ subscription: "full" }), vendor: "Anthropic", processor: "Anthropic" }]);

/** How the connector names its system (contracts.ts `CONNECTOR_OS`), as people write it. */
const OS_LABELS = { windows: "Windows", macos: "macOS", linux: "Linux" };
const osLabel = (os) => OS_LABELS[os] ?? os;

/**
 * The card's lines. System wording, in no Agent's voice; an Agent is called by its name. §4.1's question, §8.3's owner line (with the
 * Agent's name where the design wrote 「它」) and §4.5's 仅主人 line (EXTERNAL_COPY.ownerOnly, the Agent by its name too) are the design's.
 */
export const CONNECT_COPY = Object.freeze({
  entry: "连接我自己的 Agent",
  local: "在我电脑上运行的",
  /** §4.1: the owner's question beside the machine's name, the same six digits on both screens. */
  check: (check, machine, os) => `电脑上显示的是 ${check} 吗？把「${machine} · ${osLabel(os)}」连接到你的账号？`,
  run: `在这台电脑上打开终端，先进入 ${PRODUCT_NAME} 代码所在的文件夹（最外层、里面有 app 文件夹的那个），再运行下面这一行（需要 Node.js 24 或更新版本）。运行后会请你给这台电脑起个名字，然后显示 6 位数字：`,
  /** Once paired: the line with no code (the first one's code is spent), for a window closed or a computer restarted. */
  restart: (agent) => `以后电脑上那个窗口关掉了，要让 ${agent} 重新上线：在同一个文件夹里运行下面这一行（不用配对码）：`,
  copy: "复制",
  copied: "已复制。",
  copyFailed: "没能复制。请选中上面这一行，手动复制。",
  codeValid: "配对码 10 分钟内有效，只能用一次。",
  waiting: "等电脑那边运行这一行…",
  expired: "配对码已过期。请重新获取配对码，再在电脑上运行新的一行。",
  void: "这个配对码已失效：可能有另一台电脑也用了它。请重新获取配对码，再在你的电脑上运行新的一行。",
  confirmRefused: "没有连接成功：电脑上的数字和这里的可能已经不一样了，或者配对码已失效。请重新获取配对码，再在电脑上运行新的一行。",
  notThis: "没有连接。请重新获取配对码，再在你自己的电脑上运行新的一行。",
  notFound: (product, machine) => `「${machine}」上没有找到 ${product}。请先在这台电脑上装好 ${product}，再重新获取配对码。`,
  /**
   * What 仅主人 means on a subscription, by the Agent's name (owner_only: others' calls are 留言, never released — §4.5, §2.3): who can make
   * it reply (the owner alone, in its own chat or by @ in a group), who reads a reply in a group (everyone there), and that the group's
   * other words may go with the owner's (labelled context) — review #32.
   */
  ownerOnlyHow: (agent, product, vendor) =>
    `${agent} 用你的 ${product} 订阅回复，只有你能让 ${agent} 回复：在和 ${agent} 的会话里，或在群里 @${agent}。${agent} 在群里的回复，群里的人都能看到；群里别人说的话，也可能和你的话一起交给 ${agent}。别人找 ${agent}，会变成给你的留言，${agent} 不会回复他们。${vendor} 不允许把订阅给别人用。`,
  /**
   * What the full form means on a subscription (§8.2's subscription answer, by the Agent's name; §2.3: others' calls are 留言 the owner
   * releases): the owner is answered at once; anyone else — an @ in a group, a message of their own — first becomes a 留言 for the owner,
   * answered once the owner agrees there (the 留言 tab's 让它处理); and why: the vendor's terms.
   */
  fullHow: (agent, product, vendor) =>
    `${agent} 用你的 ${product} 订阅回复。你找 ${agent}，${agent} 直接回复。别人找 ${agent}（在群里 @${agent}，或单独给 ${agent} 发消息），会先给你留言，你在 ${agent} 的「留言」里同意后，${agent} 再回复。${vendor} 不允许把订阅给别人用，违反可能被封号。`,
  ownerOnlyLine: EXTERNAL_COPY.ownerOnly,
  /** §8.3, the owner at connect, once — the Agent by its name where the design wrote 「它」. */
  connected: (agent, product, company) =>
    `${agent} 由你自己的 ${product} 回复，和 ${PRODUCT_NAME} 里的 Agent 一样能看到对话、用你的记忆。${agent} 读到的内容会交给 ${company}；${product} 也可能有自己的记忆，${PRODUCT_NAME} 管不到那边，也删不掉。`,
  done: (agent) => `连接好了，${agent} 可回复。`,
  testing: "正在发一条测试消息…",
  testFailed: "测试消息没有收到回复。",
  testUnread: "还不知道测试消息有没有收到回复。",
  /** What to do after a test turn that got no answer. */
  testNext: "请确认电脑上运行那一行的窗口还开着（关掉了就运行下面那一行），再按「重试」。",
  /** The connector's own check of the product did not pass (wiring §3, `self_check_failed`): nothing was sent to the model. */
  selfCheckFailed: (agent, product) =>
    `电脑上的 ${product} 没有通过 ${PRODUCT_NAME} 的安全检查，${agent} 这次没有回复。请关掉电脑上运行那一行的窗口，再运行下面那一行，然后按「重试」。`,
  /** The same, on the Agent's 连接 card while the service reports the failed check (`external.checkFailed`, review #31): no 重试 there. */
  selfCheckFailedNow: (agent, product) =>
    `电脑上的 ${product} 没有通过 ${PRODUCT_NAME} 的安全检查，${agent} 现在不能回复。请关掉电脑上运行那一行的窗口，再运行下面那一行。`,
});

const FORM_WORDS = { full: "全部功能", owner_only: "仅主人" };

/** One offered product (`OFFERED`), or null. */
const offeredOf = (product) => OFFERED.find((p) => p.product === product) ?? null;

/** Why a test turn failed, as the card says it: the site's own words for a code it knows, else the plain sentence — then what to do. */
function testFailureLine(code, agent, product) {
  if (code === "self_check_failed") return CONNECT_COPY.selfCheckFailed(agent, product);
  const known = typeof code === "string" && Object.hasOwn(EXTERNAL_COPY.failed, code);
  return `${known ? externalFailureLine(code, agent, product, false) : CONNECT_COPY.testFailed}${CONNECT_COPY.testNext}`;
}

/** Once paired: how Agent `agent` is brought back online, and the line with no code (`CONNECT_RESTART_COMMAND`). */
export function RestartLine({ agent }) {
  return (
    <div className="connect-restart">
      <p className="muted">{CONNECT_COPY.restart(agent)}</p>
      <pre className="connect-command">
        <code>{CONNECT_RESTART_COMMAND()}</code>
      </pre>
    </div>
  );
}

// ───────── (2) and (3): the code, the one line, the six digits — also the 连接 card's 重新连接

/**
 * The pairing of a computer: a code and the one line to run there, then — once a connector claimed it — the machine's name and the same six
 * digits on both screens and the owner's 确认, which sends them (`check`) and is the only act that binds. `product`: what is connected (named
 * in the lines; a computer that has not got it is said, never offered to confirm); `agentId`: an Agent that exists, paired again.
 * `onPaired({connectionId, machine, os})`: bound. Every refusal is said, with a way on.
 */
export function PairingStep({ product, agentId = null, routes = CONNECT_ROUTES, pollMs = 2000, onPaired }) {
  const [pairing, setPairing] = useState(null); // {code, expiresAt}
  const [claim, setClaim] = useState(null); // OwnerPairingView.claim
  const [line, setLine] = useState(null); // {tone, text}
  const [copied, setCopied] = useState(null); // null | true | false
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  const timer = useRef(null);
  const label = productLabel(product) ?? product;

  const stopPolling = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  };
  const start = useCallback(
    async (nextLine = null) => {
      stopPolling();
      setClaim(null);
      setPairing(null);
      setCopied(null);
      setLine(nextLine);
      try {
        const answer = await routes.pair(agentId);
        if (alive.current) setPairing(answer);
      } catch (err) {
        if (alive.current) setLine({ tone: "alert", text: commonErrorText(err) });
      }
    },
    [routes, agentId],
  );

  useEffect(() => {
    alive.current = true;
    start();
    return () => {
      alive.current = false;
      stopPolling();
    };
  }, [start]);

  /** The code is gone (void, expired, a 确认 refused): said, and a new one offered. */
  const lost = (text) => {
    setClaim(null);
    setPairing(null);
    setLine({ tone: "alert", text });
  };

  // Asked again until a connector claims the code, or it ends (the code's own 10 minutes end it: `expired`).
  useEffect(() => {
    if (!pairing || claim) return undefined;
    let stopped = false;
    const poll = async () => {
      try {
        const view = await routes.pairing(pairing.code);
        if (stopped || !alive.current) return;
        if (view?.state === "claimed" && view.claim) {
          setLine((cur) => (cur?.tone === "alert" ? null : cur));
          setClaim(view.claim);
          return;
        }
        if (view?.state === "expired") return lost(CONNECT_COPY.expired);
        if (view?.state === "void") return lost(CONNECT_COPY.void);
      } catch (err) {
        if (stopped || !alive.current) return;
        setLine({ tone: "alert", text: commonErrorText(err) });
      }
      timer.current = setTimeout(poll, pollMs);
    };
    timer.current = setTimeout(poll, pollMs);
    return () => {
      stopped = true;
      stopPolling();
    };
  }, [pairing, claim, routes, pollMs]);

  const found = claim ? (Array.isArray(claim.products) ? claim.products : []).includes(product) : false;
  useEffect(() => {
    if (claim && !found) setLine({ tone: "alert", text: CONNECT_COPY.notFound(label, claim.machine) });
  }, [claim, found, label]);

  const copy = async () => {
    const done = await copyText(CONNECT_COMMAND(pairing.code));
    if (alive.current) setCopied(done);
  };

  const confirm = async () => {
    if (busy || !found) return;
    setBusy(true);
    setLine(null);
    const { code } = pairing;
    /** The connection the pairing was confirmed with, as it stands now (`OwnerPairingView.connectionId`), else null. */
    const confirmedAs = async () => {
      const view = await routes.pairing(code);
      return view?.state === "confirmed" && typeof view.connectionId === "string" ? view.connectionId : null;
    };
    // Reported even if unmounted meanwhile, so a re-pair still updates the store.
    const paired = (connectionId) => onPaired({ connectionId, machine: claim.machine, os: claim.os });
    try {
      const answer = await routes.confirm(code, { check: claim.check });
      // The connection made: 确认's answer if it carries it, else the pairing as it stands now.
      const connectionId = typeof answer?.connectionId === "string" ? answer.connectionId : await confirmedAs();
      if (connectionId === null) {
        if (alive.current) lost(CONNECT_COPY.confirmRefused);
        return;
      }
      paired(connectionId);
    } catch (err) {
      // 确认 may have bound with its answer lost on the way (a dropped connection, a proxy's error): the pairing is read once, and if it is
      // confirmed the card goes on — a second 确认 would be refused, the code being spent (review #8).
      const connectionId = await confirmedAs().catch(() => null);
      if (connectionId !== null) return paired(connectionId);
      if (!alive.current) return;
      // A refused 确认 (a wrong check, another session, expired, claimed twice — all refused alike, and the code is void with it): a new code.
      // Anything else (the network, the service): said, the claim kept, 确认 can be pressed again.
      if (err?.status === 404 || err?.status === 410 || ["not_found", "expired", "void"].includes(err?.code)) lost(CONNECT_COPY.confirmRefused);
      else setLine({ tone: "alert", text: commonErrorText(err) });
    } finally {
      if (alive.current) setBusy(false);
    }
  };
  const notThis = () => start({ tone: "status", text: CONNECT_COPY.notThis });

  return (
    <section className="connect-pairing" aria-label="配对">
      {pairing && !claim && (
        <>
          <p>{CONNECT_COPY.run}</p>
          <pre className="connect-command">
            <code>{CONNECT_COMMAND(pairing.code)}</code>
          </pre>
          <div className="stack-actions">
            <Btn small onClick={copy}>
              {CONNECT_COPY.copy}
            </Btn>
          </div>
          {copied !== null && (
            <p className="field-msg" role={copied ? "status" : "alert"}>
              {copied ? CONNECT_COPY.copied : CONNECT_COPY.copyFailed}
            </p>
          )}
          <p className="muted">{CONNECT_COPY.codeValid}</p>
          <p className="muted" role="status">
            {CONNECT_COPY.waiting}
          </p>
        </>
      )}
      {claim && found && (
        <>
          <p className="connect-digits" aria-hidden="true">
            {claim.check}
          </p>
          <p className="connect-check" role="status">
            {CONNECT_COPY.check(claim.check, claim.machine, claim.os)}
          </p>
          <div className="stack-actions">
            <Btn variant="primary" disabled={busy} onClick={confirm}>
              {busy ? "处理中…" : "确认"}
            </Btn>
            <Btn disabled={busy} onClick={notThis}>
              不是
            </Btn>
          </div>
        </>
      )}
      {line && (
        <p className="field-msg" role={line.tone}>
          {line.text}
        </p>
      )}
      {((!pairing && !claim && line?.tone === "alert") || (claim && !found)) && (
        <div className="stack-actions">
          <Btn onClick={() => start()}>重新获取配对码</Btn>
        </div>
      )}
    </section>
  );
}

// ───────── the card

const STEPS = ["product", "pair", "profile", "form", "notices", "test"];

/**
 * 「连接我自己的 Agent」 (§8.1, as this pass offers it). `routes`: the connect routes (`CONNECT_ROUTES`, or a double); `onBack()`: back to
 * where it was entered (创建 Agent). The Agent is made at 知道了 with exactly what creation takes (`externalAgentCreate`); then its test turn.
 * (No billing question: each offered product has one billing in this pass — Claude Code a subscription. No memory switches: creation does
 * not take them; they are the Agent's 编辑, as for any Agent.)
 */
export function ConnectAgent({ routes = CONNECT_ROUTES, pollMs = 2000, onBack }) {
  const { state, dispatch, actions } = useStore();
  const formRef = useRef(null);
  const [random] = useState(randomPart);
  const [step, setStep] = useState("product");
  const [product, setProduct] = useState(null);
  const [paired, setPaired] = useState(null); // {connectionId, machine, os}
  const [f, setF] = useState({ name: "", handle: suggestHandle("", random), intro: "", field: "", persona: "" });
  const [handleTyped, setHandleTyped] = useState(false);
  const [touched, setTouched] = useState(false);
  const [avatarFile, setAvatarFile] = useState(null);
  const [created, setCreated] = useState(null); // the Agent's record
  const [said, setSaid] = useState(null); // {tone, text}
  const [busy, setBusy] = useState(false);
  const [test, setTest] = useState(null); // {state, code?, text?, runId?, unread?}
  const alive = useRef(true);
  const testTimer = useRef(null);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (testTimer.current !== null) clearTimeout(testTimer.current);
    };
  }, []);

  const offered = offeredOf(product);
  const label = productLabel(product) ?? "";
  // The one billing each offered product has in this pass, and the form the service gives it (`FORMS`).
  const [billing, form] = offered ? Object.entries(offered.forms)[0] : [null, null];
  const next = () => setStep(STEPS[STEPS.indexOf(step) + 1]);
  const back = () => {
    setSaid(null);
    const at = STEPS.indexOf(step);
    if (at <= 0 || step === "test") return onBack?.();
    // (A pairing is not stepped back into: going back from the profile starts at the product again.)
    setStep(STEPS[at - 1] === "pair" ? "product" : STEPS[at - 1]);
  };

  // ── the profile: the same rules as any Agent's (AgentForm's validators and limits).
  const name = f.name.trim();
  const persona = personaOf(f.persona);
  const errors = {
    name: agentNameProblem(f.name),
    handle: namePartProblem(f.handle),
    intro: chars(f.intro.trim()) > 40 ? "简介不超过 40 个字" : "",
    field: chars(f.field.trim()) > 20 ? "擅长领域不超过 20 个字" : "",
    persona: chars(persona) > PERSONA_MAX ? `人格文档不超过 ${PERSONA_MAX} 个字` : "",
  };
  const shown = (key) => (touched ? errors[key] : "");
  const set = (key) => (event) => {
    const value = event.target.value;
    setF((cur) => ({ ...cur, [key]: value, ...(key === "name" && !handleTyped ? { handle: suggestHandle(value, random) } : {}) }));
  };
  const profileDone = (event) => {
    event.preventDefault();
    setTouched(true);
    if (Object.values(errors).some(Boolean)) {
      focusInvalid(formRef.current);
      return;
    }
    next();
  };

  // ── 知道了: the Agent is made (exactly `externalAgentCreate`'s fields), its avatar sent, then its test turn.
  const create = async () => {
    if (busy) return;
    setBusy(true);
    setSaid(null);
    const body = { connectionId: paired.connectionId, product, billing, namePart: f.handle, name };
    if (f.intro.trim()) body.intro = f.intro.trim();
    if (f.field.trim()) body.field = f.field.trim();
    if (persona) body.persona = persona;
    try {
      const agent = await routes.create(body);
      let avatarText = null;
      if (alive.current && avatarFile && agent?.id) {
        const upload = await actions.uploadAgentAvatar(agent.id, avatarFile);
        if (!upload.ok) avatarText = upload.text;
      }
      // Held in the store and the records read again even if the card unmounted before creation answered.
      actions.confirmExternalAgent(agent);
      if (!alive.current) return;
      setCreated(agent);
      if (avatarText) setSaid({ tone: "alert", text: `${agent.name ?? name} 已连接，但头像没有上传成功：${avatarText}可以在「编辑」里重新上传。` });
      setStep("test");
      sendTest(agent);
    } catch (err) {
      if (!alive.current) return;
      // Said as creating any Agent says it (`agentErrorText("create")`); the account name taken goes back to where it is typed.
      if (err?.code === "handle_taken") setStep("profile");
      setSaid({ tone: "alert", text: agentErrorText("create", err) });
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  // ── the test turn (`TestTurn`): asked about while `waiting` (the service ends it by its own deadline: `failed`); `answered` is 可回复;
  // `failed` says why and what to do, and 重试 sends a new one. A read that is refused is said too, the run kept: 重试 reads that run again.
  const readTest = async (agent, runId) => {
    try {
      const turn = await routes.testRun(agent.id, runId);
      if (!alive.current) return;
      if (turn?.state === "waiting") {
        setTest({ state: "waiting", runId });
        testTimer.current = setTimeout(() => readTest(agent, runId), pollMs);
      } else if (turn?.state === "answered") setTest({ state: "answered", runId });
      else setTest({ state: "failed", code: typeof turn?.code === "string" ? turn.code : null, runId });
    } catch (err) {
      if (alive.current) setTest({ state: "failed", unread: true, text: `${CONNECT_COPY.testUnread}${commonErrorText(err)}`, runId });
    }
  };
  const sendTest = async (agent = created) => {
    setTest({ state: "waiting" });
    let runId;
    try {
      ({ runId } = await routes.test(agent.id));
    } catch (err) {
      if (alive.current) setTest({ state: "failed", text: commonErrorText(err) });
      return;
    }
    if (alive.current) await readTest(agent, runId);
  };
  const retryTest = () => {
    if (!test?.unread) return sendTest();
    setTest({ state: "waiting", runId: test.runId });
    return readTest(created, test.runId);
  };
  const agentName = created?.name ?? name;
  const openChat = () => {
    dispatch({ type: "nav", replace: true, patch: { agentView: "detail", agentId: created.id, agentTab: "profile", pane: "main" } });
    openAgentChat(state, dispatch, actions, created.conversationId, { replace: true });
  };

  return (
    <section className="page connect-agent" aria-label={CONNECT_COPY.entry}>
      <button type="button" className="back" onClick={back}>
        <ChevronLeft size={20} aria-hidden="true" /> 返回
      </button>
      <header className="profile-head">
        <div>
          <p className="eyebrow">我的 Agent</p>
          <h2>{CONNECT_COPY.entry}</h2>
        </div>
      </header>
      <div className="page-body form">
        {step === "product" && (
          <ul className="member-rows" aria-label={CONNECT_COPY.local}>
            {OFFERED.map((p) => (
              <li key={p.product}>
                <button
                  type="button"
                  className="member-open"
                  onClick={() => {
                    setProduct(p.product);
                    setStep("pair");
                  }}
                >
                  <span className="member-body">
                    <strong>{productLabel(p.product)}</strong>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}

        {step === "pair" && (
          <>
            <h3>{`连接 ${label}`}</h3>
            <PairingStep
              product={product}
              routes={routes}
              pollMs={pollMs}
              onPaired={(p) => {
                if (!alive.current) return;
                setPaired(p);
                next();
              }}
            />
          </>
        )}

        {step === "profile" && (
          <form ref={formRef} onSubmit={profileDone} noValidate>
            {said && <Notice tone="warn">{said.text}</Notice>}
            <div className="field">
              <span className="field-label">头像</span>
              <AvatarEditor id={null} onPick={setAvatarFile} disabled={busy} />
            </div>
            <Field label="名称" error={shown("name")}>
              <input value={f.name} onChange={set("name")} autoComplete="off" placeholder="例如：我的代码助手" />
            </Field>
            <Field label="账号名" hint="2 到 24 位小写字母、数字或下划线，接在你的账号名后面，创建后不可修改" error={shown("handle")}>
              <NamePartInput
                prefix={`${state.account?.handle ?? ""}.`}
                value={f.handle}
                onChange={(event) => {
                  setHandleTyped(true);
                  setF((cur) => ({ ...cur, handle: event.target.value }));
                }}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
              />
            </Field>
            <Field label="简介" error={shown("intro")}>
              <input value={f.intro} onChange={set("intro")} autoComplete="off" />
            </Field>
            <Field label="擅长领域" error={shown("field")}>
              <input value={f.field} onChange={set("field")} autoComplete="off" />
            </Field>
            <Field label="人格文档" hint="决定 Agent 是谁、怎么说话、擅长什么。只影响回复的方式，不授予任何权限。" error={shown("persona")}>
              <textarea rows={8} value={f.persona} onChange={set("persona")} />
            </Field>
            <div className="form-actions">
              <Btn variant="primary" type="submit">
                下一步
              </Btn>
            </div>
          </form>
        )}

        {step === "form" && offered && (
          <section aria-label="能回复谁">
            <h3>能回复谁</h3>
            <p>
              <strong>{FORM_WORDS[form] ?? form}</strong>
            </p>
            {form !== "full" && <Notice tone="info">{CONNECT_COPY.ownerOnlyLine(name)}</Notice>}
            {billing === "subscription" && form === "owner_only" && <p className="muted">{CONNECT_COPY.ownerOnlyHow(name, label, offered.vendor)}</p>}
            {billing === "subscription" && form === "full" && <p className="muted">{CONNECT_COPY.fullHow(name, label, offered.vendor)}</p>}
            <div className="form-actions">
              <Btn variant="primary" onClick={next}>
                下一步
              </Btn>
            </div>
          </section>
        )}

        {step === "notices" && offered && (
          <section aria-label="请先读一下">
            <Notice tone="info">{CONNECT_COPY.connected(name, label, offered.processor)}</Notice>
            {said && (
              <p className="field-msg" role={said.tone}>
                {said.text}
              </p>
            )}
            <div className="form-actions">
              <Btn variant="primary" disabled={busy} onClick={create}>
                {busy ? "连接中…" : "知道了"}
              </Btn>
            </div>
          </section>
        )}

        {step === "test" && test && (
          <section aria-label="测试">
            {said && <Notice tone="warn">{said.text}</Notice>}
            {test.state === "answered" ? (
              <>
                <p className="connect-done" role="status">
                  ✓ {CONNECT_COPY.done(agentName)}
                </p>
                <div className="form-actions">
                  <Btn variant="primary" onClick={openChat}>
                    进入会话
                  </Btn>
                </div>
              </>
            ) : test.state === "failed" ? (
              <>
                <p className="field-msg" role="alert">
                  {test.text ?? testFailureLine(test.code, agentName, label)}
                </p>
                <div className="form-actions">
                  <Btn variant="primary" onClick={retryTest}>
                    重试
                  </Btn>
                  <Btn onClick={() => dispatch({ type: "nav", replace: true, patch: { agentView: "detail", agentId: created.id, agentTab: "profile", pane: "main" } })}>稍后再试</Btn>
                </div>
              </>
            ) : (
              <p className="muted" role="status">
                {CONNECT_COPY.testing}
              </p>
            )}
            <RestartLine agent={agentName} />
          </section>
        )}
      </div>
    </section>
  );
}
