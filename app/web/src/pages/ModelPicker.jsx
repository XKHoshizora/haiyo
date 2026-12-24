import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import { PRODUCT_NAME } from "../brand.js";
import { providerAbilities } from "../data/model.js";
import { useStore } from "../data/store.jsx";
import { MODEL_GONE, modelUnavailableText } from "../data/errorTexts.js";
import { Btn, Notice, Reason } from "../ui/primitives.jsx";
import { ModelBrand } from "../ui/ModelBrand.jsx";
import { abilityMarks, PRICE_TEXT, reportedOf } from "../ui/ModelMarks.jsx";
import { brandOf, brandOfProvider } from "../ui/modelBrands.js";
import { rowDescription, ModelSelect } from "./ModelSelect.jsx";
import { refusalText, settled, useAction } from "./useAction.js";

/** The reasoning levels in the service's order, and how the form says them. */
export const LEVELS = [
  ["none", "不思考"],
  ["low", "低"],
  ["medium", "中"],
  ["high", "高"],
  ["xhigh", "很高"],
  ["max", "最高"],
];
const ALL_LEVELS = LEVELS.map(([id]) => id);
export const levelLabel = (level) => LEVELS.find(([id]) => id === level)?.[1] ?? level;

/**
 * An Agent's effective level on a model that lists `levels`: `wanted` (its saved level) when listed, else the nearest listed
 * level below it, or the lowest when all of them are higher. The service's rule (app/service/src/models/resolve.ts `callLevel`: what a reply runs at),
 * said once here for everything that shows or carries a level: the Agent's page, its form, and a model switched in a chat.
 */
export function effectiveLevel(levels, wanted) {
  for (let i = ALL_LEVELS.indexOf(wanted); i >= 0; i -= 1) if (levels.includes(ALL_LEVELS[i])) return ALL_LEVELS[i];
  return ALL_LEVELS.find((level) => levels.includes(level)) ?? "none";
}

/**
 * The levels a provider model on `protocol` that lists `listed` can RUN at: each listed level as its protocol sends it,
 * once. Gemini has no 最高 (it is sent as 很高), so there the top offered and shown is 很高; Chat Completions takes 最高 (OpenAI's
 * `reasoning_effort: max`) from a model that lists it. The service's rule (app/service/src/models/resolve.ts `sentLevel`,
 * `sendableLevels`; a site model's list arrives already so from `GET /api/models`): nothing here offers or shows a level no reply is
 * made at. For a provider model `protocol` is the interface it is called through (`via`), which is not always the provider's first one.
 */
const NO_MAX = ["gemini"];
export function sendableLevels(protocol, listed, alwaysThinks = false) {
  const sent = listed.map((level) => (level === "max" && NO_MAX.includes(protocol) ? "xhigh" : level));
  // Older catalogues and provider editors dropped off from every list, so off is offered unless the catalogue says of the model itself
  // that nothing stops it thinking (`alwaysThinks`): then its lowest level stands for it (the service's rule).
  const positive = ALL_LEVELS.filter((l) => l !== "none" && sent.includes(l));
  return alwaysThinks && positive.length > 0 ? positive : ["none", ...positive];
}

/**
 * The levels of a provider model that reasons and lists none of its own: every level — but on Chat Completions not 最高, which many
 * vendors' compatible endpoints do not know (one refuses the whole call). The service's rule (models/resolve.ts `unlistedLevels`).
 */
// …unless the catalogue says the model itself has 最高 (`reportedLevels`, read by the service each time the model is shown).
export const unlistedLevels = (protocol, reported) =>
  protocol === "openai_chat" && !reported?.includes("max") ? ALL_LEVELS.filter((l) => l !== "max") : ALL_LEVELS;

export const PRIVACY_TEXT = "你和这个 Agent 的对话内容，包括发给 Agent 的图片、录音和文件，会发送给所选模型的服务商。";

/** A model choice as a `<select>` value: the same choice always gives the same key ("" for none). */
export const modelKey = (model) =>
  !model ? "" : JSON.stringify(model.source === "site" ? ["site", model.id] : ["provider", model.providerId, model.model]);

/** A site model by its id: one offered, or one taken off the shelf that an Agent may still use (`offShelfModels`); undefined: neither. */
export const siteModelOf = (state, id) => state.siteModels.find((m) => m.id === id) ?? (state.offShelfModels ?? []).find((m) => m.id === id);

/** What a model is called on screen: a site model's label, a provider model's name (after its provider's, when known). */
export function modelLabel(state, model) {
  if (!model) return null;
  if (model.source === "site") return siteModelOf(state, model.id)?.label ?? model.id;
  const provider = state.providers[model.providerId];
  return provider ? `${provider.name} · ${model.model}` : model.model;
}

/** The brand of a chosen model, for its mark: a site model by its id, then its label; a provider model by its name; else null. */
export function modelLab(state, model) {
  if (!model) return null;
  if (model.source === "site") {
    const site = siteModelOf(state, model.id);
    return brandOf(model.id) ?? brandOf(site?.label);
  }
  return brandOf(model.model);
}

/** What a model is called where it is switched (the header, the details panel): a site model's label, a provider model's name. */
export function modelName(state, model) {
  if (model?.source === "site") return siteModelOf(state, model.id)?.label ?? model.id;
  if (model?.source === "provider") return model.model;
  return null;
}

/**
 * The level an Agent runs at, for its page: `effectiveLevel` on what its model lists as far as this client holds (the site's
 * models; my providers once read) — its saved level while that is not known (a model that is gone, providers not read yet).
 */
export function agentLevel(state, agent, wanted = agent.reasoning) {
  const levels = agentLevels(state, agent);
  return levels ? effectiveLevel(levels, wanted) : wanted;
}

/** The levels an Agent's model lists, as far as this client holds them; null while that is not known — its model is not held, or no enabled interface serves it, so that no interface's limits decide the level it shows. */
export function agentLevels(state, agent) {
  const { site, offShelf, providers } = modelChoices(state);
  const key = modelKey(agent.model);
  const listed = key === "" ? null : [...site, ...offShelf, ...providers.flatMap((p) => p.models)].find((c) => c.key === key);
  return listed ? listed.levels : null;
}

/**
 * Whether an Agent's model can think at all, as far as this client holds it (only then are the levels of its replies for others
 * and its proactive ones said): more than 不思考 listed; for a held provider model that lost its route (no levels known: `agentLevels`),
 * whether it reasons — its levels then show as saved, as its main level does.
 */
export function agentThinks(state, agent) {
  const levels = agentLevels(state, agent);
  if (levels) return levels.some((level) => level !== "none");
  const model = agent.model?.source === "provider" ? state.providers[agent.model.providerId]?.models.find((m) => m.name === agent.model.model) : null;
  return Boolean(model && providerAbilities(model).reasoning && modelUnavailableText(model.unavailable, model.declared));
}

/** A level as the line under a reply says it: 不思考, or 思考：中. */
export const levelPhrase = (level) => (level === "none" ? "不思考" : `思考：${levelLabel(level)}`);

const lower = (text) => String(text ?? "").toLowerCase();

/**
 * What can be chosen now: the site's models and each of my providers with its models. Each choice is
 * `{key, model, label, paid, levels, usable}`: `levels` the reasoning levels it allows (null for a model that is
 * called through no interface, whose levels are not known); a provider model whose
 * context is not larger than the output limit its calls get cannot be used (the service refuses it), nor can one that no
 * interface the provider has enabled serves (design 2026-12-04 §3: `unavailable`). For the picker's
 * row each also has `name`, `brand`, `marks` (不花点数 / 免费 / 需余额 for a site model by its tier, then what the service reports (src/ui/ModelMarks.jsx):
 * 看图 `vision`, 思考 when it can think, 工具 by the table's one rule — a site model's own `tools`; a provider model's stored `tools`, else what was learned of them on the interface it is called through (`learnedTools`), else what the catalogue reports), `terms` (what a search finds it by: its name, its id or its provider's name) and,
 * when it cannot be used, `reason` (the sentence of §9 for a model that is unavailable).
 * `first`: the key of the model a new Agent starts on — the site's first in its operator's own order, else the first of mine that can be
 * used; "" when there is none.
 * `offShelf`: the site's models taken off the shelf, as choices of their own (`offShelf: true`) — never offered (`choiceList` keeps one
 * only as an Agent's current model, which goes on with it).
 */
export function modelChoices(state) {
  const limit = state.providerDefaults?.maxOutputTokens ?? 0;
  const siteChoice = (m) => {
    const model = { source: "site", id: m.id };
    const paid = m.tier === "paid";
    const name = m.label ?? m.id;
    const marks = [m.tier, ...abilityMarks({ ...reportedOf(m), reportedTools: undefined, vision: m.vision, pdf: m.pdf, reasoning: m.reasoning.length > 0, tools: m.tools })];
    return {
      key: modelKey(model),
      model,
      label: `${name} · ${PRICE_TEXT[m.tier]}`,
      tier: m.tier,
      name,
      brand: brandOf(m.id) ?? brandOf(m.label),
      canDraw: m.tools !== false,
      marks,
      terms: [lower(name), lower(m.id), ...[m.vendor, m.standInVendor].filter(Boolean).map(lower)],
      // Who people's words go to on it (the service's `vendor`): said under its name.
      processor: m.vendor ?? null,
      standInVendor: m.standInVendor,
      replacedBy: m.replacedBy,
      trains: m.trains === true,
      paid,
      levels: m.reasoning.length ? m.reasoning : ["none"],
      // The most one reply to someone else can cost at each level it runs (the service's, for the hint under the levels for others).
      othersCeiling: m.othersCeiling ?? null,
      usable: true,
    };
  };
  // Keep the site's order within each group. A person out of points can still switch to the first choices.
  const site = state.siteModels.slice().sort((a, b) => Number(b.tier === "none") - Number(a.tier === "none")).map(siteChoice);
  const offShelf = (state.offShelfModels ?? []).map((m) => ({ ...siteChoice(m), offShelf: true }));
  const providers = Object.values(state.providers).map((p) => ({
    id: p.id,
    name: p.name,
    brand: brandOfProvider(p),
    models: p.models.map((m) => {
      const model = { source: "provider", providerId: p.id, model: m.name };
      // A blank choice has a real size too. Older answers sent only the stored number.
      const room = m.effectiveContextTokens ?? m.contextTokens;
      const tooSmall = Number.isFinite(room) && room <= limit;
      // The interface it is called through (`via`); an answer of before several interfaces has the provider's one protocol only.
      const via = m.via ?? p.protocol;
      // Why it cannot be called at all, as the service says it (null: it can).
      const why = modelUnavailableText(m.unavailable, m.declared);
      // The owner's list, else the catalogue's own list, else the protocol's. A model with no route
      // has no level to speak of, so its Agent still shows the level it was saved with.
      const abilities = providerAbilities(m);
      const listed = m.reasoningLevels ?? m.reportedLevels ?? unlistedLevels(via);
      const levels = why ? null : !abilities.reasoning ? ["none"] : sendableLevels(via, listed, m.alwaysThinks);
      // 工具 by the table's one rule (src/ui/ModelMarks.jsx): the owner's own setting, else what was learned on the interface
      // it is called through (what a migrated model's `tools` became: §1), else what the catalogue reports.
      const marks = abilityMarks({ ...reportedOf(m), ...abilities, tools: m.tools ?? m.learnedTools });
      return {
        key: modelKey(model),
        model,
        label: tooSmall ? `${m.name}（上下文太小）` : m.name,
        name: m.name,
        brand: brandOf(m.name),
        // As on the service: a provider model whose tools are still unknown gets to try.
        canDraw: (m.tools ?? m.learnedTools) !== false,
        marks,
        terms: [lower(m.name), lower(p.name)],
        ...(why ? { unavailable: true, reason: why } : tooSmall ? { reason: "上下文太小" } : {}),
        paid: false,
        levels,
        usable: !tooSmall && !why,
      };
    }),
  }));
  // There is something to show: a model that can be chosen, or one that cannot with the sentence that says why (so that the
  // picker keeps the rows that tell the owner what to do, instead of a notice that only offers to add a provider).
  const any = site.length > 0 || providers.some((p) => p.models.some((m) => m.usable || m.unavailable));
  const first = state.siteModels.length > 0 ? siteChoice(state.siteModels[0]).key : (providers.flatMap((p) => p.models).find((m) => m.usable)?.key ?? "");
  return { site, offShelf, providers, any, first };
}

/** A choice offered as a row of the picker (`ModelSelect`): its name, brand, marks and words it is found by; one that cannot be used says why. */
const rowOfChoice = (choice) => ({
  key: choice.key,
  name: choice.name,
  brand: choice.brand,
  marks: choice.marks,
  terms: choice.terms ?? [lower(choice.name)],
  disabled: !choice.usable,
  reason: choice.reason ?? null,
  // A site model's vendor: said under its name (`rowDescription`).
  processor: choice.processor ?? null,
  standInVendor: choice.standInVendor,
  trains: choice.trains === true,
});

/** What the site's own models are called in the picker: its first tab. */
export const SITE_GROUP_LABEL = `${PRODUCT_NAME} 提供`;

/**
 * The picker's groups (its rail's tabs) in the order the Agent form always had: the site's models, Haiyo 提供 (or what it says
 * when the site's models cannot be read or are none; its source's logo the app's own), then one
 * group per provider, 我的供应商 · <name> (its tab named by the provider, with its brand's logo), or one 我的供应商 saying there is none, or
 * that they cannot be read. Only what is offered is listed: a
 * current model no longer offered (a site model taken off the shelf, one gone) has no row; the picker's button still names it.
 * `sources`: `useModelSources()` (its `choices.site` may be narrowed).
 */
export function pickerGroups(sources) {
  const { site, providers } = sources.choices;
  const siteGroup = { id: "site", label: SITE_GROUP_LABEL, logo: "site", empty: sources.modelsKnown ? "尚未开放" : "暂时读取不到", options: sources.modelsKnown ? site.map(rowOfChoice) : [] };
  if (!sources.providersKnown || providers.length === 0) {
    return [siteGroup, { id: "providers", label: "我的供应商", empty: sources.providersKnown ? "还没有添加供应商" : "暂时读取不到", options: [] }];
  }
  return [
    siteGroup,
    ...providers.map((p) => ({ id: `provider:${p.id}`, label: `我的供应商 · ${p.name}`, name: p.name, brand: p.brand, empty: "没有可选的模型", options: p.models.map(rowOfChoice) })),
  ];
}

/**
 * The choices of a form as one list: what can be chosen, and before it the Agent's current model when it cannot be
 * chosen any more (no longer offered, or too small), so that keeping it is still possible (`stale: true`). A current model
 * that is still listed but that no enabled interface serves is its own row of its provider's group, and that row is the
 * one row for it: disabled, with the sentence that says why (`stale: true, listed: true`, so it leads nothing), and
 * offering the Agent's saved level alone, so that keeping it is still possible and saving another field leaves it alone.
 * A current site model taken off the shelf is not gone: it leads the list as it is (`kept: true` — usable, its own levels and marks, 帮我起草
 * on it), said as kept (`KEPT_NOTE`), and still `stale`: it is no new choice, so it is never sent as one.
 */
export const KEPT_NOTE = "当前，已下架，可继续用";
export function choiceList(sources, current = null, currentReasoning = "none") {
  const offered = [...sources.choices.site, ...sources.choices.providers.flatMap((p) => p.models)];
  const key = modelKey(current);
  const usable = offered.filter((c) => c.usable);
  if (!current || usable.some((c) => c.key === key)) return usable;
  const kept = current.source === "site" ? (sources.choices.offShelf ?? []).find((c) => c.key === key) : undefined;
  if (kept) return [{ ...kept, label: `${kept.name}（${KEPT_NOTE}）`, stale: true, kept: true }, ...usable];
  const levels = ALL_LEVELS.filter((l) => l === "none" || l === currentReasoning);
  const label = `${sources.labelOf(current)}（当前，已不可用）`;
  const listed = offered.find((c) => c.key === key && c.unavailable);
  // (Its `label` is what the closed picker says, and the row when it leads the list: its provider's name, and that it cannot be used now.)
  if (listed) return [{ ...listed, label, levels, stale: true, listed: true }, ...usable];
  return [{ key, model: current, label, brand: sources.brandOf(current), terms: [lower(label)], paid: false, levels, usable: true, stale: true }, ...usable];
}

/**
 * Loads what the picker offers (the site's models, my providers, my usage for the balance) when a form opens — or, with
 * `load: false`, once `load` turns true (a picker that reads them only when it is first opened) — and says how far that
 * got: `status` "loading" | "ready"; `nothing` once it is known that no model at all can be chosen.
 * `refresh` (a picker that reads them afresh EACH time it opens: its count of openings, 0 before the first): every new value reads all
 * of them again, and nothing is ready — nothing can be chosen — until this opening's own read of my providers and of the site's models
 * has answered (a model taken off the shelf since the last opening is never offered from what that one read).
 */
export function useModelSources({ load = true, refresh = 0 } = {}) {
  const { state, actions } = useStore();
  const [providers, setProviders] = useState("loading");
  const [models, setModels] = useState("loading");
  // The opening (`refresh`) the reads under way or done are for; and each read's number, so that only the latest one's answer counts.
  const [readFor, setReadFor] = useState(null);
  const reads = useRef({ providers: 0, models: 0 });
  const loadProviders = useCallback(async () => {
    const n = ++reads.current.providers;
    setProviders("loading");
    const res = await actions.loadProviders();
    if (reads.current.providers === n) setProviders(res.ok ? "ok" : "failed");
  }, [actions]);
  const loadModels = useCallback(async () => {
    const n = ++reads.current.models;
    setModels("loading");
    const res = await actions.loadModels();
    if (reads.current.models === n) setModels(res.ok ? "ok" : "failed");
  }, [actions]);
  useEffect(() => {
    if (!load) return;
    setReadFor(refresh);
    loadProviders();
    loadModels();
    actions.loadUsage();
  }, [load, refresh, actions, loadProviders, loadModels]);

  // Read afresh at each opening: only this opening's reads count (before its effect has run, none has started).
  const fresh = refresh > 0;
  const current = !fresh || readFor === refresh;
  // The site's models are known once any load of them succeeded (the connection loads them too) — or, read afresh, once this one did.
  const modelsKnown = fresh ? current && models === "ok" : state.providerDefaults !== null || models === "ok";
  const choices = modelChoices(state);
  const loading = !current || providers === "loading" || (fresh ? models === "loading" : !modelsKnown && models === "loading");
  return {
    status: loading ? "loading" : "ready",
    providersKnown: current && providers === "ok",
    modelsKnown,
    nothing: !loading && providers === "ok" && modelsKnown && !choices.any,
    failed: loading ? null : providers === "failed" ? "providers" : !modelsKnown ? "models" : null,
    retry: () => {
      if (providers === "failed") loadProviders();
      if (!modelsKnown) loadModels();
    },
    choices,
    usage: state.usage,
    labelOf: (model) => modelLabel(state, model),
    brandOf: (model) => modelLab(state, model),
  };
}

/** Whether a balance (the service's decimal string) is above zero, read without arithmetic. */
export const hasBalance = (balance) => typeof balance === "string" && !balance.trim().startsWith("-") && /[1-9]/.test(balance);

function paidText(usage) {
  if (!usage || typeof usage.balance !== "string") return "需要余额：这个模型按用量从余额扣点，余额用完后不会再回复；最后一次回复可能把余额扣成负数。";
  if (hasBalance(usage.balance)) return `这个模型按用量从余额扣点，你现在的余额是 ${usage.balanceText} 点。`;
  return `需要余额：这个模型按用量从余额扣点，你现在的余额是 ${usage.balanceText} 点，余额用完后不会再回复；最后一次回复可能把余额扣成负数。`;
}

/** Settings › 模型供应商, where models come from (the existing way there). */
export const PROVIDERS_PAGE = { section: "settings", settingsPage: "providers", pane: "main" };

/**
 * The model field of the Agent form: the picker (`ModelSelect`) with its groups, Haiyo 提供 (each model 免费 or 需余额)
 * and 我的供应商 (one per provider, its models); a notice leading to Settings › 模型供应商 when nothing at all can be chosen; the
 * privacy notice beside it. `required`: the form cannot be sent without a model (said to assistive technology). `options`: `choiceList(sources, …)`; `value`: the chosen key; `onChange(key)`. Its
 * gear leads to Settings › 模型供应商, as every picker's — through `onLeave()` where the page has something to keep (the form asks
 * first when something is filled in). `focus`: the picker takes the focus and opens once it
 * is shown (`openModelChoice` sent me here), then `onFocused()` — called too when what can be chosen is read and no picker
 * is shown (nothing to choose), so the asked focus never waits for a later form.
 */
export function ModelPicker({ sources, options, value, onChange, required = false, focus = false, onFocused, onLeave = null }) {
  const { dispatch } = useStore();
  const id = useId();
  const chosen = options.find((o) => o.key === value) ?? null;
  const showSelect = sources.status === "ready" && (!sources.nothing || chosen?.kept);
  useEffect(() => {
    if (!focus || sources.status !== "ready") return;
    // Once what can be chosen is read: the picker takes the focus and opens, as the quick switch does (`AgentModelSwitch`: 换一个模型 opens
    // the menu wherever it is pressed) — or, with none shown, the asked focus is dropped.
    if (showSelect) {
      const button = document.getElementById(id);
      button?.focus();
      if (button?.getAttribute("aria-expanded") !== "true") button?.click();
    }
    onFocused?.();
  }, [focus, showSelect, sources.status]);
  const addProvider = () => dispatch({ type: "nav", patch: PROVIDERS_PAGE });

  let control;
  if (sources.status === "loading") control = <p className="muted">正在读取可用的模型…</p>;
  else if (!showSelect) {
    control = (
      <Notice tone="info" action={<Btn small onClick={addProvider}>添加模型供应商</Btn>}>
        还没有可用的模型：本站的模型尚未开放，你也还没有可用的模型供应商。添加一个供应商并填好它的模型后，就可以给 Agent 选择模型了。
      </Notice>
    );
  } else {
    // The closed picker names the current model, also one no longer listed (by its `label`: that it is kept, or cannot be used now).
    const groups = pickerGroups(sources);
    control = (
      <ModelSelect
        id={id}
        labelledBy={`${id}-label`}
        describedBy={chosen?.paid ? `${id}-paid` : undefined}
        required={required}
        value={chosen ? value : null}
        current={chosen && { name: chosen.stale || chosen.tier === "none" ? chosen.label : chosen.name }}
        placeholder="请选择模型"
        groups={groups}
        onManage={onLeave ?? addProvider}
        onChange={onChange}
      />
    );
  }

  return (
    <div>
      <div className="field">
        {showSelect ? <label id={`${id}-label`} htmlFor={id}>模型</label> : <span className="field-label">模型</span>}
        {control}
        {sources.failed && (
          <Reason>
            {sources.failed === "providers" ? "没能读取你的模型供应商，请重试。" : "没能读取本站的模型，请重试。"}{" "}
            <Btn small onClick={sources.retry}>重试</Btn>
          </Reason>
        )}
        {/* Under any model chosen, not only in the open menu: a new Agent has one from the start, and whoever takes it never opens the menu. */}
        {chosen && rowDescription(chosen) && <p className="field-hint">{rowDescription(chosen)}</p>}
        {chosen?.paid && <p id={`${id}-paid`} className="field-hint">{paidText(sources.usage)}</p>}
      </div>
      <Notice tone="info">{PRIVACY_TEXT}</Notice>
    </div>
  );
}

/**
 * The quick model switches on screen (`AgentModelSwitch`), by Agent: each one's opener, and whether it says a reply's
 * model (`shown`) rather than the Agent's.
 */
const quickSwitches = new Map();

/**
 * Opens where my Agent `agentId`'s model is chosen: a quick model switch for it on this screen (`AgentModelSwitch`: the
 * conversation's header or details panel first, else a reply's line), else its edit form, its model field's menu open. The
 * one way the 模型不可用 tag (Agents.jsx `ModelGoneTag`) and a `model_gone` status line (AgentChatBits.jsx) send its owner to
 * choose another model.
 */
export function openModelChoice(dispatch, agentId) {
  const here = [...(quickSwitches.get(agentId) ?? [])];
  const quick = here.find((s) => !s.shown) ?? here[0];
  if (quick) return quick.open();
  dispatch({ type: "nav", patch: { section: "agents", agentId, agentView: "edit", agentFocus: "model", pane: "main" } });
}

/** What the picker's button says where it is opened from a group (its description and tooltip): the model is the Agent's (named `name`), wherever it talks. */
export const everywhereNote = (name) => `换好后，${name}在所有会话里都用这个模型`;

/**
 * The model of one of my Agents, switched where I am (its own conversation's header and details panel; in a group, its row
 * of the details panel and the line under its reply): the picker, which reads what can be chosen each time it is
 * opened (offering nothing until that read answered). As the owner's selector has it, a model chosen takes effect at once: it is
 * saved with the Agent's one update, the model with its thinking level — the Agent's own when the new model lists it, else the
 * nearest below (`effectiveLevel`). A model that can think keeps the menu open, its pill offering its levels; a level confirmed there
 * is saved the same way (model and level) and closes it. One update at a time: one asked while another is on its way goes after it,
 * carrying both. While that is saved the button shows the choice (unless it says something else: `shown`) and opens nothing; a refusal
 * is toasted in the update's own words, the menu goes back to the Agent's model and level, and the button shows the stored model again.
 * Nothing for an Agent not mine or not loaded; a deleted one's model is a plain label.
 * `shown`: {name, brand} the button always says (a reply's line: the model that reply used), not the Agent's model;
 * `note`: what choosing here means beyond this place (`everywhereNote` in a group). Its gear leads to Settings › 模型供应商.
 */
export function AgentModelSwitch({ agentId, shown = null, note = null }) {
  const { state, dispatch, actions } = useStore();
  const agent = state.agents[agentId];
  // How many times it was opened: each opening reads what can be chosen afresh, and offers nothing until that read answered. Whether it is
  // open: closed, its menu is told it is reading, so that an opening shows that at once in the menu's own place — never the rows of the
  // last opening first, nor a menu of its own for the reading (the owner's report: a small popup, then the sheet).
  const [opens, setOpens] = useState(0);
  const [showing, setShowing] = useState(false);
  const sources = useModelSources({ load: opens > 0, refresh: opens });
  const { run } = useAction();
  // The model being saved (the button says it), and the saves refused (each puts the menu back on the Agent's model).
  const [saving, setSaving] = useState(null);
  const [refusals, setRefusals] = useState(0);
  // The latest model and level asked and not sent yet; whether an update is on its way.
  const wanted = useRef(null);
  const sending = useRef(false);
  const switchId = useId();
  // While it is shown it is where `openModelChoice` opens this Agent's model choice.
  const live = Boolean(agent?.mine && agent.loaded && !agent.deleted);
  useEffect(() => {
    if (!live) return;
    const open = () => {
      const button = document.getElementById(switchId);
      if (button?.getAttribute("aria-expanded") !== "true") button?.click();
    };
    const entry = { shown: shown !== null, open };
    const set = quickSwitches.get(agentId) ?? new Set();
    quickSwitches.set(agentId, set.add(entry));
    return () => {
      set.delete(entry);
      if (set.size === 0) quickSwitches.delete(agentId);
    };
  }, [live, agentId, switchId, shown !== null]);
  if (!agent?.mine || !agent.loaded) return null;

  const model = saving ?? agent.model;
  const name = shown ? shown.name : modelName(state, model);
  // Its model is not there to call any more (the service's `modelUsable`): the button says so, not the model's name.
  const gone = !shown && saving === null && model !== null && agent.modelUsable === false;
  const current = shown ?? (model ? { name: gone ? MODEL_GONE.tag : name, brand: modelLab(state, model) } : null);
  if (agent.deleted) {
    return (
      <span className="head-model">
        {current && <ModelBrand brand={current.brand} size={14} />}
        {name ?? "未选模型"}
      </span>
    );
  }

  const options = choiceList(sources, agent.model, agent.reasoning);
  const groups = pickerGroups(sources);
  const currentKey = modelKey(agent.model);
  // A choice a level can be saved with: a new one offered, or the Agent's own as it is (one taken off the shelf and kept included).
  const levelled = (key) => options.find((o) => o.key === key && o.usable && (!o.stale || o.kept)) ?? null;
  /** Asks for `next` ({model, reasoning}) in the Agent's one update: one at a time, the latest asked meanwhile sent after it. */
  const save = async (next) => {
    wanted.current = next;
    setSaving(next.model);
    if (sending.current) return;
    sending.current = true;
    while (wanted.current) {
      const patch = wanted.current;
      wanted.current = null;
      const res = await run("model", () => settled(actions.patchAgent(agentId, patch)), refusalText);
      if (!res.ok) {
        wanted.current = null;
        setRefusals((n) => n + 1);
      }
    }
    sending.current = false;
    setSaving(null);
  };
  const choose = (key) => {
    const next = options.find((o) => o.key === key && !o.stale);
    if (next) save({ model: next.model, reasoning: effectiveLevel(next.levels, agent.reasoning) });
  };
  // The levels a model offers (its own `levels`, as the Agent form offers them), the one it would run at, and a level confirmed for it.
  const effort = {
    levelsOf: (row) => levelled(row.key)?.levels?.map((level) => ({ id: level, label: levelLabel(level) })) ?? null,
    levelOf: (row) => effectiveLevel(levelled(row.key)?.levels ?? [], agent.reasoning),
    onChange: (key, reasoning) => {
      const next = levelled(key);
      if (!next) return;
      // The model it has, at the level it already runs at, with nothing else asked: nothing to send.
      if (key === currentKey && !sending.current && reasoning === effectiveLevel(next.levels, agent.reasoning)) return;
      save({ model: key === currentKey ? agent.model : next.model, reasoning });
    },
  };
  const open = () => {
    setShowing(true);
    setOpens((n) => n + 1);
  };
  return (
    <ModelSelect
      id={switchId}
      label={`模型：${name ?? "未选模型"}${gone ? `（${MODEL_GONE.tag}）` : ""}，点击更改`}
      value={currentKey}
      current={current}
      placeholder="未选模型"
      groups={groups}
      status={!showing || sources.status === "loading" ? "正在读取可用的模型…" : null}
      note={note}
      busy={saving !== null}
      effort={effort}
      reset={refusals}
      onManage={() => dispatch({ type: "nav", patch: PROVIDERS_PAGE })}
      onOpen={open}
      onClose={() => setShowing(false)}
      onChange={choose}
    />
  );
}
