// External Agents (design 2026-12-01 revision 4, §8.1; task W1): 添加 Agent → 「连接我自己的 Agent」. The connect flow, in the design's order:
// (1) the product — 「在我电脑上运行的」 / 「一直在线的助手（预览）」; (2) local: install, the pairing code, the machine's name and the check code (§4.1);
// (3) name, avatar, intro, persona, memory switches; (4) billing (§8.2, exact copy); (5) DeepSeek Harness only: its log switch, off by default;
// (6) the self-check in words — 全部功能, 仅主人, or unconfined with its choice (§4.5); (7) the notices (§8.3), 知道了; (8) the test message and
// ✓ 「连接好了」. `PairingStep` is also the 连接 card's 重新连接 (Agents.jsx): a re-pair of an Agent that exists.
//
// THE WIRE (no route exists in this branch: each is a NEED FOR INTEGRATION of the W1 report, built here against the design's records —
// `external_pairings`, `external_connections`, `external_agents`, migration 086): `CONNECT_ROUTES`, injectable (`routes`) so the page is tested
// against a double. Nothing is switched on: the entry is drawn only where the caller offers it (AgentForm's `connectOffered`), which no page does
// yet. Hosted assistants' steps come after their experiments (E7–E9): their products are listed as 预览 with what each says, not connectable.
import React, { useCallback, useEffect, useRef, useState } from "react";
import { useStore } from "../data/store.jsx";
import { request } from "../api/http.js";
import { PRODUCT_NAME } from "../brand.js";
import { agentErrorText, commonErrorText } from "../data/errorTexts.js";
import { EXTERNAL_COPY, externalFailureLine, productLabel } from "../data/viewmodel.js";
import { agentName as agentNameProblem, namePart as namePartProblem } from "../auth/validation.js";
import { Btn, Field, Notice, Reason, Switch, focusInvalid } from "../ui/primitives.jsx";
import { ChevronLeft } from "../icons.js";
import { AvatarEditor } from "./AvatarEditor.jsx";
import { MEMORY_DEFAULTS, MEMORY_HELPER, MEMORY_KEYS, MEMORY_SWITCHES, NamePartInput, PERSONA_MAX, chars, openAgentChat, personaOf, randomPart, suggestHandle } from "./AgentForm.jsx";

const enc = encodeURIComponent;

/**
 * The connect routes (proposed wire; NEED FOR INTEGRATION — S2 owns pairing and the connection, S8 the Agent's record):
 * - `pair(agentId?)`: POST /api/external/pairings `{agentId?}` → `{code, expiresAt}` — 8 characters, 10 minutes, single use, bound to my session
 *   (§4.1); `agentId` for a re-pair of an Agent that exists (重新连接).
 * - `pairing(code)`: GET /api/external/pairings/:code → `{state: "waiting" | "claimed" | "confirmed" | "expired", machine?, os?, check?,
 *   products?: [{product, version?, form, formWhy?, billingSeen?, processor?}]}` — once the machine claimed it: the name its person gave it, its
 *   system, the 6-digit check code (derived from the code and the key's fingerprint), and the products found with their self-check (§4.5).
 * - `confirm(code, body)`: POST /api/external/pairings/:code/confirm `{contextChoice?}` → `{connectionId}` — only the owner's 确认 binds it;
 *   `contextChoice` (`all` | `owner_words`, §4.5) on a re-pair onto an unconfined product (fix round 1, finding 1).
 * - `create(body)`: POST /api/external/agents `{connectionId, product, namePart, name, intro?, field?, persona?, memory?, memoryAsk?, sharedNotes?,
 *   billing, logs?, contextChoice?}` → the Agent's record as `GET /api/agents` lists it (with `external` and `conversationId`).
 * - `test(agentId)`: POST /api/external/agents/:id/test → `{runId}` — the test turn (authority `test`, §2.3).
 * - `testRun(agentId, runId)`: GET /api/external/agents/:id/test/:runId → `{status: "queued" | "running" | "done" | "failed", error?}`.
 */
export const CONNECT_ROUTES = {
  pair: (agentId = null) => request("POST", "/api/external/pairings", agentId ? { agentId } : {}),
  pairing: (code) => request("GET", `/api/external/pairings/${enc(code)}`),
  confirm: (code, body = {}) => request("POST", `/api/external/pairings/${enc(code)}/confirm`, body),
  create: (body) => request("POST", "/api/external/agents", body),
  test: (agentId) => request("POST", `/api/external/agents/${enc(agentId)}/test`, {}),
  testRun: (agentId, runId) => request("GET", `/api/external/agents/${enc(agentId)}/test/${enc(runId)}`),
};

/** The local family (§9), in the design's order; `native`: a plugin of its own for the site pairs too (§4.6); `billing`: what it may run on (§4.5). */
export const LOCAL_PRODUCTS = Object.freeze([
  { product: "claude_code", billing: ["subscription", "key"], vendor: "Anthropic" },
  { product: "codex", billing: ["subscription", "key"], vendor: "OpenAI" },
  { product: "opencode", billing: ["subscription", "key"], vendor: "OpenAI" },
  { product: "antigravity", billing: ["key"] },
  { product: "deepseek_harness", billing: ["key"], native: true, logs: true },
  { product: "hermes", billing: ["subscription", "key"], vendor: "Nous Research", native: true },
]);
/** The hosted family (预览, §5.2): what each says. Their steps come after E7–E9. */
export const HOSTED_PRODUCTS = Object.freeze([
  { product: "dots", says: "回复要几分钟；Pro 账号在插件审核通过前不能回复" },
  { product: "grok", says: "回复要几分钟；需要在电脑上设一次 Routine" },
  { product: "muse", says: "只在你让 Muse 来看时回复" },
]);

/** The lines of §8.1, §8.2, §8.3 and §4.5 the connect flow says, verbatim where the design gives them. System wording, in no Agent's voice. */
export const CONNECT_COPY = Object.freeze({
  entry: "连接我自己的 Agent",
  local: "在我电脑上运行的",
  hosted: "一直在线的助手（预览）",
  /** §4.1: the owner's question beside the machine's name, the same check code on both screens. */
  check: (check, machine, os) => `电脑上显示的是 ${check} 吗？把「${machine} · ${os}」连接到你的账号？`,
  /** §8.2, exact. */
  billingQuestion: (product) => `你的 ${product} 用什么付费？`,
  subscription: "我的订阅",
  subscriptionNote: "（Pro、Max、Plus 等）",
  subscriptionWhy: (vendor) => `只在你找它时回复。别人找它，先给你留言，你同意后它再回。${vendor} 不允许把订阅给别人用，违反可能被封号。`,
  key: "我自己的 API key 或赠送额度",
  keyWhy: "别人找它也会自动回复，费用记在你的 key 上。",
  billingFoot: `${PRODUCT_NAME} 看不到你的 key，只按你选的来。`,
  /** §4.5, exact: the connect screen of an unconfined product, and its two choices. */
  unconfined: (product) => `还没能确认 ${product} 碰不到你电脑上的文件和命令。你找它时，群里或私信里别人的话也会交给它看，这些话可能诱导它在你的电脑上执行命令或读取文件。`,
  choiceAll: "照常给它看（我知道风险）",
  choiceOwn: "只给它看我自己说的话",
  /** §8.3, exact: the owner, once, at connect. */
  connected: (agent, product, company) =>
    `${agent} 由你自己的 ${product} 回复，和 ${PRODUCT_NAME} 里的 Agent 一样能看到对话、用你的记忆。它读到的内容会交给 ${company}；${product} 也可能有自己的记忆，${PRODUCT_NAME} 管不到那边，也删不掉。`,
  done: "连接好了",
  // ── Not in the design (for the owner's review, listed in the W1 report):
  install: "在电脑上装好 haiyo-connect，然后运行：",
  native: (product) => `或者在 ${product} 的 ${PRODUCT_NAME} 插件里填这个配对码。`,
  codeValid: "配对码 10 分钟内有效，只能用一次。",
  waiting: "等电脑那边配对…",
  expired: "配对码已过期。",
  notThis: "没有连接。请在电脑上重新配对。",
  notFound: (product, machine) => `「${machine}」上没有找到 ${product}。请先在这台电脑上装好 ${product}，再重新配对。`,
  logsLabel: (product) => `让 ${product} 记录 ${PRODUCT_NAME} 的对话日志`,
  logsHint: "默认关闭。打开后，日志只留在你的电脑上。",
  hostedLater: "一直在线的助手还不能连接，开放后会在这里。",
  testing: "正在发一条测试消息…",
  testFailed: "测试消息没有收到回复。",
  testUnread: "还不知道测试消息有没有收到回复。",
  /** A key declared, the self-check not yet agreeing (§2.3: others' calls are 留言 until it reads `key`; fix round 1, finding 7). */
  billingUnverified: (product) => `还没检测到 ${product} 在用 key。检测到之前，别人找它会先给你留言。`,
});

/** The form its experiment earned, as the connect screen says it (§4.5, §8.1 step 6). */
const FORM_WORDS = { full: "全部功能", owner_only: "仅主人", unconfined: "仅主人（还没确认它碰不到电脑上的文件和命令）" };

/** One product's entry (`LOCAL_PRODUCTS`), or null. */
const localOf = (product) => LOCAL_PRODUCTS.find((p) => p.product === product) ?? null;

/** §4.5's sentence for an unconfined product and its two choices (`all` / `owner_words`): the connect flow's step 6 and a re-pair's 确认. */
function ContextChoice({ label, choice, onChoose }) {
  return (
    <fieldset className="form-section connect-choice">
      <legend>{CONNECT_COPY.unconfined(label)}</legend>
      <label className="check">
        <input type="radio" name="context" checked={choice === "all"} onChange={() => onChoose("all")} />
        {CONNECT_COPY.choiceAll}
      </label>
      <label className="check">
        <input type="radio" name="context" checked={choice === "owner_words"} onChange={() => onChoose("owner_words")} />
        {CONNECT_COPY.choiceOwn}
      </label>
    </fieldset>
  );
}

// ───────── (2) pairing, with the check code (§4.1) — also the 连接 card's 重新连接

/**
 * The pairing of a machine: a code to type there, then — once the machine claimed it — the same 6-digit check code on both screens and the
 * owner's 确认, the only act that binds it. `product`: what is being connected (its name in the steps; a native plugin says it can pair too);
 * `agentId`: a re-pair of this Agent (重新连接; an unconfined product's §4.5 choice is asked before 确认 and sent with it).
 * `onPaired({connectionId, machine, os, found})`: bound — `found` is the product's self-check on that machine (a machine without the product is
 * said, never offered to confirm, never bound). Every refusal is said, with a way on.
 */
export function PairingStep({ product, agentId = null, routes = CONNECT_ROUTES, pollMs = 2000, onPaired }) {
  const [pairing, setPairing] = useState(null); // {code, expiresAt}
  const [claim, setClaim] = useState(null); // the claimed answer
  const [line, setLine] = useState(null); // {tone, text}
  const [busy, setBusy] = useState(false);
  const [choice, setChoice] = useState(null); // a re-pair onto an unconfined product: §4.5's choice
  const alive = useRef(true);
  const timer = useRef(null);
  const label = productLabel(product) ?? product;
  const entry = localOf(product);

  const stopPolling = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  };
  const start = useCallback(
    async (nextLine = null) => {
      stopPolling();
      setClaim(null);
      setPairing(null);
      setChoice(null);
      // Clear any previous error (expiry, missing product, failed read) on renewal; 不是 passes its status line explicitly (W1/W2 finishing, E / #8).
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

  // Asked again until the machine claims the code, or it runs out.
  useEffect(() => {
    if (!pairing || claim) return undefined;
    let stopped = false;
    const poll = async () => {
      try {
        const answer = await routes.pairing(pairing.code);
        if (stopped || !alive.current) return;
        if (answer?.state === "claimed") {
          setLine((cur) => (cur?.tone === "alert" ? null : cur));
          setClaim(answer);
          return;
        }
        if (answer?.state === "expired") {
          setLine({ tone: "alert", text: CONNECT_COPY.expired });
          setPairing(null);
          return;
        }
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

  // The product's self-check on the claiming machine, read BEFORE anything is bound (fix round 1, finding 1): a machine without it is said
  // and nothing is offered to confirm. A re-pair (`agentId`) onto an unconfined product asks §4.5's choice here, before 确认 (the new
  // connect flow asks it at its own step 6 and sends it with the Agent).
  const found = claim ? ((Array.isArray(claim.products) ? claim.products : []).find((p) => p?.product === product) ?? null) : null;
  const choiceAsked = agentId !== null && found?.form === "unconfined";
  useEffect(() => {
    if (claim && !found) setLine({ tone: "alert", text: CONNECT_COPY.notFound(label, claim.machine) });
  }, [claim, found, label]);
  const confirm = async () => {
    if (busy || !found || (choiceAsked && choice === null)) return;
    setBusy(true);
    setLine(null);
    try {
      const answer = await routes.confirm(pairing.code, choiceAsked ? { contextChoice: choice } : {});
      // Always report a confirmed pairing, even if unmounted before confirm answered, so a re-pair still updates the store (W1/W2 finishing, C / #3).
      onPaired({ connectionId: answer?.connectionId ?? null, machine: claim.machine, os: claim.os, found });
    } catch (err) {
      if (!alive.current) return;
      if (err?.code === "expired") {
        // (The claim is gone with its code: 确认 is not offered again, a new code is — fix round 1, finding 8.)
        setClaim(null);
        setPairing(null);
        setLine({ tone: "alert", text: CONNECT_COPY.expired });
      } else setLine({ tone: "alert", text: commonErrorText(err) });
    } finally {
      if (alive.current) setBusy(false);
    }
  };
  const notThis = () => start({ tone: "status", text: CONNECT_COPY.notThis });

  return (
    <section className="connect-pairing" aria-label="配对">
      {pairing && !claim && (
        <>
          <p>{CONNECT_COPY.install}</p>
          <pre className="connect-command">
            <code>{`haiyo-connect pair ${pairing.code}`}</code>
          </pre>
          {entry?.native && <p className="muted">{CONNECT_COPY.native(label)}</p>}
          <p className="muted">{CONNECT_COPY.codeValid}</p>
          <p className="muted" role="status">
            {CONNECT_COPY.waiting}
          </p>
        </>
      )}
      {claim && found && (
        <>
          <p className="connect-check" role="status">
            {CONNECT_COPY.check(claim.check, claim.machine, claim.os)}
          </p>
          {choiceAsked && <ContextChoice label={label} choice={choice} onChoose={setChoice} />}
          <div className="stack-actions">
            <Btn variant="primary" disabled={busy || (choiceAsked && choice === null)} onClick={confirm}>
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

// ───────── the flow

const STEPS = ["product", "pair", "profile", "billing", "logs", "form", "notices", "test"];

/**
 * 「连接我自己的 Agent」: the whole flow (§8.1). `routes`: the connect routes (`CONNECT_ROUTES`, or a double); `onBack()`: back to where it was
 * entered (创建 Agent). The Agent is made at 知道了 (step 7) with everything said before; then its test message, and ✓ 「连接好了」.
 */
export function ConnectAgent({ routes = CONNECT_ROUTES, pollMs = 2000, onBack }) {
  const { state, dispatch, actions } = useStore();
  const formRef = useRef(null);
  const [random] = useState(randomPart);
  const [step, setStep] = useState("product");
  const [family, setFamily] = useState("local");
  const [product, setProduct] = useState(null);
  const [paired, setPaired] = useState(null); // {connectionId, machine, os, found}
  const [f, setF] = useState({ name: "", handle: suggestHandle("", random), intro: "", field: "", persona: "", ...MEMORY_DEFAULTS });
  const [handleTyped, setHandleTyped] = useState(false);
  const [touched, setTouched] = useState(false);
  const [avatarFile, setAvatarFile] = useState(null);
  const [billing, setBilling] = useState(null);
  const [logs, setLogs] = useState(false);
  const [choice, setChoice] = useState(null);
  const [created, setCreated] = useState(null); // the Agent's record
  const [said, setSaid] = useState(null); // {tone, text}
  const [busy, setBusy] = useState(false);
  const [test, setTest] = useState(null); // {status, error?, text?, runId?, unread?}
  const alive = useRef(true);
  const testTimer = useRef(null);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (testTimer.current !== null) clearTimeout(testTimer.current);
    };
  }, []);

  const entry = localOf(product);
  const label = productLabel(product) ?? "";
  const found = paired?.found ?? null;
  const keyOnly = entry ? entry.billing.length === 1 && entry.billing[0] === "key" : false;
  // The steps this product has: billing only where there is a choice (key-only products read `key` by construction), logs for DSH alone.
  const steps = STEPS.filter((s) => (s !== "billing" || !keyOnly) && (s !== "logs" || entry?.logs));
  const next = () => setStep(steps[steps.indexOf(step) + 1]);
  const back = () => {
    setSaid(null);
    const at = steps.indexOf(step);
    if (at <= 0 || step === "test") return onBack?.();
    // (A pairing is not stepped back into: going back from the profile starts at the product again.)
    setStep(steps[at - 1] === "pair" ? "product" : steps[at - 1]);
  };

  // ── (3) the profile: the same rules as any Agent's (AgentForm's validators and limits).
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
  const setSwitch = (key) => (event) => {
    const value = event.target.checked;
    setF((cur) => ({ ...cur, [key]: value }));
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

  // ── (7) 知道了: the Agent is made, its avatar sent, then (8) its test message.
  const create = async () => {
    if (busy) return;
    setBusy(true);
    setSaid(null);
    const body = { connectionId: paired.connectionId, product, namePart: f.handle, name, billing: keyOnly ? "key" : billing };
    if (f.intro.trim()) body.intro = f.intro.trim();
    if (f.field.trim()) body.field = f.field.trim();
    if (persona) body.persona = persona;
    for (const key of MEMORY_KEYS) if (f[key] !== MEMORY_DEFAULTS[key]) body[key] = f[key];
    if (entry?.logs) body.logs = logs;
    if (found?.form === "unconfined") body.contextChoice = choice;
    try {
      const agent = await routes.create(body);
      let avatarText = null;
      if (alive.current && avatarFile && agent?.id) {
        const upload = await actions.uploadAgentAvatar(agent.id, avatarFile);
        if (!upload.ok) avatarText = upload.text;
      }
      // Keep the confirmed Agent record in the store and refresh even if the connect page unmounted before create answered (W1/W2 finishing, C / #3).
      actions.confirmExternalAgent(agent);
      if (!alive.current) return;
      setCreated(agent);
      if (avatarText) setSaid({ tone: "alert", text: `Agent 已连接，但头像没有上传成功：${avatarText}可以在「编辑」里重新上传。` });
      setStep("test");
      sendTest(agent);
    } catch (err) {
      if (!alive.current) return;
      // Said as creating any Agent says it (`agentErrorText("create")`: handle_taken, agent_limit, …; fix round 1, finding 8); the account
      // name taken goes back to where it is typed.
      if (err?.code === "handle_taken") setStep("profile");
      setSaid({ tone: "alert", text: agentErrorText("create", err) });
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  // ── (8) the test message: sent, then its run asked about while it is queued or running (fix round 1, finding 5). Any other state is an
  // end: done, or failed / cancelled / one this page does not know — said, and 重试 sends a new test. A read that is refused is said too
  // (not known whether it answered), the run kept: 重试 reads that same run again, it sends no second test.
  const readTest = async (agent, runId) => {
    try {
      const run = await routes.testRun(agent.id, runId);
      if (!alive.current) return;
      if (run?.status === "queued" || run?.status === "running") {
        setTest({ status: run.status, runId });
        testTimer.current = setTimeout(() => readTest(agent, runId), pollMs);
      } else if (run?.status === "done") setTest({ status: "done", runId });
      else setTest({ status: "failed", error: typeof run?.error === "string" ? run.error : null, runId });
    } catch (err) {
      if (alive.current) setTest({ status: "failed", unread: true, text: `${CONNECT_COPY.testUnread}${commonErrorText(err)}`, runId });
    }
  };
  const sendTest = async (agent = created) => {
    setTest({ status: "queued" });
    let runId;
    try {
      ({ runId } = await routes.test(agent.id));
    } catch (err) {
      if (alive.current) setTest({ status: "failed", text: commonErrorText(err) });
      return;
    }
    if (alive.current) await readTest(agent, runId);
  };
  const retryTest = () => {
    if (!test?.unread) return sendTest();
    setTest({ status: "queued", runId: test.runId });
    return readTest(created, test.runId);
  };
  // (重试 is always offered here: the words say so.)
  const testLine = (run) =>
    run.text ?? (Object.hasOwn(EXTERNAL_COPY.failed, run.error ?? "") ? externalFailureLine(run.error, created?.name ?? name, label, true) : CONNECT_COPY.testFailed);
  const openChat = () => {
    dispatch({ type: "nav", replace: true, patch: { agentView: "detail", agentId: created.id, agentTab: "profile", pane: "main" } });
    openAgentChat(state, dispatch, actions, created.conversationId, { replace: true });
  };

  const company = found?.processor ?? EXTERNAL_COPY.someCompany(label);
  const formOk = found && (found.form !== "unconfined" || choice !== null);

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
          <>
            <div className="pills" role="tablist" aria-label="哪一种">
              {[
                ["local", CONNECT_COPY.local],
                ["hosted", CONNECT_COPY.hosted],
              ].map(([id, text]) => (
                <button key={id} type="button" role="tab" aria-selected={family === id} className={family === id ? "active" : ""} onClick={() => setFamily(id)}>
                  {text}
                </button>
              ))}
            </div>
            {family === "local" ? (
              <ul className="member-rows" aria-label={CONNECT_COPY.local}>
                {LOCAL_PRODUCTS.map((p) => (
                  <li key={p.product}>
                    <button
                      type="button"
                      className="member-open"
                      onClick={() => {
                        setProduct(p.product);
                        setBilling(null);
                        setChoice(null);
                        setLogs(false);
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
            ) : (
              <>
                <ul className="member-rows" aria-label={CONNECT_COPY.hosted}>
                  {HOSTED_PRODUCTS.map((p) => (
                    <li key={p.product}>
                      <div className="member-body">
                        <strong>{productLabel(p.product)}</strong>
                        <p className="muted">{p.says}</p>
                      </div>
                    </li>
                  ))}
                </ul>
                <Reason>{CONNECT_COPY.hostedLater}</Reason>
              </>
            )}
          </>
        )}

        {step === "pair" && (
          <>
            <h3>{`连接 ${label}`}</h3>
            {said && <p className="field-msg" role={said.tone}>{said.text}</p>}
            <PairingStep
              product={product}
              routes={routes}
              pollMs={pollMs}
              onPaired={(p) => {
                if (!alive.current) return;
                // (Only a machine with the product is ever bound: PairingStep says the rest before 确认.) What this pairing's self-check
                // decides is chosen again for it: the log consent, off by default, and §4.5's choice (fix round 1, finding 4).
                setPaired(p);
                setLogs(false);
                setChoice(null);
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
            <fieldset className="form-section">
              <legend>记忆</legend>
              <div className="field">
                <Switch checked={f.memory} onChange={setSwitch("memory")} label="记忆" hint={MEMORY_HELPER} hintClass="field-hint" />
              </div>
              <fieldset className="memory-switches" disabled={!f.memory}>
                {MEMORY_SWITCHES.map(([key, text, hint]) => (
                  <div className="field" key={key}>
                    <Switch checked={f[key]} onChange={setSwitch(key)} label={text} hint={hint} hintClass="field-hint" />
                  </div>
                ))}
              </fieldset>
            </fieldset>
            <div className="form-actions">
              <Btn variant="primary" type="submit">
                下一步
              </Btn>
            </div>
          </form>
        )}

        {step === "billing" && (
          <fieldset className="form-section connect-billing">
            <legend>{CONNECT_COPY.billingQuestion(label)}</legend>
            <label className="check">
              <input type="radio" name="billing" checked={billing === "subscription"} onChange={() => setBilling("subscription")} />
              <span>
                <strong>{CONNECT_COPY.subscription}</strong>
                {CONNECT_COPY.subscriptionNote}
              </span>
            </label>
            <p className="field-hint">{CONNECT_COPY.subscriptionWhy(entry?.vendor ?? label)}</p>
            <label className="check">
              <input type="radio" name="billing" checked={billing === "key"} onChange={() => setBilling("key")} />
              <strong>{CONNECT_COPY.key}</strong>
            </label>
            <p className="field-hint">{CONNECT_COPY.keyWhy}</p>
            <p className="muted">{CONNECT_COPY.billingFoot}</p>
            <div className="form-actions">
              <Btn variant="primary" disabled={billing === null} onClick={next}>
                下一步
              </Btn>
            </div>
          </fieldset>
        )}

        {step === "logs" && (
          <>
            <div className="field">
              <Switch checked={logs} onChange={(event) => setLogs(event.target.checked)} label={CONNECT_COPY.logsLabel(label)} hint={CONNECT_COPY.logsHint} hintClass="field-hint" />
            </div>
            <div className="form-actions">
              <Btn variant="primary" onClick={next}>
                下一步
              </Btn>
            </div>
          </>
        )}

        {step === "form" && found && (
          <section aria-label="能回复谁">
            <h3>能回复谁</h3>
            <p>
              <strong>{FORM_WORDS[found.form] ?? found.form}</strong>
            </p>
            {found.formWhy && <Reason>{found.formWhy}</Reason>}
            {found.form !== "full" && <Notice tone="info">{EXTERNAL_COPY.ownerOnly}</Notice>}
            {(keyOnly ? "key" : billing) === "key" && found.billingSeen === "subscription" && <Notice tone="warn">{EXTERNAL_COPY.billingMismatch(label)}</Notice>}
            {/* (§2.3: a key runs others' calls only once the self-check reads `key`; key-only products read it by construction.) */}
            {!keyOnly && billing === "key" && found.billingSeen !== "key" && found.billingSeen !== "subscription" && (
              <Notice tone="info">{CONNECT_COPY.billingUnverified(label)}</Notice>
            )}
            {found.form === "unconfined" && <ContextChoice label={label} choice={choice} onChoose={setChoice} />}
            <div className="form-actions">
              <Btn variant="primary" disabled={!formOk} onClick={next}>
                下一步
              </Btn>
            </div>
          </section>
        )}

        {step === "notices" && (
          <section aria-label="请先读一下">
            <Notice tone="info">{CONNECT_COPY.connected(name, label, company)}</Notice>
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
            {test.status === "done" ? (
              <>
                <p className="connect-done" role="status">
                  ✓ {CONNECT_COPY.done}
                </p>
                <div className="form-actions">
                  <Btn variant="primary" onClick={openChat}>
                    进入会话
                  </Btn>
                </div>
              </>
            ) : test.status === "failed" ? (
              <>
                <p className="field-msg" role="alert">
                  {testLine(test)}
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
          </section>
        )}
      </div>
    </section>
  );
}
