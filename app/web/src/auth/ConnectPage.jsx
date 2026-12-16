// /connect: an assistant in a vendor's cloud (Claude, ChatGPT, …) asks to connect, and the signed-in owner says yes with one Agent, or no
// (docs/design/2026-12-13-haiyo-mcp-connector.md, "First slice, 2026-12-16"; the service's agents/external/cloud/oauth.ts). The assistant's
// sign-in sends the browser here with a handle after the `#`, which no server sees; the page asks the service what it stands for.
// It stands outside the app on purpose: no data layer runs, nothing anybody wrote is loaded, and the only words on it are Haiyo's own, the
// product's name as the SITE knows it (never what the caller calls itself), the host the browser goes back to, and the owner's Agents.
// Nothing connects without a press on this page, and the address it goes to afterwards comes from the service alone.
import React, { useEffect, useRef, useState } from "react";
import { PRODUCT_NAME } from "../brand.js";
import { agentErrorText, commonErrorText } from "../data/errorTexts.js";
import { randomPart, suggestHandle } from "../pages/agentHandle.js";
import { Btn, Field, Notice } from "../ui/primitives.jsx";
import { AuthCard, Loading } from "./screens.jsx";
import { agentName as agentNameProblem } from "./validation.js";

export const CONNECT_PAGE_COPY = Object.freeze({
  title: (product) => `把 ${product} 连到 ${PRODUCT_NAME}？`,
  lead: (product) => `连上后，${product} 是你的一位 Agent，在和你的私聊里回复你。`,
  sees: (product, company) => `${product} 能看到你在这个私聊里写的话，${company} 会按自己的规则处理和保存。`,
  never: (product) => `别人写的话、你的其他聊天，${product} 都看不到。`,
  looks: (product) => `${product} 不会一直守着：你在 ${product} 里让 ${product} 看看 ${PRODUCT_NAME}，才会来回复。用的是你自己的 ${product} 额度。`,
  /** (MCP 2026-07-28, "Localhost Redirect URI Risks": the host is shown; and what to do when the question came out of nowhere.) */
  back: (host) => `按下后会回到 ${host}。如果不是你刚才点的连接，请按「取消」。`,
  which: "用哪一位 Agent？",
  keep: (agent) => `接着用 ${agent}`,
  replace: (agent) => `接着用 ${agent}（现在的连接会断开，换成这一个）`,
  fresh: "新建一位",
  name: "名字",
  yes: "连接",
  no: "取消",
  leaving: (product) => `正在回到 ${product}…`,
  goneTitle: "这个连接请求不能用了",
  gone: "可能是过了 10 分钟，或者已经用过。请回到你的助手里，重新点一次连接。",
  home: `打开 ${PRODUCT_NAME}`,
});
const FRESH = "fresh";

/**
 * `handle`: what came after the `#` ("" for none); `api`: the routes; `go(url)`: where the browser goes once it is answered; `onHome`: to the
 * app.
 */
export function ConnectPage({ api, handle, go = (url) => window.location.assign(url), onHome }) {
  const [asked, setAsked] = useState(null); // what the service says is asked
  const [gone, setGone] = useState(false);
  const [failed, setFailed] = useState(null); // the question could not be read: why
  const [choice, setChoice] = useState(FRESH);
  const [name, setName] = useState("");
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const [left, setLeft] = useState(false);
  const alive = useRef(true);

  const refused = (err, text) => {
    if (err?.code === "connect_gone") setGone(true);
    else setProblem(text);
  };
  const load = () => {
    setFailed(null);
    api.getConnectRequest(handle).then(
      (view) => {
        if (!alive.current) return;
        setAsked(view);
        setName(view.name);
        // The one that was connected before and is not now is most likely what is meant; a live connection is never replaced unasked.
        setChoice(view.agents.find((a) => !a.connected)?.id ?? FRESH);
      },
      (err) => {
        if (!alive.current) return;
        if (err?.code === "connect_gone") setGone(true);
        // No such route: the site opens no assistant this way, and /connect is an address like any other it does not know. Nothing on
        // this page may say otherwise.
        else if (err?.status === 404) onHome();
        else setFailed(commonErrorText(err));
      },
    );
  };
  useEffect(() => {
    alive.current = true;
    // (Asked even with no handle: only the service knows whether there is anything here at all.)
    load();
    return () => {
      alive.current = false;
    };
  }, [handle]);

  /** A new Agent's account name is made from its name; one that is taken already is made again with letters of its own. */
  const approve = async () => {
    if (choice !== FRESH) return api.approveConnect(handle, { agentId: choice });
    const random = randomPart();
    try {
      return await api.approveConnect(handle, { name: name.trim(), namePart: suggestHandle(name, random) });
    } catch (err) {
      if (err?.code !== "handle_taken") throw err;
      return api.approveConnect(handle, { name: name.trim(), namePart: `agent_${random}` });
    }
  };
  const answer = async (work) => {
    if (busy) return;
    setBusy(true);
    setProblem("");
    try {
      const { redirect } = await work();
      if (!alive.current) return;
      setLeft(true);
      go(redirect);
    } catch (err) {
      if (alive.current) refused(err, agentErrorText("create", err));
    } finally {
      if (alive.current) setBusy(false);
    }
  };
  const onSubmit = (event) => {
    event.preventDefault();
    const wrong = choice === FRESH ? agentNameProblem(name) : "";
    if (wrong) return setProblem(wrong);
    return answer(approve);
  };

  if (gone) {
    return (
      <AuthCard title={CONNECT_PAGE_COPY.goneTitle} lead={CONNECT_PAGE_COPY.gone}>
        <Btn className="auth-submit" onClick={onHome}>
          {CONNECT_PAGE_COPY.home}
        </Btn>
      </AuthCard>
    );
  }
  if (failed) {
    return (
      <AuthCard title="没能读到连接请求">
        <Notice tone="warn">{failed}</Notice>
        <Btn variant="primary" className="auth-submit" onClick={load}>
          重试
        </Btn>
      </AuthCard>
    );
  }
  if (!asked) return <Loading />;
  const { name: product, host, processor, agents } = asked;
  return (
    <AuthCard title={CONNECT_PAGE_COPY.title(product)} lead={CONNECT_PAGE_COPY.lead(product)}>
      <ul className="plain-list">
        <li>{CONNECT_PAGE_COPY.sees(product, processor)}</li>
        <li>{CONNECT_PAGE_COPY.never(product)}</li>
        <li>{CONNECT_PAGE_COPY.looks(product)}</li>
      </ul>
      <form onSubmit={onSubmit} noValidate>
        {agents.length > 0 && (
          <fieldset className="connect-which" disabled={busy || left}>
            <legend>{CONNECT_PAGE_COPY.which}</legend>
            {[...agents.map((a) => [a.id, a.connected ? CONNECT_PAGE_COPY.replace(a.name) : CONNECT_PAGE_COPY.keep(a.name)]), [FRESH, CONNECT_PAGE_COPY.fresh]].map(([id, label]) => (
              <label key={id}>
                <input type="radio" name="agent" value={id} checked={choice === id} onChange={() => (setChoice(id), setProblem(""))} />
                <span>{label}</span>
              </label>
            ))}
          </fieldset>
        )}
        {choice === FRESH && (
          <Field label={CONNECT_PAGE_COPY.name}>
            <input value={name} onChange={(event) => (setName(event.target.value), setProblem(""))} autoComplete="off" disabled={busy || left} />
          </Field>
        )}
        {problem && (
          <p className="field-msg" role="alert">
            {problem}
          </p>
        )}
        <p className="muted">{CONNECT_PAGE_COPY.back(host)}</p>
        <Btn variant="primary" type="submit" className="auth-submit" disabled={busy || left}>
          {left ? CONNECT_PAGE_COPY.leaving(product) : CONNECT_PAGE_COPY.yes}
        </Btn>
        <Btn className="auth-submit" disabled={busy || left} onClick={() => answer(() => api.denyConnect(handle))}>
          {CONNECT_PAGE_COPY.no}
        </Btn>
      </form>
    </AuthCard>
  );
}
