import { chars } from "./agentProfile.js";
import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import { useStore } from "../data/store.jsx";
import { MODEL_LEVELS, modelLevels, providerAbilities } from "../data/model.js";
import { Btn, Field, Modal, Notice, Reason, Tag, focusInvalid } from "../ui/primitives.jsx";
import { isEnter } from "../ui/keys.js";
import { ChevronDown, ChevronLeft, Plus, Search } from "../icons.js";
import { refusalText, settled, useAction } from "./useAction.js";
import { peekDraft } from "../data/drafts.js";
import { KeptDraft, useFormDraft, useFreshForm } from "./KeptDraft.jsx";
import { useUp } from "../state/appHistory.js";
import { levelLabel, sendableLevels, unlistedLevels } from "./ModelPicker.jsx";
import { LabLogo, labOfModel } from "../ui/LabLogo.jsx";
import { brandOfProvider } from "../ui/modelBrands.js";
import { ModelMarks, abilityMarks, reportedOf } from "../ui/ModelMarks.jsx";
import { KEY_AGAIN, DETECTION_WORDS, INTERFACE_NAMES, interfaceName, modelUnavailableText, noModelList, routeChangeText, unlistedText } from "../data/errorTexts.js";
import OFFICIAL from "../../../shared/official-endpoints.json";

/**
 * The four interfaces a provider can have (the service's `protocol`s), in the service's order (`ENDPOINT_ORDER`), named as
 * errorTexts.js names them everywhere (docs/design/2026-12-04-provider-endpoints.md §11).
 */
const ENDPOINT_ORDER = Object.keys(INTERFACE_NAMES);
const protocolLabel = (protocol) => interfaceName(protocol) ?? protocol;
/** The interfaces in `list`, each once, in the service's order. */
const inOrder = (list) => ENDPOINT_ORDER.filter((p) => list.includes(p));
/** A provider's interfaces as the service lists them (§10); an answer of before several interfaces: its one protocol at its address. */
const endpointsOf = (provider) =>
  Array.isArray(provider?.endpoints) && provider.endpoints.length > 0 ? provider.endpoints : provider ? [{ protocol: provider.protocol, baseUrl: provider.baseUrl, override: false }] : [];

/** A path segment that names an API version (`v1`, `v4`, `v1beta`, `v1beta1`…): the whole segment. */
const VERSION_SEGMENT = /^v\d+(?:[a-z]+\d*)?$/;
/** The version the service appends to an address that names none, per type. */
const DEFAULT_VERSION = { openai_chat: "v1", openai_responses: "v1", anthropic: "v1", gemini: "v1beta" };
/** A plain DNS name as the URL parser leaves it (lower case, punycode): the service's rule for a host. */
const DNS_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
/** What each type adds to the stored address for a reply (README "Calling a model", "Where it goes"). */
const REQUEST_PATH = {
  openai_chat: "/chat/completions",
  openai_responses: "/responses",
  anthropic: "/messages",
  gemini: "/models/<模型>:streamGenerateContent",
};

/**
 * The address the service will store for what was typed (app/service/src/providers/base-url.ts `providerBaseUrl`, the
 * same rule; both test files share one table of cases), or null when the service would refuse it: trimmed; https, no
 * user name or password, a plain host; host lower-cased, default port, query, fragment and trailing `/` dropped. Typed
 * with a trailing `#`, the address is used as typed (no version added); else, unless a segment of its path names a
 * version, the type's version is appended (`/v1`; `/v1beta` for Gemini).
 */
export function storedBaseUrl(protocol, typed) {
  const { base, asTyped } = typedAddress(typed);
  if (base === null || asTyped) return base;
  return namesVersion(base) ? base : `${base}/${DEFAULT_VERSION[protocol] ?? "v1"}`;
}

/**
 * What was typed, checked and normalised as the service does (`normaliseBaseUrl`): `base` (null when the service would refuse
 * it) and whether a trailing `#` asked for it to be used as typed.
 */
function typedAddress(typed) {
  const raw = String(typed ?? "").trim();
  const asTyped = raw.endsWith("#");
  const text = (asTyped ? raw.slice(0, -1) : raw).trim();
  let url;
  try {
    url = new URL(text);
  } catch {
    return { base: null, asTyped };
  }
  if (url.protocol !== "https:" || url.username || url.password) return { base: null, asTyped };
  // `https://@host` parses with empty credentials: an `@` anywhere before the host is refused too.
  if ((/^[a-z][a-z0-9+.-]*:[\\/]*([^\\/?#]*)/i.exec(text)?.[1] ?? "").includes("@")) return { base: null, asTyped };
  if (!url.hostname.startsWith("[") && !DNS_NAME.test(url.hostname)) return { base: null, asTyped };
  if (url.port !== "" && Number(url.port) < 1) return { base: null, asTyped };
  return { base: `${url.origin}${url.pathname.replace(/\/+$/, "")}`, asTyped };
}

/** Whether a segment of `base`'s path names an API version (the service's `namesVersion`). */
function namesVersion(base) {
  try {
    return new URL(base).pathname.split("/").some((s) => VERSION_SEGMENT.test(s));
  } catch {
    return false;
  }
}

/**
 * The main address the service stores for what was typed (app/service/src/providers/base-url.ts `rootUrl`, the same rule; both
 * test files share one table of cases): `{url, asTyped}`, or null when the service would refuse it. Typed with a trailing `#`,
 * it is kept as typed; else one trailing `/v1` or `/v1beta` is taken off (a `/` before it stays).
 */
export function rootAddress(typed) {
  const { base, asTyped } = typedAddress(typed);
  if (base === null) return null;
  if (asTyped) return { url: base, asTyped: true };
  const url = new URL(base);
  return { url: `${url.origin}${url.pathname.replace(/\/+$/, "").replace(/\/v1(?:beta)?$/, "")}`, asTyped: false };
}

/**
 * The address an interface has from the main address alone (app/service/src/providers/interfaces.ts `derivedBaseUrl`): the main
 * address itself when it is used as typed or names a version, else the main address with the interface's version.
 */
export function derivedAddress(main, asTyped, protocol) {
  return asTyped || namesVersion(main) ? main : `${main}/${DEFAULT_VERSION[protocol] ?? "v1"}`;
}

// The service's limits (app/service/README.md, "Model providers").
const MAX_PROVIDERS = 10;
const MAX_MODELS = 100;
const CONTEXT_MIN = 1000;
const CONTEXT_MAX = 2000000;

/** Spec §6.8: what is said wherever a model source is chosen or added. */
const PRIVACY_TEXT = "你和选用这个供应商模型的 Agent 的对话内容，包括发给 Agent 的图片、录音和文件，会发送给这个供应商。";
/**
 * The vendor's own address for each interface, when the main address is on a host of a vendor in the reviewed list
 * (app/shared/official-endpoints.json: each address is stated on that vendor's documentation page). Many vendors serve their
 * Anthropic-style interface under another path than their OpenAI-style one, so "the main address plus /v1" is wrong
 * for one of them. A suggestion is never a destination by itself: it becomes one when the owner ticks the row (it is
 * filled in for them, and can be changed) or presses 用这个地址. Given in the form the service stores an own address in.
 */
export function suggestedAddresses(main) {
  let host;
  try {
    host = new URL(typedAddress(main).base ?? "").host;
  } catch {
    return undefined;
  }
  for (const vendor of OFFICIAL.vendors) {
    for (const region of vendor.regions) {
      const bases = Object.values(region.endpoints).map((e) => e.base);
      if (!bases.some((base) => new URL(base).host === host)) continue;
      return Object.fromEntries(Object.entries(region.endpoints).map(([protocol, e]) => [protocol, storedBaseUrl(protocol, e.base) ?? e.base]));
    }
  }
  return undefined;
}

const INVALID_ADDRESS = "接口地址的格式不对，例如 https://api.openai.com/v1";
const UNSAVED_CONNECTION = "新的接口地址或密钥还没保存";
const KEY_CLEARED = "为了安全，刚才填写的密钥已经清空，请重新填写。";
/** Editing, after a refused save that carried a new key: saving again must not quietly keep the old one. */
const KEY_NOT_SAVED = "上次填写的密钥没有保存，请重新填写；如果不想更换，点“保留原密钥”。";
/** Saving after 保留原密钥 with nothing else changed: nothing is sent, and the owner is told the key stayed. */
const KEY_KEPT = "没有改动，原来的密钥保持不变";
/** Create mode shows no model section: this one line says what comes next. */
const CREATE_MODELS_HINT = "保存后从供应商的模型列表里挑选模型。";
/** In the 同步模型 dialog, after a list request that failed (the sentence of the edit form's hint). */
const FAILED_BY_HAND = "有的供应商不提供模型列表。关闭这个窗口后，可以在下面手动添加模型。";
/** In the 同步模型 dialog: the list came from another address of the same provider, which the chat address may not serve. */
const FROM_SIBLING = "这些模型是从供应商的另一个地址读到的，这个地址不一定都能用，请只添加你确实能用的模型。";
/** In the 同步模型 dialog: the address has no model list, so these come from the public catalogue (models.dev). */
const FROM_CATALOGUE = "这个接口没有模型列表，以下来自公开的模型目录，请只添加你确实能用的模型。";
/** Under the address field (design §11). */
const ADDRESS_HINT = "https:// 开头；末尾加 # 表示原样使用";
/** Saving a new provider when detection found no interface that answers, and none is ticked: the next step. */
const NONE_DETECTED = "没有检测到可用的接口。请在“各接口地址”里勾选供应商提供的接口，再保存。";
/** The provider refused the key wherever it was asked (`keyRefusedBy`): said at the key's field. */
const KEY_REFUSED_ON_DETECT = "供应商拒绝了这个密钥。请检查密钥是否填对，再保存。";
/** The same when the account has no money left: nothing here is wrong but that. */
const UNPAID_ON_DETECT = "供应商说这个账户的余额不足，这次没法检测。充值后再保存；想先保存，可以在“各接口地址”里手动勾选供应商提供的接口。";
/** The same when an address was refused before anything was sent (the guard: not a public https address). */
const BLOCKED_ON_DETECT = "检测时这个地址被阻止了：需要是公网上的 https 地址。请检查地址，再保存。";
/**
 * Detection where no interface gave any answer (no status anywhere: the list it picks its models from could not be read, or no
 * request went out). The service does not say why, so this claims no more than that.
 */
const NO_ANSWER_ON_DETECT = "供应商没有回答检测，可能是地址或密钥不对。请检查地址和密钥；确认无误后，可以在“各接口地址”里手动勾选供应商提供的接口。";
/** Detection with the saved key, which the service cannot open (`provider_rejected` before anything was sent). */
const DETECT_KEY_UNUSABLE = "已保存的密钥无法再使用，这次没有检测。请在“密钥”里重新填写密钥，再点“检测接口”。";
/**
 * Whether a detection says the key is a wrong one: refused, and by no interface taken — one that answered, that says the account is empty, or
 * that read the request and found fault with it (400) knows the key, and the others only do not serve it. One that did not answer in time may
 * be the one that takes it.
 */
const keyRefusedBy = (found) =>
  found.some((d) => d.result === "key_refused") &&
  !found.some((d) => d.result === "present" || d.result === "unpaid" || d.result === "failed" || (d.result === "not_detected" && d.upstreamStatus === "400"));
/**
 * Why a detection with nothing present found nothing, as the next step: no money left, a blocked address, no answer at all, or
 * answers that were none of these (`NONE_DETECTED`). (A refused key: `keyRefusedBy`.)
 */
function detectionStop(found) {
  if (found.some((d) => d.result === "unpaid")) return UNPAID_ON_DETECT;
  if (found.some((d) => d.result === "blocked")) return BLOCKED_ON_DETECT;
  if (found.every((d) => d.result === "not_detected" && d.upstreamStatus === undefined)) return NO_ANSWER_ON_DETECT;
  // (Refused by one, and another that may take the key did not answer: either may be what is wrong.)
  if (found.some((d) => d.result === "failed") && found.some((d) => d.result === "key_refused")) return NO_ANSWER_ON_DETECT;
  return NONE_DETECTED;
}
/** Under the last ticked interface, whose box cannot be unticked. */
const LAST_TICK = "至少保留一个接口。";
/**
 * A list read, or a save of one, that the service answered 409 `listing_stale` because the provider changed elsewhere meanwhile
 * (another page moved its addresses, saved its key, or applied another 同步模型): the list was read again.
 */
const CHANGED_ELSEWHERE = "这个供应商的设置刚刚在别处改过，";
const LISTING_REREAD = `${CHANGED_ELSEWHERE}模型列表已经重新读取。`;
/**
 * After a list read again: the names taken from the earlier list that this one no longer has — they left the form (they are not
 * served at the addresses read now, and would be saved without where they were listed).
 */
const listingGone = (names) => `新的列表里没有 ${names.join("、")}，已从模型列表移除。`;
/** The next step after the list was read again: 完成 in the dialog, 保存 in the form (the form's edits wait for it). */
const AGAIN_DONE = "请再点一次“完成”。";
const AGAIN_SAVE = "请再点一次“保存”。";
/** A save that carried what an earlier 同步模型 read, refused as stale: it is dropped, and the save can be made again. */
const LISTING_DROPPED = "接口地址改过以后，之前读取的模型列表已经过期，没有保存。请再点一次“保存”，然后重新点“同步模型”。";
/** The same when the provider changed elsewhere and the list could not be read again (nothing taken from it waits). */
const LISTING_EXPIRED = `${CHANGED_ELSEWHERE}之前读取的模型列表已经过期，没有保存。请再点一次“保存”，然后重新点“同步模型”。`;
/**
 * The same, when the list could not be read again: the names taken from it stay in the form (with what their owner set) and wait for a
 * list that has them; 保存 reads it again, and the owner may take them off instead.
 */
const listingUnread = (names) => `${CHANGED_ELSEWHERE}需要重新读取模型列表，但这次没能读取，所以没有保存。请再点一次“保存”；如果一直不行，可以先移除 ${names.join("、")}，再保存。`;
/** Why a model goes through its interface (the service's `basis`, design §3). */
const BASIS_WORDS = { owner: "你选的", kept: "原来的接口", declared: "供应商声明", family: "模型家族", default: "默认" };
/** A migration's pin (the interface it had before several interfaces) while it is the only one. */
const MIGRATION_BASIS = "原来的接口";

const grouped = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
/** What the service refuses in a one-line name: control characters, line breaks included. */
const CONTROL = /\p{Cc}/u;

function nameProblem(text) {
  const name = text.trim();
  if (!name) return "请填写名称";
  if (CONTROL.test(name)) return "名称只能是一行";
  if (chars(name) > 40) return "名称不超过 40 个字";
  return "";
}

function modelNameProblem(name, models) {
  if (!name) return "请填写模型名称";
  if (CONTROL.test(name)) return "模型名称只能是一行";
  if (chars(name) > 100) return "模型名称不超过 100 个字";
  if (models.some((m) => m.name === name)) return "列表里已经有这个模型了";
  if (models.length >= MAX_MODELS) return `最多 ${MAX_MODELS} 个模型`;
  return "";
}

function addressProblem(text) {
  const value = text.trim();
  if (!value) return "请填写接口地址";
  if (chars(value) > 1000) return "接口地址不超过 1000 个字符";
  let url;
  try {
    url = new URL(value);
  } catch {
    return INVALID_ADDRESS;
  }
  if (url.protocol !== "https:") return "接口地址需要以 https:// 开头";
  if (url.username || url.password) return "接口地址里不能包含用户名或密码";
  // (Whether the service takes it does not depend on the interface type.)
  if (storedBaseUrl("openai_chat", value) === null) return INVALID_ADDRESS;
  return "";
}

/** The service's rule for a key, after trimming: 8–1000 printable ASCII characters, no spaces. */
const keyFormatProblem = (value) => (/^[\x21-\x7e]{8,1000}$/.test(value.trim()) ? "" : "密钥需要是 8 到 1000 个字符，只能有英文字母、数字和符号，不能有空格。");

/** Scheme, host and port, as the service compares them; null when the address does not parse. */
function originOf(address) {
  try {
    return new URL(address.trim()).origin;
  } catch {
    return null;
  }
}

/** A context as typed ("128,000" is fine): the number, or null when it is empty or not one. */
const contextNumber = (text) => {
  const digits = text.replace(/[\s,_]/g, "");
  return /^\d+$/.test(digits) ? Number(digits) : null;
};
const contextProblem = (text) => {
  if (!text.trim()) return "";
  const n = contextNumber(text);
  return n !== null && n >= CONTEXT_MIN && n <= CONTEXT_MAX ? "" : `上下文容量需要是 ${CONTEXT_MIN} 到 ${CONTEXT_MAX} 之间的整数`;
};

/**
 * A blank context, an absent boolean and null levels each mean automatic. Carry the current answers beside
 * them so a change to another row or a trip through 同步模型 never saves what the owner merely saw.
 * `loadedTools` is that `tools` as the form read it (absent when the entry said nothing), never changed afterwards: `tools` is sent only
 * when it differs from it (`wireModel`).
 * It also carries what the catalogue reports of the model (`reportedOf`: `reportedTools` and what it takes and answers with),
 * for its row's marks and the box's helper only: none of it is ever sent (`wireModel`). (The form's `reported` is the LEVELS the
 * catalogue lists, an older name; the keys of `reportedOf` are other names and do not meet it.)
 */
const formModel = (m) => ({
  name: m.name,
  vision: m.vision,
  pdf: m.pdf,
  reasoning: m.reasoning,
  automaticAbilities: m.automaticAbilities,
  context: Number.isFinite(m.contextTokens) ? String(m.contextTokens) : "",
  // What a blank size gives: the size it has now when none is saved, else what the service says clearing it would give.
  automatic: m.contextTokens == null ? m.effectiveContextTokens : m.automaticContextTokens,
  levels: modelLevels(m.reasoningLevels),
  reported: modelLevels(m.reportedLevels),
  ...(typeof m.tools === "boolean" ? { tools: m.tools, loadedTools: m.tools } : {}),
  ...reportedOf(m),
  // What replies through its interface learned of tools (design §8, read-only, never sent): beside the owner's `tools`, which wins.
  ...(typeof m.learnedTools === "boolean" ? { learnedTools: m.learnedTools } : {}),
  // 高级 › 接口 (design §3, §10): the interface its owner chose (null: 自动; a migration's pin is no choice of theirs), sent only
  // when changed from what was loaded; and how it is called now, as the service said, for its row.
  iface: ownChoice(m),
  loadedIface: ownChoice(m),
  route: { via: m.via ?? null, basis: m.basis ?? null, unavailable: m.unavailable ?? null, declared: m.declared ?? [], interfaceBy: m.interfaceBy ?? null, automaticVia: m.automaticVia ?? null },
});
/**
 * A model as its 工具 mark reads it (design §8: the owner's `tools`, else what was learned on its interface, else the catalogue's
 * word): learned, without an owner's word, it stands in for `tools` — for the mark only, never sent.
 */
const withLearnedTools = (m) => (typeof m.tools !== "boolean" && typeof m.learnedTools === "boolean" ? { ...m, tools: m.learnedTools } : m);
/** The 会用工具 helper of a model learned unable on its interface, with no word of its owner's. */
const LEARNED_TOOLS_OFF = "用的时候发现它不会用工具，现在不让它用。确定会用就勾上。";
/** The interface a saved model's owner chose for it, or null (自动). */
const ownChoice = (m) => (m.interfaceBy === "owner" && typeof m.interface === "string" ? m.interface : null);
/** A model new to the form (typed by hand, or from the list): 自动, and nothing said yet of how it is called. */
const NEW_MODEL_ROUTE = { iface: null, loadedIface: null, route: null };
/**
 * As it is sent: only choices for the flags, context and levels (even a level list now inactive), and `tools`
 * ONLY when its owner's click left it other than the form loaded it (`loadedTools`). A stored true or false that was not
 * touched — or was clicked and clicked back — is not sent: left out, the service keeps what it has, so a page left open can
 * never write the value it read over one the service learned since (a model found unable, or able). Never because the
 * catalogue reports it, and never `reportedTools` or anything else the catalogue reports (the service refuses them).
 */
const wireModel = (m) => {
  const n = contextNumber(m.context);
  return {
    name: m.name,
    ...(typeof m.vision === "boolean" ? { vision: m.vision } : {}),
    ...(typeof m.pdf === "boolean" ? { pdf: m.pdf } : {}),
    ...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}),
    ...(n === null ? {} : { contextTokens: n }),
    ...(m.levels ? { reasoningLevels: m.levels } : {}),
    ...(typeof m.tools === "boolean" && m.tools !== m.loadedTools ? { tools: m.tools } : {}),
    // Its interface only when its owner changed it here (null: back to 自动); left out, the service keeps what is stored.
    ...((m.iface ?? null) !== (m.loadedIface ?? null) ? { interface: m.iface ?? null } : {}),
  };
};
const modelsKey = (list) => JSON.stringify(list.map((m) => [m.name, m.vision, m.pdf, m.reasoning, m.contextTokens ?? null, m.reasoningLevels ?? null]));
/**
 * Whether the list as it would be sent (`wire`: `wireModel` of each) says anything the saved one does not: a model more or
 * fewer, a flag, a context, the levels — or a `tools` or an `interface`, which are on the wire only where they were changed. The
 * saved list's own `tools` are not compared: they may have changed since the form read them, and that is not the form's edit.
 */
const listChanged = (wire, saved) => modelsKey(wire) !== modelsKey(saved) || wire.some((m) => "tools" in m || "interface" in m);
/**
 * A model from the provider's own list (同步模型) as the form adds it: all four hints and the context stay automatic.
 * Nothing of `tools`: adding stores none (its mark comes from what the catalogue reports, carried along for the row).
 */
const syncedModel = (m, listingRev = null) => ({
  // Taken from a listing that has a revision: saved only with it (design §5), so its sources come along.
  ...(Number.isInteger(listingRev) ? { fromListing: true } : {}),
  name: m.name,
  automaticAbilities: providerAbilities(m),
  listedVia: m.via,
  // Show the listing in the field until its first edit. Keep the edit itself separate: even a size
  // beyond what the form accepts may be shown, and typing the very same number is still a choice.
  prefilled: m.contextTokens != null,
  context: "",
  automatic: m.contextTokens,
  levels: null,
  reported: m.reasoningLevels ?? null,
  ...reportedOf(m),
  ...NEW_MODEL_ROUTE,
});

/**
 * What the provider itself said about a failed call (its status and its own text), folded under 详情. Only plain text:
 * React writes it as text, never as Markdown or HTML.
 */
function UpstreamDetails({ detail }) {
  if (!detail) return null;
  return (
    <details className="upstream-detail">
      <summary>详情</summary>
      {detail.upstreamStatus && <p className="muted">状态码：{detail.upstreamStatus}</p>}
      {detail.message && (
        <p className="muted" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
          供应商的回复：{detail.message}
        </p>
      )}
      {detail.redacted && <p className="muted">供应商的回复里有密钥的一部分，为了安全没有显示。</p>}
    </details>
  );
}

/** Seconds, one decimal: 812 → "0.8". */
const seconds = (ms) => (ms / 1000).toFixed(1);

/**
 * The outcome of 测试连接: success (with a model: which one, and how long it took), a 404/405 of the model list (no model
 * list: said plainly, not as an error) or the sentence for the error, and under it what the provider said.
 */
function TestResult({ result }) {
  if (!result) return null;
  if (result.ok) {
    const text =
      result.mode === "chat" && result.model
        ? `用 ${result.model} 发了一句话${Number.isFinite(result.latencyMs) ? `，用时 ${seconds(result.latencyMs)} 秒` : ""}`
        : "连接成功，供应商正常回应。";
    return <p className="field-hint" role="status">{text}</p>;
  }
  const noList = !result.chat && noModelList(result.error);
  return (
    <>
      {noList ? <p className="field-hint" role="status">{result.text}</p> : <p className="field-msg" role="alert">{result.text}</p>}
      <UpstreamDetails detail={result.error?.detail} />
    </>
  );
}

/**
 * 测试连接 of a saved provider (its saved address and key), through the caller's `run` so it waits for the other actions (as
 * `key`): with `model` one tiny real call to it, else its model list is asked for; through `protocol`
 * when given (one of its interfaces, design §11), else as the service chooses. `clear()` drops the result (and the answer of a
 * test still on its way), once it may no longer be about what is shown.
 */
function useConnectionTest(providerId, model, run, protocol = undefined, key = "test", onAnswer) {
  const { actions } = useStore();
  const [result, setResult] = useState(null);
  const generation = useRef(0);
  const clear = useCallback(() => {
    generation.current += 1;
    setResult(null);
  }, []);
  const test = async () => {
    clear();
    const mine = generation.current;
    const chat = typeof model === "string" && model !== "";
    const res = await run(key, async () => {
      const answer = await actions.testProvider(providerId, chat ? model : undefined, protocol);
      // A test can replace a refusal or retire a previous reply. Only the service knows what it recorded.
      if (chat && (answer.ok || answer.error?.code === "model_refused")) {
        const fresh = await actions.loadProviders();
        if (!fresh.ok && answer.ok) throw fresh;
      }
      return settled(answer);
    }, () => "");
    if (generation.current !== mine) return;
    // Thinking alone shows the connection works but proves no route (`proved`).
    if (chat && (res.ok || res.error?.error?.code === "model_refused")) onAnswer?.(res.ok && res.value?.proved !== false);
    if (res.ok) setResult({ ok: true, mode: res.value?.mode === "chat" ? "chat" : "list", model: chat ? model : null, latencyMs: res.value?.latencyMs });
    else if (res.error?.code !== "busy_here") setResult({ ok: false, chat, error: res.error?.error ?? null, text: refusalText(res.error) });
  };
  return { result, test, clear };
}

/**
 * The saved model 测试 says hi to through `protocol` (none: through the interface a reply would use): the first whose `via` is that (or
 * any) interface. A model that cannot be called (no `via`) never is (design §11); none: undefined, and the model list is asked for.
 * An answer of before several interfaces (no `endpoints`) says nothing of `via`: its first model, through its one interface.
 */
function testModelOf(provider, protocol = undefined) {
  if (!Array.isArray(provider?.endpoints)) return provider?.models[0]?.name;
  return provider.models.find((m) => typeof m.via === "string" && (protocol === undefined || m.via === protocol))?.name;
}

function ProviderRow({ provider, onEdit, onDelete }) {
  const { busy, run } = useAction();
  const { result, test } = useConnectionTest(provider.id, testModelOf(provider), run);
  const count = provider.models.length;
  const brand = brandOfProvider(provider);
  return (
    <li>
      <div className="member-body">
        <strong>{brand && <LabLogo lab={brand} />}{provider.name}</strong>
        <p style={{ overflowWrap: "anywhere" }}>
          {endpointsOf(provider).map((e) => protocolLabel(e.protocol)).join("、")} · {provider.baseUrl}
        </p>
        <p>
          密钥 …{provider.keyLast4} · {count > 0 ? `${count} 个模型` : "还没有模型"}
        </p>
        <TestResult result={result} />
      </div>
      <div className="member-actions">
        <Btn small disabled={busy !== null} onClick={test}>
          {busy === "test" ? "测试中…" : "测试连接"}
        </Btn>
        <Btn small onClick={onEdit}>编辑</Btn>
        <Btn small variant="danger" onClick={onDelete}>删除</Btn>
      </div>
    </li>
  );
}

function DeleteModal({ provider, onClose }) {
  const { actions, dispatch } = useStore();
  const { busy, run } = useAction();
  /** The last refusal: {code, agents, text}. */
  const [refusal, setRefusal] = useState(null);
  const confirm = async () => {
    setRefusal(null);
    const res = await run("delete", () => settled(actions.deleteProvider(provider.id)), () => "");
    if (res.ok) {
      dispatch({ type: "toast", text: `已删除「${provider.name}」` });
      onClose();
      return;
    }
    if (res.error?.code === "busy_here") return;
    const error = res.error?.error ?? {};
    setRefusal({ code: error.code, agents: Array.isArray(error.agents) ? error.agents : [], text: refusalText(res.error) });
  };
  const inUse = refusal?.code === "provider_in_use" && refusal.agents.length > 0;
  return (
    <Modal
      title={`删除「${provider.name}」`}
      onClose={onClose}
      footer={
        <>
          <Btn data-autofocus onClick={onClose}>取消</Btn>
          <Btn variant="danger" disabled={busy !== null} onClick={confirm}>
            {busy !== null ? "删除中…" : "确认删除"}
          </Btn>
        </>
      }
    >
      <p>删除后，它保存的密钥和模型列表会一起删除，不可恢复。</p>
      {inUse ? (
        <Notice tone="warn">
          还有 Agent 在使用这个供应商，请先给这些 Agent 换一个模型，再删除：
          <ul className="plain-list" aria-label="正在使用它的 Agent">
            {refusal.agents.map((a) => (
              <li key={a.id}>{a.name}</li>
            ))}
          </ul>
        </Notice>
      ) : (
        refusal && <Notice tone="warn">{refusal.text}</Notice>
      )}
    </Modal>
  );
}

/** A typed name has no answer until the service has seen it. Never suggest that silence means no. */
const ABILITY_FIELDS = [
  ["vision", "能看图片", "支持时会把图片交给模型，否则只告诉模型文件名。"],
  ["pdf", "能直接读 PDF", "支持时会把 PDF 原样交给模型，否则只告诉模型文件名。"],
  ["reasoning", "支持思考", "支持时可以为 Agent 选择思考程度。"],
];

/**
 * How a saved model is called, as the service said (design §3, §9): its interface and why, or why it cannot be called and the
 * next step; nothing for a model the service has said nothing of (new in the form, or an answer of before several interfaces).
 */
function routeLine(route) {
  if (!route) return null;
  if (route.unavailable) {
    const sentence = modelUnavailableText(route.unavailable, route.declared);
    return sentence ? { unavailable: true, text: `不可用：${sentence}` } : null;
  }
  const name = interfaceName(route.via);
  if (!name) return null;
  const why = route.basis === "owner" && route.interfaceBy === "migration" ? MIGRATION_BASIS : BASIS_WORDS[route.basis];
  return { unavailable: false, text: why ? `${name}（${why}）` : name };
}

/** One model of the form: how it is called, what it can do, its context, and the 高级 disclosure to change them (its interface among them). */
function ModelRow({ model, open, error, defaults, interfaces, onToggle, onChange, onRemove }) {
  const panelId = useId();
  const context = contextNumber(model.context);
  const automatic = model.automatic ?? defaults?.contextTokens ?? null;
  const shownContext = context ?? automatic;
  const limit = defaults?.maxOutputTokens ?? null;
  const tooSmall = shownContext !== null && limit !== null && shownContext <= limit;
  const after = shownContext !== null ? [`上下文 ${grouped(shownContext)}${context === null ? "（自动）" : ""}`] : [];
  // What it can do is the marks' (the picker's own); what they cannot say stays here: the thinking levels it is used with, its context.
  const abilities = providerAbilities(model);
  const marks = abilityMarks({ ...withLearnedTools(model), ...abilities });
  // Where its replies go: a choice of interface counts only while that interface is ticked (one no longer ticked keeps its
  // choice for later, and the model is called through another meanwhile), so the levels shown are the ones that will be sent.
  // The saved route answers for the saved choice; a choice taken back (自动) goes where the service says 自动 would send it — which
  // is the saved route itself when the choice was not in effect (its interface off: the service then gives no `automaticVia`).
  const ticked = (p) => (p && interfaces.includes(p) ? p : null);
  const routed = (model.iface ?? null) === (model.loadedIface ?? null) ? model.route?.via : (model.route?.automaticVia ?? model.route?.via);
  const via = ticked(model.iface) ?? ticked(routed) ?? model.listedVia ?? interfaces[0];
  // A saved or synced model has an answer: null means the catalogue lists no levels, so the protocol
  // supplies them. A typed name has no answer yet (reported is absent). Wait for the first save even
  // when the owner says it can think: a single click would save every other tick from a guessed list.
  const automaticLevels = model.reported === undefined ? null : model.reported ?? unlistedLevels(via);
  const levels = model.levels ?? automaticLevels;
  // The boxes edit the model's own list. The summary says what the interface sends, as the picker does.
  const shownLevels = (list) => sendableLevels(via, list, model.alwaysThinks).map(levelLabel).join("、");
  const thinking = abilities.reasoning && levels ? `思考档位：${shownLevels(levels)}${model.levels === null ? "（自动）" : ""}` : null;
  const toggleLevel = (level) => {
    const next = MODEL_LEVELS.filter((l) => (l === level ? !levels.includes(l) : levels.includes(l)));
    // Even all six, or ticking a level back on to match the hint, is a choice. Only 恢复自动 clears it.
    if (next.length > 0) onChange({ ...model, levels: next });
  };
  const levelHint = () => {
    if (abilities.reasoning && automaticLevels) {
      const current = shownLevels(automaticLevels);
      return model.levels === null ? `自动选择，当前为${current}。` : `自动选择时为${current}。`;
    }
    if (model.levels) return `当前不思考。已保留${model.levels.map(levelLabel).join("、")}。`;
    return model.reasoning === false || model.automaticAbilities ? "自动（当前不思考）" : "自动（保存后显示）";
  };
  const levelChoice = (
    <fieldset className="checks level-checks" aria-label={`思考档位：${model.name}`} aria-describedby={`${panelId}-levels-hint`}>
      <legend>思考档位</legend>
      <small id={`${panelId}-levels-hint`} className="muted">
        {levelHint()}
      </small>
      {abilities.reasoning && levels && (
        <div className="level-boxes">
          {MODEL_LEVELS.filter((level) => level !== "none" || !model.alwaysThinks).map((level) => {
            const last = levels.length === 1 && levels[0] === level;
            return (
              <label key={level}>
                <input type="checkbox" checked={levels.includes(level)} aria-disabled={last || undefined} aria-describedby={last ? `${panelId}-levels-last` : undefined} onChange={() => toggleLevel(level)} />
                <span>{levelLabel(level)}</span>
              </label>
            );
          })}
        </div>
      )}
      {abilities.reasoning && levels?.length === 1 && <small id={`${panelId}-levels-last`} className="muted">至少保留一个档位。不需要思考时，在「支持思考」中选「不支持」。</small>}
      {model.levels && <Btn onClick={() => onChange({ ...model, levels: null })}>恢复自动</Btn>}
    </fieldset>
  );
  const parts = [abilities.pdf && "能直接读 PDF", thinking, ...after].filter(Boolean);
  const contextHint = [
    `模型一次能读的内容，以 token 计，${grouped(CONTEXT_MIN)} 到 ${grouped(CONTEXT_MAX)}。`,
    automatic === null ? "留空时自动选择。" : `留空时自动选择，当前为 ${grouped(automatic)}。`,
    limit !== null ? `需要大于每次回复的输出上限 ${grouped(limit)}，Agent 才能使用这个模型。` : "需要大于每次回复的输出上限，Agent 才能使用这个模型。",
  ].join("");
  // 会用工具: a box that says yes or no flips. The mixed one (the entry says nothing) goes first to the word its owner can add to
  // what the row already shows: for a model the catalogue reports — marked 工具 as it is — that word is "it cannot" (unticked,
  // as its helper says), and yes on the click after; for a model nothing is reported of it is yes. By mouse, touch or Space alike.
  const toolsKnown = typeof model.tools === "boolean";
  // Learned unable on its interface: not offered tools now, so the first click says yes (the owner's word, which wins).
  const learnedOff = !toolsKnown && model.learnedTools === false;
  const clickTools = () => onChange({ ...model, tools: toolsKnown ? !model.tools : learnedOff || model.reportedTools !== true });
  const route = routeLine(model.route);
  // 高级 › 接口: 自动, or one of the interfaces ticked in the form; the one chosen before stays offered when it is no longer ticked.
  const choices = [...interfaces, ...(model.iface && !interfaces.includes(model.iface) ? [model.iface] : [])];
  return (
    <li>
      <div className="member-body">
        <strong><LabLogo lab={labOfModel(model.name)} size={16} />{model.name}</strong>
        <ModelMarks className="model-marks-row" marks={marks} />
        {route && (
          <p className={`model-route ${route.unavailable ? "field-msg" : "muted"}`} style={{ overflowWrap: "anywhere" }}>
            {route.text}
          </p>
        )}
        <p>
          {parts.map((part, i) => (
            <React.Fragment key={i}>
              {i > 0 && " · "}
              {part}
            </React.Fragment>
          ))}
          {tooSmall && " · 上下文太小，Agent 不能使用"}
        </p>
        {open && (
          <div id={panelId} className="model-panel">
            <Field label="接口" hint="自动选择时优先保留原来的接口。">
              <select value={model.iface ?? ""} onChange={(e) => onChange({ ...model, iface: e.target.value === "" ? null : e.target.value })}>
                <option value="">自动</option>
                {choices.map((p) => (
                  <option key={p} value={p}>
                    {interfaces.includes(p) ? protocolLabel(p) : `${protocolLabel(p)}（未勾选）`}
                  </option>
                ))}
              </select>
            </Field>
            {ABILITY_FIELDS.map(([key, label, hint]) => {
              const automatic = model.automaticAbilities?.[key];
              return (
                <Field key={key} label={label} hint={hint}>
                  <select value={model[key] ?? ""} onChange={(e) => onChange({ ...model, [key]: e.target.value === "" ? undefined : e.target.value === "true" })}>
                    <option value="">自动（{automatic === undefined ? "保存后显示" : automatic ? "支持" : "不支持"}）</option>
                    <option value="true">支持</option>
                    <option value="false">不支持</option>
                  </select>
                </Field>
              );
            })}
            <fieldset className="checks">
              <legend className="sr-only">{model.name} 能做什么</legend>
              <label>
                {/* As its entry says, the mark's own story: ticked for true, unticked for false, the native mixed box while the entry says nothing (the
                    service still offers it tools until a reply finds it unable) — also when the catalogue reports the model uses them: that is not
                    stored, so the box stays mixed and only the helper differs, and its first click unticks it (`clickTools`). One click makes it a
                    fact; saving it untouched sends nothing. The native mixed state is what a screen reader hears (mixed, then not checked, then checked). */}
                <input
                  type="checkbox"
                  checked={model.tools === true}
                  ref={(el) => {
                    if (el) el.indeterminate = !toolsKnown;
                  }}
                  aria-describedby={toolsKnown ? undefined : `${panelId}-tools-unknown`}
                  onChange={clickTools}
                />
                <span>会用工具（查聊天记录、看文件）</span>
              </label>
              {!toolsKnown && (
                <small id={`${panelId}-tools-unknown`} className="tools-unknown">
                  {learnedOff
                    ? LEARNED_TOOLS_OFF
                    : model.reportedTools === true
                      ? "资料显示它会用工具，会先让它试着用。确定不会就点一下取消。"
                      : "还不确定，会先让它试着用。确定会用就勾上，确定不会就取消。"}
                </small>
              )}
            </fieldset>
            {levelChoice}
            <Field label="上下文容量" hint={contextHint} error={error}>
              <input
                value={model.prefilled ? String(automatic) : model.context}
                onChange={(e) => onChange({ ...model, prefilled: false, context: e.target.value })}
                inputMode="numeric"
                autoComplete="off"
                placeholder={automatic === null ? "" : String(automatic)}
              />
            </Field>
          </div>
        )}
      </div>
      <div className="member-actions">
        <Btn small aria-label={open ? `收起：${model.name}` : `高级设置：${model.name}`} aria-expanded={open} aria-controls={open ? panelId : undefined} onClick={onToggle}>
          {open ? "收起" : "高级"}
          <ChevronDown size={14} aria-hidden="true" style={open ? { transform: "rotate(180deg)" } : undefined} />
        </Btn>
        <Btn small aria-label={`移除：${model.name}`} onClick={onRemove}>移除</Btn>
      </div>
    </li>
  );
}

/** At most this many rows of the provider's list are drawn at a time: past them the owner searches. */
const SHOWN_ROWS = 200;
const ADDED_AT_LIMIT = (n) => `已添加 ${n} 个模型。每个供应商最多 ${MAX_MODELS} 个模型，其余的没有添加。`;

/** One model of the provider's own list: its name (and the catalogue's), its hints as tags, and 添加 or 已添加 · 移除. */
function SyncRow({ model, added, stored, full, onAdd, onRemove }) {
  const label = model.label && model.label.toLowerCase() !== model.name.toLowerCase() ? model.label : null;
  // Prefer an explicit edit in the open form over this listing's hints. A model already saved also
  // carries what its replies taught the service about tools, which still wins over the listing.
  const marks = abilityMarks(stored ? {
    ...model, ...providerAbilities({ ...stored, automaticAbilities: model }), tools: stored.tools ?? stored.learnedTools,
  } : model);
  return (
    <li>
      <div className="member-body">
        <span className="sync-name">
          <strong><LabLogo lab={labOfModel(model.name)} size={16} />{model.name}</strong>
          {label && <span className="muted"> · {label}</span>}
        </span>
        {(marks.length > 0 || !model.known) && (
          <span className="sync-tags">
            <ModelMarks marks={marks} />
            {!model.known && <Tag tone="muted">未收录</Tag>}
          </span>
        )}
        {/* What the listing says of how it would be called: one it could not be called through any ticked interface says why. */}
        {model.unavailable && <p className="field-msg" style={{ overflowWrap: "anywhere" }}>{modelUnavailableText(model.unavailable, model.declared)}</p>}
      </div>
      <div className="member-actions">
        {added ? (
          <>
            <span className="muted sync-added">已添加</span>
            <Btn small aria-label={`移除：${model.name}`} onClick={() => onRemove(model.name)}>移除</Btn>
          </>
        ) : (
          <Btn small aria-label={`添加：${model.name}`} disabled={full} reason={`最多 ${MAX_MODELS} 个模型`} onClick={() => onAdd([model])}>添加</Btn>
        )}
      </div>
    </li>
  );
}

/**
 * 同步模型: the provider's own model list (`listProviderModels`, its saved addresses and key), to search and add from.
 * Adding and removing edit the form's list (`models`, through `onAdd` / `onRemove`); `onDone(listingRev)` is 完成 (the form
 * decides whether that saves; `listingRev`, the revision of the listing shown, null when none was read), `onClose` closes it as
 * it is. `onListed(listingRev, names)` is told of every list read. `saving` and `saveError` are 完成's; a change of `relist` reads
 * the list again (after 完成 met a 409 `listing_stale`, `afterDone`), and `gone` names what that left out of the form.
 */
function SyncDialog({ provider, models, onAdd, onRemove, onDone, onClose, onListed = null, saving, saveError, relist = 0, afterDone = false, gone = [] }) {
  const { actions } = useStore();
  /** {status: "loading"} | {status: "ok", listed, unlisted, listingRev} | {status: "failed", text, noList} */
  const [load, setLoad] = useState({ status: "loading" });
  const [query, setQuery] = useState("");
  const [othersOpen, setOthersOpen] = useState(false);
  const [note, setNote] = useState(null);
  /** The list was read again after a read the service answered `listing_stale` (its addresses changed meanwhile). */
  const [reread, setReread] = useState(false);
  const generation = useRef(0);
  const listedNow = useRef(onListed);
  listedNow.current = onListed;

  const fetchList = useCallback(async () => {
    generation.current += 1;
    const mine = generation.current;
    setLoad({ status: "loading" });
    let res = await actions.listProviderModels(provider.id);
    // Read while an edit changed the addresses: read again at the addresses it has now (twice at most), and say so.
    for (let again = 0; again < 2 && !res.ok && res.error?.code === "listing_stale" && generation.current === mine; again += 1) {
      setReread(true);
      res = await actions.listProviderModels(provider.id);
    }
    if (generation.current !== mine) return;
    if (res.ok) {
      const listingRev = res.value.listingRev ?? null;
      setLoad({
        status: "ok",
        listed: res.value.listed,
        catalogue: res.value.source === "catalogue",
        sibling: res.value.source === "sibling",
        unlisted: res.value.unlisted ?? [],
        listingRev,
      });
      listedNow.current?.(listingRev, res.value.listed.map((m) => m.name));
    } else setLoad({ status: "failed", text: res.text, noList: noModelList(res.error), detail: res.error?.detail ?? null });
  }, [actions, provider.id]);
  useEffect(() => {
    fetchList();
    return () => {
      generation.current += 1;
    };
  }, [fetchList, relist]);

  const have = new Set(models.map((m) => m.name));
  const full = models.length >= MAX_MODELS;
  const listed = load.status === "ok" ? load.listed : [];
  const needle = query.trim().toLowerCase();
  const matches = (m) => !needle || m.name.toLowerCase().includes(needle) || (m.label ?? "").toLowerCase().includes(needle);
  const chat = listed.filter((m) => m.chat && matches(m));
  const others = listed.filter((m) => !m.chat && matches(m));
  // One budget of rows for both groups, the chat models first.
  const chatShown = chat.slice(0, SHOWN_ROWS);
  const othersShown = othersOpen ? others.slice(0, SHOWN_ROWS - chatShown.length) : [];
  // With text in the search box only the chat models it lists are added; with none, every chat model.
  const toAdd = listed.filter((m) => m.chat && !have.has(m.name) && matches(m));
  // What is added goes with the revision of the listing it was taken from (design §5).
  const add = (list) => onAdd(list, load.status === "ok" ? load.listingRev : null);

  const addAll = () => {
    const room = MAX_MODELS - models.length;
    const taken = toAdd.slice(0, Math.max(0, room));
    add(taken);
    setNote(taken.length < toAdd.length ? ADDED_AT_LIMIT(taken.length) : null);
  };
  const rows = (list) =>
    list.map((m) => <SyncRow key={m.name} model={m} added={have.has(m.name)} stored={models.find((s) => s.name === m.name)} full={full} onAdd={add} onRemove={onRemove} />);
  const more = (n) => n > 0 && <p className="muted">还有 {n} 个，请用搜索缩小范围</p>;
  // Read again (after 完成, or because the read itself met an address edit), and what that took out of the form.
  const status =
    afterDone || reread || gone.length > 0 ? `${afterDone || reread ? LISTING_REREAD : ""}${gone.length > 0 ? listingGone(gone) : ""}${afterDone ? AGAIN_DONE : ""}` : null;

  return (
    <Modal
      wide
      title={`${provider.name} 的模型${load.status === "ok" ? `（${listed.length}）` : ""}`}
      onClose={onClose}
      footer={
        // (Not while the list is read: what was added from it waits for the revision being read.)
        <Btn variant="primary" disabled={saving || load.status === "loading"} onClick={() => onDone(load.status === "ok" ? load.listingRev : null)}>
          {saving ? "保存中…" : "完成"}
        </Btn>
      }
    >
      {status && <p className="field-hint" role="status">{status}</p>}
      {load.status === "loading" && <p className="muted">正在读取供应商的模型列表…</p>}
      {load.status === "failed" &&
        (load.noList ? (
          <>
            <p className="field-hint" role="status">{load.text}</p>
            <UpstreamDetails detail={load.detail} />
          </>
        ) : (
          <div className="sync-failed">
            <p className="field-msg" role="alert">{load.text}</p>
            <UpstreamDetails detail={load.detail} />
            <Btn small onClick={fetchList}>重试</Btn>
            <p className="muted">{FAILED_BY_HAND}</p>
          </div>
        ))}
      {load.status === "ok" && listed.length === 0 && <p className="field-hint" role="status">供应商没有列出任何模型，可以手动添加。</p>}
      {/* The interfaces whose address gave no list this time (what was learned there before is kept). */}
      {load.status === "ok" && load.unlisted.map((p) => <p key={p} className="muted">{unlistedText(p)}</p>)}
      {load.status === "ok" && listed.length > 0 && (
        <>
          {load.catalogue && <p className="muted">{FROM_CATALOGUE}</p>}
          {load.sibling && <p className="muted">{FROM_SIBLING}</p>}
          <div className="sync-tools">
            <label className="search">
              <Search size={18} aria-hidden="true" />
              <input type="search" maxLength={100} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索模型" aria-label="搜索模型" />
            </label>
            <Btn small disabled={full || toAdd.length === 0} onClick={addAll}>{needle ? "添加全部匹配项" : "添加全部"}</Btn>
          </div>
          {note && <p className="field-hint" role="status">{note}</p>}
          <ul className="member-rows sync-rows" aria-label="供应商的模型">{rows(chatShown)}</ul>
          {more(chat.length - chatShown.length)}
          {chat.length === 0 && <p className="muted">{needle ? "没有找到匹配的对话模型。" : "供应商列出的都可能不是对话模型。"}</p>}
          {others.length > 0 && (
            <div className="sync-others">
              <Btn small variant="text" aria-expanded={othersOpen} aria-controls="sync-others-list" onClick={() => setOthersOpen(!othersOpen)}>
                可能不是对话模型（{others.length}）
              </Btn>
              {othersOpen && (
                <>
                  <ul id="sync-others-list" className="member-rows sync-rows" aria-label="可能不是对话模型">{rows(othersShown)}</ul>
                  {more(others.length - othersShown.length)}
                </>
              )}
            </div>
          )}
        </>
      )}
      {saveError && <p className="field-msg" role="alert">{saveError}</p>}
    </Modal>
  );
}

/**
 * One interface under 各接口地址 (design §11): its box (the last one ticked cannot be unticked), where it goes (填写 opens a field
 * for an address of its own, 清除 takes it off), what detection said of it, and, for an interface that is saved, 测试 on the
 * saved values (`test`: `{providerId, model, run, busy, disabled}`, null for one not saved; a change of `stamp` drops its result).
 */
function InterfaceRow({ protocol, ticked, last, own, ownError, address, suggestions, detected, test, stamp, onTick, onOpenOwn, onOwn, onClearOwn }) {
  const official = own === undefined ? suggestions?.[protocol] : undefined;
  const name = protocolLabel(protocol);
  const lastId = useId();
  const busyKey = `test:${protocol}`;
  const tested = useConnectionTest(test?.providerId ?? null, test?.model, test?.run ?? noRun, protocol, busyKey, test?.onAnswer);
  const { clear } = tested;
  useEffect(() => clear(), [stamp, clear, test?.model, test?.disabled, address]);
  const path = REQUEST_PATH[protocol] ?? "";
  // Before a tick, show the one destination the tick would choose. Keep the whole table: an interface absent from
  // a known vendor's list is different from a relay we know nothing about. A tick by hand cannot supply a missing
  // address, but a saved or detected interface already in use may know more than the list does.
  const inUse = ticked && (test !== null || detected === "present" || detected === "recent");
  let where;
  if (own !== undefined) where = address ? `${address}${path}` : "";
  else if (official && !ticked) where = `官方地址 · ${official}${path}`;
  else if (suggestions && !official && !inUse) where = "这家没有这个接口";
  else where = `跟随主地址${address ? ` · ${address}${path}` : ""}`;
  const word = detected ? `${DETECTION_WORDS[detected]}${!ticked && detected !== "present" && detected !== "recent" ? "，可手动勾选" : ""}` : null;
  return (
    <li>
      <div className="member-body">
        <label className="check">
          <input type="checkbox" checked={ticked} disabled={last} aria-describedby={last ? lastId : undefined} onChange={onTick} />
          <strong>{name}</strong>
        </label>
        {own !== undefined && (
          <Field label={`${name} 的地址`} error={ownError}>
            <input value={own} onChange={(e) => onOwn(e.target.value)} autoComplete="off" autoCapitalize="none" spellCheck={false} inputMode="url" />
          </Field>
        )}
        {where && <p className="muted interface-address" style={{ overflowWrap: "anywhere" }}>{where}</p>}
        {official && official !== address && (
          <p className="muted" style={{ overflowWrap: "anywhere" }}>
            {ticked && `官方地址 · ${official} `}
            <Btn small aria-label={`用官方地址：${name}`} onClick={() => onOwn(official)}>用这个地址</Btn>
          </p>
        )}
        {word && <p className="muted">{word}</p>}
        {last && <small id={lastId} className="muted">{LAST_TICK}</small>}
        {test && <TestResult result={tested.result} />}
      </div>
      <div className="member-actions">
        {own === undefined ? (
          <Btn small aria-label={`填写：${name}`} onClick={onOpenOwn}>填写</Btn>
        ) : (
          <Btn small aria-label={`清除：${name}`} onClick={onClearOwn}>清除</Btn>
        )}
        {test && (
          <Btn small aria-label={`测试：${name}`} disabled={test.busy !== null || test.disabled} reason={test.reason} onClick={tested.test}>
            {test.busy === busyKey ? "测试中…" : "测试"}
          </Btn>
        )}
      </div>
    </li>
  );
}
/** No action to run (an interface that is not saved has no 测试). */
const noRun = async () => ({ ok: false, error: { code: "busy_here" } });

/** The one question before a save that would send a live Agent's next turns elsewhere (409 `route_change`, design §6, §9). */
function RouteChangeModal({ changes, saving, onConfirm, onCancel, returnTo }) {
  const description = useId();
  // While its 保存 is on its way the save may still commit: nothing closes the question then (取消, 关闭, the backdrop; Escape and
  // Back are held by `locked`).
  const dismiss = () => {
    if (!saving) onCancel();
  };
  return (
    <Modal
      title="确认保存"
      onClose={dismiss}
      locked={saving}
      describedBy={description}
      returnTo={returnTo}
      footer={
        <>
          <Btn data-autofocus disabled={saving} onClick={dismiss}>取消</Btn>
          <Btn variant="primary" disabled={saving} onClick={onConfirm}>
            {saving ? "保存中…" : "保存"}
          </Btn>
        </>
      }
    >
      <p id={description} style={{ overflowWrap: "anywhere" }}>{routeChangeText(changes)}</p>
    </Modal>
  );
}

/**
 * Add (no `provider`) or edit one of my providers. The key is typed into an uncontrolled password field: it is never
 * held in React state, never written back into the page, read once when the request is built, and the field is emptied
 * as soon as that request is sent (whatever its answer). Editing sends only what changed; an empty key keeps the saved one.
 *
 * What was typed and not saved is there again when the same form is opened again (data/drafts.js), but for the key, which is kept nowhere:
 * one line says so, and 不要了 there, or 取消, throws it away.
 */
function ProviderForm(props) {
  const { fresh, drop } = useFreshForm();
  return <ProviderFields key={fresh} {...props} created={props.created === true && fresh === 0} onDrop={drop} />;
}

/** An address as it is kept with an unsaved form: without what may be a password or a key in it; "" while it does not read as an address (`https://me:password`, before its `@` is typed). */
const withoutSecrets = (address) => {
  const bare = address.replace(/^(\s*(?:[a-z][a-z0-9+.-]*:)?[\\/]*)[^\\/?#]*@/i, "$1").replace(/(?:\?|#\s*\S).*$/s, "");
  try {
    new URL(/^\s*[a-z][a-z0-9+.-]*:[\\/]/i.test(bare) ? bare : `https://${bare.trim()}`);
    return bare;
  } catch {
    return "";
  }
};

function ProviderFields({ provider = null, created = false, draftKey, onBack, onCreated, onDrop }) {
  const { state, dispatch, actions } = useStore();
  // From `GET /api/models`: a model's context when none is given, and the output limit of every call (null while unknown).
  const defaults = state.providerDefaults;
  const { busy, run } = useAction();
  const formRef = useRef(null);
  // The question opens after a round trip. The button that saved may have lost focus while disabled, and 完成's dialog
  // is gone altogether. Remember which action asked, so cancelling returns to that action on the form in both cases.
  const saveRef = useRef(null);
  const syncRef = useRef(null);
  const keyRef = useRef(null);
  const interfacesId = useId();
  /** What was typed here before and not saved: `{mine, over, newModel, key, address}` (the effect below that writes it), or null. */
  const keptAs = `provider:${draftKey}`;
  const formDraft = useFormDraft(keptAs);
  /** The page's address (from the page, not from the browser: the form is drawn before the address is written): a close or a move after an await is made only if the person is still here. */
  const at = `/settings/providers/${draftKey}`;
  const editing = provider !== null;
  // The interfaces as saved, and their own addresses (overrides) as saved, by interface (design §10).
  const saved = endpointsOf(provider);
  const savedTicks = inOrder(saved.map((e) => e.protocol));
  const savedOwn = Object.fromEntries(saved.filter((e) => e.override).map((e) => [e.protocol, e.baseUrl]));
  /**
   * The form: the name, the main address, the interfaces ticked (`ticks`), the address of their own being typed (`own`, by
   * interface: present while its field is open), and the ticks detection made (`autoTicks`: they go when what was detected
   * changes; the owner's own ticks stay).
   */
  const savedNow = { name: provider?.name ?? "", baseUrl: provider?.baseUrl ?? "", ticks: savedTicks, own: savedOwn, models: provider?.models ?? [] };
  /** What was saved as this form opened: a thing is mine where I changed it, not where the provider was changed elsewhere under the form. */
  const base = useRef(savedNow);
  const wasOver = (saved) => ({ ...saved, models: modelsKey(saved.models) });
  /** Each thing typed before comes back only over what it was typed over: a whole list from before would take out the models added elsewhere since. */
  const [draft] = useState(() => {
    if (formDraft.kept === null) return null;
    const { mine, over, ...rest } = formDraft.kept;
    const now = wasOver(savedNow);
    const back = Object.keys(mine).filter((what) => JSON.stringify(over[what]) === JSON.stringify(now[what]));
    return { ...rest, ...Object.fromEntries(back.map((what) => [what, mine[what]])), elsewhere: back.length < Object.keys(mine).length, shown: back.length > 0 || rest.newModel !== "" || rest.key || rest.address };
  });
  const [f, setF] = useState(() => ({
    name: draft?.name ?? savedNow.name,
    baseUrl: draft?.baseUrl ?? savedNow.baseUrl,
    ticks: savedTicks,
    autoTicks: [],
    ...draft?.ticks,
    own: draft?.own ?? { ...savedOwn },
  }));
  const [models, setModels] = useState(() => draft?.models?.list ?? savedNow.models.map(formModel));
  const latestModels = useRef(models);
  latestModels.current = models;
  /** Whether something is typed in the key field, and what is wrong with it: never the key itself. */
  const [key, setKey] = useState({ given: false, problem: "" });
  /**
   * A request carried the key and was refused: the field was emptied, so it says to fill it in again. When editing,
   * saving stays blocked until a key is typed or the owner chooses 保留原密钥 (never a silent "saved" without the key).
   */
  const [keyCleared, setKeyCleared] = useState(false);
  /** The owner chose 保留原密钥 (and has not typed a key since): a save that then changes nothing says the key was kept. */
  const keptKey = useRef(false);
  /** The service answered `key_required`: an address the saved key was not entered for (design §2); the key field says so. */
  const [keyRequired, setKeyRequired] = useState(false);
  const [touched, setTouched] = useState(false);
  const [refusal, setRefusal] = useState(null);
  const [newModel, setNewModel] = useState(draft?.newModel ?? "");
  const [newModelError, setNewModelError] = useState("");
  /** Names of the models whose 高级 is open. */
  const [open, setOpen] = useState(() => new Set());
  /** 各接口地址 open (folded to its summary otherwise). */
  const [interfacesOpen, setInterfacesOpen] = useState(false);
  /**
   * The last 检测接口 for what it was asked about (`inputs`, `detectionInputs()`): what it found (`found`: `[{protocol, result}]`; null
   * when it failed — it was asked, and the save does not ask the same again) and the own address each interface was asked at
   * (`asked`, by interface: null for the address derived from the main one). Null: none.
   */
  const [detection, setDetection] = useState(null);
  /** Why a save stopped at detection, or why detection could not be asked: the next step, in a sentence. */
  const [detectStop, setDetectStop] = useState("");
  /**
   * The 同步模型 dialog while open: `{dirtyBefore}`, whether the model list already differed from the saved one when it
   * opened. A provider just added without models opens it at once (this form is new for it, so only once).
   */
  const [sync, setSync] = useState(() => (created && provider !== null && provider.models.length === 0 ? { dirtyBefore: false } : null));
  const [syncError, setSyncError] = useState(null);
  /**
   * What the dialog says of a list read again: `afterDone`, 完成 met `listing_stale` and the list was read again (it is to be pressed
   * again); `gone`, the names a list read again took out of the form. And the count that makes it read again.
   */
  const [syncNotice, setSyncNotice] = useState(null);
  const [relist, setRelist] = useState(0);
  /**
   * The revision of a listing 同步模型 read whose models wait for 保存 (design §5): 保存 applies it. Set as soon as a model is
   * added from it, kept with the draft for Back and Forward. It goes with a save only while something waits for it (`listingWaits`):
   * names taken from it, or its 完成 (`revDone`: pressed while other changes waited, so the listing is applied with them).
   */
  const [pendingRev, setPendingRev] = useState(() => draft?.models?.pendingRev ?? null);
  const latestRev = useRef(pendingRev);
  latestRev.current = pendingRev;
  const [revDone, setRevDone] = useState(() => draft?.models?.revDone === true);
  const latestDone = useRef(revDone);
  latestDone.current = revDone;
  /** No listing waits any more. */
  const dropRev = () => {
    setPendingRev(null);
    setRevDone(false);
  };
  /**
   * A save the service answered 409 `route_change` (design §6), held while its question is open: `{patch, kind, proposed}`. In a ref, never
   * in React state and never drawn: a new key it carries is sent again on 保存 and dropped on 取消.
   */
  const pendingSave = useRef(null);
  const [question, setQuestion] = useState(null);
  /** A change of it drops every 测试 result shown (they were about what was saved and typed before). */
  const [testStamp, setTestStamp] = useState(0);
  const [testedRepair, setTestedRepair] = useState(null);
  const clearTests = () => {
    setTestedRepair(null);
    setTestStamp((n) => n + 1);
  };
  /**
   * Counts the owner's edits of the form (and the page being left): a detection, or a first save waiting for one, is about the
   * form as it was when it was asked; an edit since makes its answer stale, and nothing typed after it left is combined with it.
   */
  const edits = useRef(0);
  const edited = () => {
    edits.current += 1;
  };
  useEffect(() => edited, []);
  /** How many times the key was edited: what a detection was asked with, without the key. */
  const keyEdits = useRef(0);

  const address = f.baseUrl.trim();
  const addressChanged = editing && address !== provider.baseUrl;
  /** The address of its own typed for interface `p` (trimmed), or null: it follows the main address. */
  const ownOf = (p) => (typeof f.own[p] === "string" && f.own[p].trim() !== "" ? f.own[p].trim() : null);
  const ticksChanged = editing && f.ticks.join() !== savedTicks.join();
  /** The ticked interfaces whose own address is other than saved (a new one, another, or none any more). */
  const ownChanges = editing ? inOrder(f.ticks).filter((p) => ownOf(p) !== (savedOwn[p] ?? null)) : [];
  // 测试 and 同步模型 use the saved addresses and key: not while new ones wait to be saved.
  const unsaved = addressChanged || key.given || ticksChanged || ownChanges.length > 0;
  /** The origins the saved key was entered for, as far as the page knows them: the main address's and every interface's. */
  const savedOrigins = new Set(editing ? [provider.baseUrl, ...saved.map((e) => e.baseUrl)].map(originOf).filter(Boolean) : []);
  const originChanged =
    editing &&
    ((addressChanged && !savedOrigins.has(originOf(address))) ||
      f.ticks.some((p) => {
        const own = ownOf(p);
        const origin = own === null ? null : originOf(own);
        return origin !== null && !savedOrigins.has(origin);
      }));
  /** Where interface `p` is called: its own address, the saved one while nothing changed it, else what the main address derives. */
  const rowAddress = (p) => {
    const own = f.own[p];
    if (own !== undefined) {
      if (own === savedOwn[p]) return saved.find((e) => e.protocol === p)?.baseUrl ?? null;
      return own.trim() === "" ? null : storedBaseUrl(p, own);
    }
    if (!addressChanged) {
      const kept = saved.find((e) => e.protocol === p && !e.override);
      if (kept) return kept.baseUrl;
    }
    const main = rootAddress(address);
    return main ? derivedAddress(main.url, main.asTyped, p) : null;
  };

  // Adding needs a key. Editing keeps the saved one, unless the service said an address needs it (`key_required`: the page does
  // not know every origin the key was entered for, so an address that leaves the origins shown only asks, in the hint), or a new
  // key was refused and the owner has not yet said whether to type it again or keep the saved one.
  const keyError = key.given
    ? key.problem
    : editing
      ? keyRequired
        ? KEY_AGAIN
        : keyCleared
          ? KEY_NOT_SAVED
          : ""
      : keyCleared
        ? KEY_CLEARED
        : "请填写密钥";
  const offerKeep = editing && keyCleared && !key.given && !keyRequired;
  const contextErrors = Object.fromEntries(models.map((m) => [m.name, contextProblem(m.context)]));
  // An address is checked as typed when it is typed: a saved one left as it is goes nowhere and is not checked (it is the service's,
  // which may hold one the form would refuse — longer than the field once migrated, or a test service's http).
  const ownErrors = Object.fromEntries(f.ticks.filter((p) => ownOf(p) !== null && f.own[p] !== savedOwn[p]).map((p) => [p, addressProblem(f.own[p])]));
  const errors = { name: nameProblem(f.name), baseUrl: editing && !addressChanged ? "" : addressProblem(f.baseUrl), key: keyError };
  const invalid = [...Object.values(errors), ...Object.values(contextErrors), ...Object.values(ownErrors)].some(Boolean);
  const shown = (field) => (touched ? errors[field] : "");
  /** The key typed (or, while none is, the saved one) as the last detection found it: refused. Editing it, or the address, takes this away, and a 测试 it passes. */
  const keyRefused = detection?.keyRefused === true;
  const nameError = shown("name") || (refusal?.code === "name_taken" ? refusal.text : "");

  const keyHint = keyCleared
    ? KEY_CLEARED
    : !editing
      ? "保存后不会再显示，之后只显示最后 4 位。"
      : originChanged || keyRequired
        ? KEY_AGAIN
        : `留空保持 …${provider.keyLast4}`;

  /** What was detected is about the addresses and key it was asked with: once one changes, it goes, with the ticks it made. */
  const forgetDetection = () => {
    setDetection(null);
    setDetectStop("");
    setF((cur) => (cur.autoTicks.length === 0 ? cur : { ...cur, ticks: cur.ticks.filter((p) => !cur.autoTicks.includes(p)), autoTicks: [] }));
  };
  const set = (field) => (event) => {
    const value = event.target.value;
    edited();
    setF((cur) => ({ ...cur, [field]: value }));
    if (field === "name" && refusal?.code === "name_taken") setRefusal(null);
    if (field === "baseUrl") {
      setKeyRequired(false);
      forgetDetection();
      clearTests();
    }
  };
  /** The page's own 返回: what was typed stays for the next time, but for the key. */
  const leave = () => {
    // (A detection or a first save still on its way is about a form the owner has left: its answer creates nothing.)
    edited();
    pendingSave.current = null;
    if (keyRef.current) keyRef.current.value = "";
    onBack(at);
  };
  const cancel = () => {
    formDraft.done();
    leave();
  };
  // Kept as it is typed, each thing only where it differs from what is saved; of the key, only that one was typed (the line says it is to be
  // typed again). Nothing of mine left, or all of it saved: nothing is kept.
  useEffect(() => {
    const typed = {};
    let address = false;
    /** An address as it is kept; one that cannot be is asked for again. */
    const kept = (text) => {
      const bare = withoutSecrets(text);
      if (bare === "" && text.trim() !== "") address = true;
      return bare;
    };
    const mine = (what) => [base.current, savedNow].every((is) => JSON.stringify(f[what]) !== JSON.stringify(is[what]));
    if (mine("name")) typed.name = f.name;
    if (mine("baseUrl")) typed.baseUrl = kept(f.baseUrl);
    if (mine("ticks")) typed.ticks = { ticks: f.ticks, autoTicks: f.autoTicks };
    if (mine("own")) typed.own = Object.fromEntries(Object.entries(f.own).map(([p, own]) => [p, kept(own)]));
    const wire = models.map(wireModel);
    if (revDone || [base.current, savedNow].every((is) => listChanged(wire, is.models))) typed.models = { list: models, pendingRev, revDone };
    const was = wasOver(base.current);
    if (Object.keys(typed).length === 0 && newModel === "") formDraft.keep(null);
    else {
      const over = Object.fromEntries(Object.keys(typed).map((what) => [what, was[what]]));
      formDraft.keep({ mine: typed, over, newModel, key: key.given || draft?.key === true, address: address || (draft?.address === true && [f.baseUrl, ...Object.values(f.own)].includes("")) });
    }
  }, [f, models, pendingRev, revDone, newModel, key.given, provider]);
  const onKey = (event) => {
    const value = event.target.value;
    edited();
    keyEdits.current += 1;
    setKey({ given: value.trim() !== "", problem: value.trim() ? keyFormatProblem(value) : "" });
    setKeyCleared(false);
    keptKey.current = false;
    forgetDetection();
    clearTests();
  };
  /** The owner does not want to change the key after all: the saved one stays, and saving is possible again. */
  const keepSavedKey = () => {
    setKeyCleared(false);
    keptKey.current = true;
    keyRef.current?.focus();
  };
  /** The key leaves the page: the field is emptied (the request already holds it). */
  const dropKey = () => {
    if (keyRef.current) keyRef.current.value = "";
    setKey({ given: false, problem: "" });
  };

  // 各接口地址: a tick (the last one stays), an address of its own (typing one ticks its row), and taking it off.
  const toggleTick = (p) => {
    edited();
    // (What the service said of the key was about the addresses as they were.)
    setKeyRequired(false);
    setDetectStop("");
    setF((cur) => {
      const on = cur.ticks.includes(p);
      if (on && cur.ticks.length === 1) return cur;
      // Ticking an interface whose vendor documents another address for it than the main one gives: that address is
      // filled in (the owner sees it in the row and may change or clear it), so the tick never points at a path the vendor lacks.
      const official = !on && cur.own[p] === undefined ? suggestedAddresses(cur.baseUrl)?.[p] : undefined;
      const own = official && official !== rowAddress(p) ? { ...cur.own, [p]: official } : cur.own;
      return { ...cur, own, ticks: on ? cur.ticks.filter((x) => x !== p) : inOrder([...cur.ticks, p]), autoTicks: cur.autoTicks.filter((x) => x !== p) };
    });
  };
  const openOwn = (p) => setF((cur) => ({ ...cur, own: { ...cur.own, [p]: "" } }));
  const typeOwn = (p, value) => {
    edited();
    setKeyRequired(false);
    forgetDetection();
    setF((cur) => ({ ...cur, own: { ...cur.own, [p]: value }, ticks: inOrder([...new Set([...cur.ticks, p])]), autoTicks: cur.autoTicks.filter((x) => x !== p) }));
  };
  const clearOwn = (p) => {
    edited();
    setKeyRequired(false);
    forgetDetection();
    setF((cur) => {
      const own = { ...cur.own };
      delete own[p];
      return { ...cur, own };
    });
  };
  // A new interface has no routed model to try. When the relay refused one on its current interface, let 测试
  // ask for an actual answer from that same model here, without sending the conversation. A listing alone
  // cannot prove a repair. An explicit 高级 choice remains the owner's, even on a refusal.
  const [repairName, setRepairName] = useState(null);
  const refusedModels = editing ? provider.models.filter((m) => m.refused && m.interfaceBy !== "owner" && models.some((row) => row.name === m.name && !row.iface)) : [];
  const refusedModel = refusedModels.find((m) => m.name === repairName) ?? refusedModels[0];
  const testFor = (p) => {
    if (!editing || !savedTicks.includes(p)) return null;
    const model = refusedModel?.name ?? testModelOf(provider, p);
    const row = models.find((m) => m.name === model);
    const changed = model !== undefined && (!row || listChanged([wireModel(row)], provider.models.filter((m) => m.name === model)));
    const onAnswer = (ok) => {
      // A later call supersedes the old probe, including a probe that failed.
      setDetection((cur) => cur?.found ? { ...cur, found: cur.found.filter((d) => d.protocol !== p), keyRefused: cur.keyRefused && !ok } : cur);
      if (refusedModel) setTestedRepair(ok && p !== refusedModel.via ? { model, protocol: p } : null);
    };
    const reason = unsaved || keyCleared ? UNSAVED_CONNECTION : changed ? "请先保存模型设置，再测试。" : "";
    return { providerId: provider.id, model, run, busy, disabled: Boolean(reason), reason, onAnswer };
  };

  /**
   * The own addresses of the ticked interfaces, for a detection with the typed key (§4: to the typed addresses only), each as its row
   * shows it: a saved one untouched is its effective address used as typed (`#`: as stored, no version appended again).
   */
  const typedOwnAddresses = () =>
    inOrder(f.ticks)
      .filter((p) => ownOf(p) !== null)
      .map((p) => ({ protocol: p, baseUrl: f.own[p] === savedOwn[p] ? `${savedOwn[p]}#` : ownOf(p) }));
  /**
   * For a detection with the saved key, what differs from the saved own addresses: a new or changed one as typed, and none
   * (null: the interface's derived address) where a saved one was cleared or its row unticked, so it is not asked there.
   */
  const ownOverSaved = () =>
    ENDPOINT_ORDER.flatMap((p) => {
      const on = f.ticks.includes(p);
      const own = on ? ownOf(p) : null;
      if (own !== null && own !== (savedOwn[p] ?? null)) return [{ protocol: p, baseUrl: own }];
      if (own === null && savedOwn[p] !== undefined) return [{ protocol: p, baseUrl: null }];
      return [];
    });

  /**
   * The interfaces a detection found present AT THE ADDRESS IT ASKED: a row left unticked that holds an own address was not asked there
   * (only ticked rows' own addresses are sent: typedOwnAddresses) — its answer came from the main address, so it ticks nothing for that
   * row, and the key is never sent on to an address the owner turned off.
   */
  const presentAtAsked = (found) =>
    found.filter((d) => d.result === "present" && (f.ticks.includes(d.protocol) || ownOf(d.protocol) === null)).map((d) => d.protocol);

  /** What a detection when adding is asked about, the key as the count of its edits (never the key itself). */
  const detectionInputs = () => JSON.stringify([address, typedOwnAddresses(), keyEdits.current]);
  /**
   * The own address each interface is asked at by a detection made now (null: the address the main one derives): a ticked row's own
   * address; an unticked row is asked at the main address whatever its own (`typedOwnAddresses`, `ownOverSaved`).
   */
  const askedNow = () => Object.fromEntries(ENDPOINT_ORDER.map((p) => [p, f.ticks.includes(p) ? ownOf(p) : null]));
  /**
   * What the last detection said of interface `p`, when it was asked at the address its row shows now (its own address, or the one
   * the main address derives): an answer about another address is not shown beside this one.
   */
  const probeFor = (p) => {
    const answer = detection?.found && detection.asked[p] === ownOf(p) ? detection.found.find((d) => d.protocol === p) : null;
    // Older probes also used not_detected after a real HTTP answer. No answer because there was no candidate is
    // still unverified. A refusal or an unexpected reply means we tried and the check failed.
    return answer?.result === "not_detected" && answer.upstreamStatus !== undefined ? "failed" : answer?.result ?? "not_detected";
  };
  const detectedFor = (p) => {
    // A refusal today matters even where a real call once succeeded. Only a probe with no candidate
    // tells us nothing new: in that case the earlier reply still describes this address and key.
    const result = probeFor(p);
    if (result !== "not_detected") return result;
    const endpoint = saved.find((e) => e.protocol === p);
    const replied = refusedModel ? refusedModel.replied?.includes(p) : provider?.models.some((m) => m.replied?.includes(p));
    if (!key.given && endpoint && endpoint.baseUrl === rowAddress(p) && replied) return "recent";
    return result;
  };

  /**
   * 检测接口 (design §4): adding, or editing with a new key typed, the typed key to the typed addresses only; editing without
   * one, the saved key, with what was typed over the saved addresses. What is present is ticked when adding. Resolves with
   * what was found, or null (nothing asked: a field is wrong, or the request was refused, which is said).
   */
  const detect = async () => {
    const apiKey = keyRef.current?.value.trim() ?? "";
    const problems = [errors.baseUrl, key.given ? key.problem : editing ? "" : errors.key, ...Object.values(ownErrors)];
    if (problems.some(Boolean)) {
      setTouched(true);
      focusInvalid(formRef.current);
      return null;
    }
    const request =
      editing && !apiKey
        ? { providerId: provider.id, ...(addressChanged ? { baseUrl: address } : {}), overrides: ownOverSaved() }
        : { baseUrl: address, apiKey, overrides: typedOwnAddresses() };
    const inputs = detectionInputs();
    const askedAt = askedNow();
    setDetectStop("");
    const asked = edits.current;
    const res = await run("detect", () => settled(actions.detectInterfaces(request)), () => "");
    // Edited (or left) meanwhile: the answer is about what is no longer typed, and is dropped.
    if (edits.current !== asked) return null;
    if (res.ok || res.error?.code !== "busy_here") {
      // This detection's answer replaces the last one's, ticks included (the owner's own ticks stay), also when it failed — a failed
      // one is kept as asked (`found: null`): the save does not ask the same again (§11: once, and again only on 检测接口).
      const answers = res.ok ? (res.value?.detected ?? []) : null;
      const present = presentAtAsked(answers ?? []);
      setDetection({ found: answers, keyRefused: keyRefusedBy(answers ?? []), inputs, asked: askedAt });
      if (!editing) {
        setF((cur) => {
          const own = cur.ticks.filter((p) => !cur.autoTicks.includes(p));
          const added = present.filter((p) => !own.includes(p));
          return { ...cur, ticks: inOrder([...own, ...added]), autoTicks: added };
        });
      }
    }
    if (!res.ok) {
      if (res.error?.code !== "busy_here") setDetectStop(res.error?.error?.code === "provider_rejected" ? DETECT_KEY_UNUSABLE : refusalText(res.error));
      return null;
    }
    const found = res.value?.detected ?? [];
    if (keyRefusedBy(found)) focusInvalid(formRef.current);
    // Adding, and nothing answered at all: said now (a refused address reads in the line's own words).
    else if (!editing && found.length > 0 && detectionStop(found) === NO_ANSWER_ON_DETECT) setDetectStop(NO_ANSWER_ON_DETECT);
    return found;
  };

  const addModel = () => {
    const name = newModel.trim();
    const problem = modelNameProblem(name, models);
    setNewModelError(problem);
    if (problem) return;
    setModels((cur) => [...cur, { name, context: "", levels: null, ...NEW_MODEL_ROUTE }]);
    setNewModel("");
  };
  /**
   * 同步模型's 添加 and 添加全部: the models not in the list yet, as far as there is room; the listing's revision (`rev`) waits for
   * the save that carries them.
   */
  const addSynced = (list, rev = null) => {
    if (Number.isInteger(rev)) setPendingRev(rev);
    setModels((cur) => {
      const have = new Set(cur.map((m) => m.name));
      const fresh = list.filter((m) => !have.has(m.name)).slice(0, Math.max(0, MAX_MODELS - cur.length));
      return [...cur, ...fresh.map((m) => syncedModel(m, rev))];
    });
  };
  /** Names in the form taken from a listing and not saved yet: they go only with a listing's revision. */
  const fromListing = () => latestModels.current.filter((m) => m.fromListing && !provider?.models.some((s) => s.name === m.name));
  /** Whether a listing's revision is to go with a save: names taken from it wait for it, or its 完成 was pressed. */
  const listingWaits = () => latestDone.current || fromListing().length > 0;
  /** Takes models `names` off the form's list (their 高级 closed). */
  const dropModels = (names) => {
    if (names.length === 0) return;
    setModels((cur) => cur.filter((m) => !names.includes(m.name)));
    setOpen((cur) => new Set([...cur].filter((n) => !names.includes(n))));
  };
  /**
   * A list read again (only the newest listing can be applied; `names`, what it lists, `rev` its revision): the names taken from an
   * earlier listing that it still lists go with it; one it no longer lists leaves the form — it is not served at the addresses read
   * now, and saved with this revision it would be saved without where it was listed. Answers the names that left.
   */
  const rebase = (names, rev) => {
    const have = new Set(names);
    const waiting = fromListing();
    const gone = waiting.filter((m) => !have.has(m.name)).map((m) => m.name);
    dropModels(gone);
    const kept = waiting.length > gone.length;
    setPendingRev((cur) => (cur !== null || kept ? rev : null));
    return gone;
  };
  /** The dialog read the list (`names`, at revision `rev`): what waits is re-based on it, and the dialog names what left. */
  const relisted = (rev, names) => {
    if (!Number.isInteger(rev)) return;
    const gone = rebase(names, rev);
    if (gone.length > 0) setSyncNotice((cur) => ({ afterDone: cur?.afterDone ?? false, gone: [...new Set([...(cur?.gone ?? []), ...gone])] }));
  };
  /** The list read again at the saved addresses, what waits re-based on it: `{rev, gone}`, or null when it could not be read. */
  const reread = async () => {
    const res = await run("save", () => settled(actions.listProviderModels(provider.id)), () => "");
    if (!res.ok || !Number.isInteger(res.value?.listingRev)) return null;
    return { rev: res.value.listingRev, gone: rebase(res.value.listed.map((m) => m.name), res.value.listingRev) };
  };
  /** Whether a save moves an address or an interface: a listing read before it cannot be applied with it. */
  const movesAddresses = (patch) => "baseUrl" in patch || "interfaces" in patch || "overrides" in patch;
  /**
   * The list could not be read again: names taken from it stay (with what their owner set in 高级), waiting for a list that has them
   * — 保存 reads it again —; with none, what was read is dropped (a 完成 pressed for it is lost), as the sentence says.
   */
  const unread = () => {
    dropRev();
    const waiting = fromListing().map((m) => m.name);
    setRefusal({ code: "listing_stale", text: waiting.length > 0 ? listingUnread(waiting) : LISTING_EXPIRED });
  };
  /**
   * A save met 409 `listing_stale` (`patch`: what it sent): when the save moves no address, the list is read again at the saved
   * addresses and its revision waits for 保存 (`rebase`: a name it no longer lists leaves, and is named); when that read fails, the
   * listing's names wait (`unread`); when the save moves an address, they leave the form, as the sentence says. The owner's other
   * edits stay.
   */
  const recoverListing = async (patch) => {
    if ("apiKey" in patch) setKeyCleared(true);
    if (!movesAddresses(patch)) {
      const read = await reread();
      if (read === null) return unread();
      setRefusal({ code: "listing_stale", text: `${LISTING_REREAD}${read.gone.length > 0 ? listingGone(read.gone) : ""}${AGAIN_SAVE}` });
      return;
    }
    dropRev();
    dropModels(fromListing().map((m) => m.name));
    setRefusal({ code: "listing_stale", text: LISTING_DROPPED });
  };
  const changeModel = (name, next) => setModels((cur) => cur.map((m) => (m.name === name ? next : m)));
  const removeModel = (name) => {
    setModels((cur) => cur.filter((m) => m.name !== name));
    setOpen((cur) => new Set([...cur].filter((n) => n !== name)));
  };
  const toggle = (name) => setOpen((cur) => (cur.has(name) ? new Set([...cur].filter((n) => n !== name)) : new Set([...cur, name])));

  const refused = (error, sentKey) => {
    if (sentKey) setKeyCleared(true);
    if (error?.code === "busy_here") return;
    const code = error?.error?.code ?? "unknown";
    const text = refusalText(error);
    setRefusal({ code, text });
    // Gone meanwhile: the page goes back to the list, where this form's notice would not be seen.
    if (code === "not_found") dispatch({ type: "toast", text });
    if (code === "name_taken" || code === "key_required") focusInvalid(formRef.current);
  };

  const create = async () => {
    // The save is of the form as it is now: what is sent is taken here, and an edit while detection is asked stops it.
    const asked = edits.current;
    const typed = { name: f.name.trim(), baseUrl: address, apiKey: keyRef.current.value.trim() };
    // Detection runs once for what is typed (§4, §11), unless it already ran for exactly that; what it finds present is added to
    // the ticks made by hand. Nothing ticked then stops the save with the next step (§4: nothing is saved as Chat by default).
    let ticks = inOrder(f.ticks);
    // Asked for exactly this already: its answer; or it failed — reaching no provider, so asked again unless ticks made by hand let
    // the save go on without it (§4's "once" is about the owner's key; a save with nothing ticked must never stop for good).
    const handTicked = f.ticks.some((p) => !f.autoTicks.includes(p));
    const known = detection !== null && detection.inputs === detectionInputs() && (detection.found !== null || handTicked);
    let found = known ? detection.found : null;
    if (!known) {
      found = await detect();
      if (edits.current !== asked) return;
      const own = f.ticks.filter((p) => !f.autoTicks.includes(p));
      ticks = inOrder([...new Set([...own, ...presentAtAsked(found ?? [])])]);
    }
    if (ticks.length === 0) {
      if (found && keyRefusedBy(found)) return focusInvalid(formRef.current);
      // (Detection refused: its own sentence is already shown.)
      if (found) setDetectStop(detectionStop(found));
      setInterfacesOpen(true);
      return;
    }
    const overrides = ticks.filter((p) => ownOf(p) !== null).map((p) => ({ protocol: p, baseUrl: ownOf(p) }));
    const body = { ...typed, interfaces: ticks, ...(overrides.length > 0 ? { overrides } : {}) };
    const pending = run("save", () => settled(actions.createProvider(body)), () => "");
    dropKey();
    const res = await pending;
    if (!res.ok) return refused(res.error, true);
    if (!formDraft.done()) return;
    if (res.value?.id) onCreated(res.value.id, at);
    else onBack(at);
  };

  const closeSync = () => {
    setSync(null);
    setSyncError(null);
    setSyncNotice(null);
  };
  /** The provider was saved by 保存 (or by 保存 of its question): back to the list. */
  const savedOk = () => {
    dispatch({ type: "toast", text: "供应商已保存" });
    if (formDraft.done()) onBack(at);
  };
  /** 同步模型's 完成 was saved: the form holds the list as saved now (an automatic size stays blank). */
  const synced = (value, patch) => {
    if (Array.isArray(value?.models)) {
      base.current = { ...base.current, models: value.models };
      setModels(value.models.map(formModel));
    }
    dropRev();
    dispatch({ type: "toast", text: `已保存 ${value?.models?.length ?? patch.models?.length ?? latestModels.current.length} 个模型` });
    closeSync();
  };
  /**
   * What a save's answer leads to (`kind`: "save", the form's 保存; "sync", 同步模型's 完成; `inDialog`, whether that dialog is
   * still open to say a refusal). A `route_change` asks its question first, holding the save (`pendingSave`).
   */
  const settle = (res, patch, kind, inDialog) => {
    if (res.ok) return kind === "sync" ? synced(res.value, patch) : savedOk();
    if (res.error?.code === "busy_here") return undefined;
    const code = res.error?.error?.code;
    if (code === "route_change") {
      const proposed = res.error.error.changes ?? [];
      if (proposed.length === 0) {
        if ("apiKey" in patch) setKeyCleared(true);
        if (kind === "sync") closeSync();
        setRefusal({ code, text: "接口已变，请重新测试。" });
        void actions.loadProviders();
        return undefined;
      }
      pendingSave.current = { patch, kind, proposed };
      // Detection belongs to this edit only. A different model's success can light up the interface row but
      // must never vouch for this model in the question. Its own real reply comes from the service.
      const changes = proposed.map((change) => {
        const to = change.to;
        if (!to?.url || to.state === "recent") return change;
        const address = rowAddress(to.protocol);
        return address && to.url.startsWith(`${address}/`) ? { ...change, to: { ...to, state: probeFor(to.protocol) } } : change;
      });
      setQuestion({ changes, kind });
      if (kind === "sync") closeSync();
      return undefined;
    }
    if (inDialog) {
      // Read at addresses the provider no longer has: read again, and the owner chooses 完成 again.
      if (code === "listing_stale") {
        setSyncNotice((cur) => ({ afterDone: true, gone: cur?.gone ?? [] }));
        setRelist((n) => n + 1);
        return undefined;
      }
      // Gone meanwhile: the page goes back to the list; the reason is said there.
      if (code === "not_found") return dispatch({ type: "toast", text: refusalText(res.error) });
      setSyncError(refusalText(res.error));
      return undefined;
    }
    if (code === "key_required") setKeyRequired(true);
    if (code === "listing_stale") return recoverListing(patch);
    return refused(res.error, "apiKey" in patch);
  };

  const save = async () => {
    const patch = {};
    const name = f.name.trim();
    if (name !== provider.name) patch.name = name;
    if (addressChanged) patch.baseUrl = address;
    if (ticksChanged) patch.interfaces = inOrder(f.ticks);
    if (ownChanges.length > 0) patch.overrides = ownChanges.map((p) => ({ protocol: p, baseUrl: ownOf(p) }));
    const list = models.map(wireModel);
    if (listChanged(list, provider.models)) patch.models = list;
    // The saved key is the only one Sync can list with. Reading again before this save would only give us
    // another revision for the old key. Leave the typed key and unrelated edits in place for the owner's next
    // press, and take out just the additions whose sources the service could no longer confirm.
    if (keyRef.current.value.trim() && listingWaits()) {
      dropRev();
      dropModels(fromListing().map((m) => m.name));
      setRefusal({ code: "listing_stale", text: "旧密钥下的同步结果已清除。请先保存新密钥，再重新同步模型。" });
      return;
    }
    let rev = pendingRev;
    // Names from a listing whose revision no longer waits (its list could not be read again): it is read again first. A save that
    // moves an address cannot carry them (`recoverListing`); a read that fails, or no longer lists some of them, stops here and says so.
    if (rev === null && fromListing().length > 0) {
      if (movesAddresses(patch)) return recoverListing(patch);
      const read = await reread();
      if (read === null) return unread();
      if (read.gone.length > 0) return setRefusal({ code: "listing_stale", text: `${LISTING_REREAD}${listingGone(read.gone)}${AGAIN_SAVE}` });
      rev = read.rev;
    }
    // A revision goes only while something waits for it: an unrelated save never applies a listing nobody chose from.
    if (rev !== null && listingWaits()) patch.listingRev = rev;
    const apiKey = keyRef.current.value.trim();
    if (apiKey) patch.apiKey = apiKey;
    // A test since the provider was opened may now have proved an alternative. The server checks the stored
    // evidence under lock even on an otherwise empty save and asks before moving any live Agent.
    // Always name the one model under repair: another edit in the same save must not let a second refused model move.
    if (refusedModel) {
      patch.repair = !unsaved && testedRepair?.model === refusedModel.name ? testedRepair : { model: refusedModel.name };
    }
    if (Object.keys(patch).length === 0) {
      // (After 保留原密钥 the owner made a choice: it is confirmed, quietly, rather than met with nothing.)
      if (keptKey.current) dispatch({ type: "toast", text: KEY_KEPT });
      formDraft.done();
      onBack(at);
      return;
    }
    const pending = run("save", () => settled(actions.patchProvider(provider.id, patch)), () => "");
    dropKey();
    clearTests();
    settle(await pending, patch, "save", false);
  };

  /** The question's 保存: the held save again, with `confirm`. */
  const confirmQuestion = async () => {
    const held = pendingSave.current;
    if (!held) return;
    const res = await run("confirm", () => settled(actions.patchProvider(provider.id, { ...held.patch, confirm: held.proposed })), () => "");
    if (!res.ok && res.error?.code === "busy_here") return;
    pendingSave.current = null;
    setQuestion(null);
    settle(res, held.patch, held.kind, false);
  };
  /**
   * The question's 取消: nothing is saved. A key it held is not kept, nor one typed while its save was on its way (the field asks for it
   * again: the field, the page and the draft drop it); a listing it carried waits for 保存.
   */
  const cancelQuestion = () => {
    if (busy === "confirm") return;
    const held = pendingSave.current;
    pendingSave.current = null;
    setQuestion(null);
    const typed = (keyRef.current?.value ?? "") !== "";
    if (typed || (held && "apiKey" in held.patch)) {
      dropKey();
      setKeyCleared(true);
    }
    // The listing it carried waits again: chosen (its 完成 pressed) only when it was the dialog's 完成, or was so before.
    if (held && held.patch.listingRev !== undefined) {
      setPendingRev(held.patch.listingRev);
      setRevDone(held.kind === "sync" || latestDone.current);
    }
  };

  const submit = async (event) => {
    event.preventDefault();
    if (busy !== null) return;
    setTouched(true);
    setRefusal(null);
    if (invalid) {
      // A model whose context is wrong shows its 高级, and an interface whose own address is wrong its row, so the field can be seen and focused.
      const wrong = models.filter((m) => contextErrors[m.name]).map((m) => m.name);
      if (wrong.length > 0) setOpen((cur) => new Set([...cur, ...wrong]));
      if (Object.values(ownErrors).some(Boolean)) setInterfacesOpen(true);
      focusInvalid(formRef.current);
      return;
    }
    if (editing) await save();
    else await create();
  };

  const openSync = () => {
    setSyncError(null);
    setSyncNotice(null);
    setSync({ dirtyBefore: listChanged(latestModels.current.map(wireModel), provider.models) });
  };
  /**
   * 完成 (`rev`: the revision of the listing shown, null when none was read): what the dialog changed is in the form's list. With
   * nothing else unsaved in the form (name, addresses, key, a model list already changed before the dialog opened), that list is
   * saved at once with the listing applied (design §5: the listing's sources reach the saved models even when none was added);
   * otherwise both wait for 保存.
   */
  const finishSync = async (shownRev) => {
    // The list shown could not be read (this time): what was added before waits with its own revision.
    const rev = shownRev ?? pendingRev;
    const list = latestModels.current.map(wireModel);
    const changed = listChanged(list, provider.models);
    const otherChanges = sync.dirtyBefore || f.name.trim() !== provider.name || unsaved || keyCleared;
    if (otherChanges) {
      if (rev !== null) {
        setPendingRev(rev);
        setRevDone(true);
      }
      return closeSync();
    }
    if (!changed && rev === null) return closeSync();
    setSyncError(null);
    const patch = { ...(changed ? { models: list } : {}), ...(rev !== null ? { listingRev: rev } : {}) };
    const res = await run("sync", () => settled(actions.patchProvider(provider.id, patch)), () => "");
    return settle(res, patch, "sync", true);
  };

  const syncButton = (
    <Btn ref={syncRef} small disabled={busy !== null || unsaved} reason={UNSAVED_CONNECTION} onClick={openSync}>
      同步模型
    </Btn>
  );

  const onNewModelKey = (event) => {
    if (!isEnter(event)) return;
    event.preventDefault();
    addModel();
  };

  const askedAgain = [draft?.address && "地址", draft?.key && "密钥"].filter(Boolean).join("和");
  const keptAlso = `${askedAgain && `${askedAgain}要重新填。`}${draft?.elsewhere ? "在别处改过的几项，用的是现在保存的。" : ""}`;
  const ticked = inOrder(f.ticks);
  const suggestions = suggestedAddresses(address);
  const detectionLine = detection?.found?.map((d) => `${protocolLabel(d.protocol)} ${DETECTION_WORDS[detectedFor(d.protocol)]}`).join(" · ");

  return (
    <section className="page" aria-label={editing ? "编辑模型供应商" : "添加模型供应商"}>
      <button type="button" className="back" onClick={leave}>
        <ChevronLeft size={20} aria-hidden="true" /> 返回
      </button>
      <header className="profile-head">
        <div>
          <p className="eyebrow">模型供应商</p>
          <h2>{editing ? `编辑 ${provider.name}` : "添加供应商"}</h2>
        </div>
      </header>
      <form ref={formRef} className="page-body form" onSubmit={submit} noValidate>
        {created && <Notice tone="ok">已添加。请选择要使用的模型。</Notice>}
        {draft?.shown && <KeptDraft also={keptAlso} onDrop={() => onDrop(keptAs, peekDraft(keptAs))} />}
        <Field label="名称" hint="只给你自己看，用来区分不同的供应商。" error={nameError}>
          <input value={f.name} onChange={set("name")} autoComplete="off" placeholder="例如：我的 OpenAI" />
        </Field>
        <Field label="地址" hint={ADDRESS_HINT} error={shown("baseUrl")}>
          <input value={f.baseUrl} onChange={set("baseUrl")} autoComplete="off" autoCapitalize="none" spellCheck={false} inputMode="url" placeholder="https://api.example.com/v1" />
        </Field>
        <Field label="密钥" hint={keyHint} error={shown("key") || (keyRefused ? KEY_REFUSED_ON_DETECT : "")}>
          <input ref={keyRef} type="password" onChange={onKey} autoComplete="new-password" autoCapitalize="none" spellCheck={false} />
        </Field>
        {offerKeep && (
          <div className="member-actions">
            <Btn small onClick={keepSavedKey}>保留原密钥</Btn>
          </div>
        )}
        <div className="field">
          <div className="member-actions">
            <Btn small disabled={busy !== null} onClick={() => detect()}>
              {busy === "detect" ? "检测中…" : "检测接口"}
            </Btn>
          </div>
          {detectionLine && (
            <p className="field-hint detect-line" role="status" style={{ overflowWrap: "anywhere" }}>
              {detectionLine}
            </p>
          )}
          {refusedModels.length > 1 && (
            <Field label="测试模型">
              <select value={refusedModel.name} disabled={busy !== null} onChange={(e) => { clearTests(); setRepairName(e.target.value); }}>
                {refusedModels.map((m) => <option key={m.name} value={m.name}>{m.name}</option>)}
              </select>
            </Field>
          )}
          {refusedModel && <p className="field-hint">供应商拒绝了当前接口上的 {refusedModel.name}。可以在其他接口点“测试”，收到回复后点“保存”来更换接口。</p>}
          {detectStop && <p className="field-msg" role="alert">{detectStop}</p>}
        </div>
        <div className="field">
          <Btn
            small
            variant="text"
            className="interfaces-toggle"
            aria-expanded={interfacesOpen}
            aria-controls={interfacesOpen ? interfacesId : undefined}
            onClick={() => setInterfacesOpen(!interfacesOpen)}
          >
            各接口地址
            {ticked.length > 0 && <span className="muted interfaces-summary"> {ticked.map(protocolLabel).join("、")}</span>}
            <ChevronDown size={14} aria-hidden="true" style={interfacesOpen ? { transform: "rotate(180deg)" } : undefined} />
          </Btn>
          {interfacesOpen && (
            <ul id={interfacesId} className="member-rows" aria-label="各接口地址">
              {ENDPOINT_ORDER.map((p) => (
                <InterfaceRow
                  key={p}
                  protocol={p}
                  ticked={f.ticks.includes(p)}
                  last={f.ticks.length === 1 && f.ticks[0] === p}
                  own={f.own[p]}
                  ownError={touched ? (ownErrors[p] ?? "") : ""}
                  address={rowAddress(p)}
                  suggestions={suggestions}
                  detected={detectedFor(p)}
                  test={testFor(p)}
                  stamp={testStamp}
                  onTick={() => toggleTick(p)}
                  onOpenOwn={() => openOwn(p)}
                  onOwn={(value) => typeOwn(p, value)}
                  onClearOwn={() => clearOwn(p)}
                />
              ))}
            </ul>
          )}
        </div>

        {!editing && <p className="muted">{CREATE_MODELS_HINT}</p>}
        {editing && (
          <>
            <h3>模型</h3>
            <p className="muted">Agent 只能使用列在这里的模型。名称要和供应商那边的模型名完全一致。</p>
            {models.length === 0 ? (
              <div className="member-actions">
                <p className="muted">还没有模型。Agent 需要至少一个模型才能使用这个供应商。</p>
                {syncButton}
              </div>
            ) : (
              <ul className="member-rows" aria-label="模型列表">
                {models.map((m) => (
                  <ModelRow
                    key={m.name}
                    model={m}
                    open={open.has(m.name)}
                    error={touched ? contextErrors[m.name] : ""}
                    defaults={defaults}
                    interfaces={ticked}
                    onToggle={() => toggle(m.name)}
                    onChange={(next) => changeModel(m.name, next)}
                    onRemove={() => removeModel(m.name)}
                  />
                ))}
              </ul>
            )}
            <Field label="模型名称" hint={`最多 ${MAX_MODELS} 个模型。`} error={newModelError}>
              <input value={newModel} onChange={(e) => setNewModel(e.target.value)} onKeyDown={onNewModelKey} autoComplete="off" autoCapitalize="none" spellCheck={false} />
            </Field>
            <div className="member-actions">
              <Btn small onClick={addModel}>添加模型</Btn>
              {models.length > 0 && syncButton}
            </div>
            <p className="field-hint">同步模型会用已保存的地址和密钥。有的供应商不提供模型列表，这时请手动添加。</p>
            {unsaved && <Reason>请先保存新的接口地址或密钥，再测试连接或同步模型。</Reason>}
          </>
        )}

        <Notice tone="info">{PRIVACY_TEXT}</Notice>
        {refusal && refusal.code !== "name_taken" && refusal.code !== "key_required" && <Notice tone="warn">{refusal.text}</Notice>}
        <div className="form-actions">
          <Btn onClick={cancel}>取消</Btn>
          <Btn ref={saveRef} variant="primary" type="submit" disabled={busy !== null}>
            {busy === "save" ? "保存中…" : editing ? "保存" : "保存并选择模型"}
          </Btn>
        </div>
      </form>
      {editing && sync && (
        <SyncDialog
          provider={provider}
          models={models}
          onAdd={addSynced}
          onRemove={removeModel}
          onDone={finishSync}
          onClose={closeSync}
          onListed={relisted}
          saving={busy === "sync"}
          saveError={syncError}
          relist={relist}
          afterDone={syncNotice?.afterDone === true}
          gone={syncNotice?.gone ?? []}
        />
      )}
      {question && (
        <RouteChangeModal
          changes={question.changes}
          saving={busy === "confirm"}
          onConfirm={confirmQuestion}
          onCancel={cancelQuestion}
          returnTo={() => (question.kind === "sync" ? syncRef.current : saveRef.current)}
        />
      )}
    </section>
  );
}

/**
 * Settings › 模型供应商: my providers (read again whenever the section opens), and the form to add or edit one.
 * `back`: the settings back button (to the settings list on a phone).
 */
export function ProvidersPage({ back }) {
  const { state, dispatch, actions } = useStore();
  const up = useUp();
  // The form is a page of its own, and an address (/settings/providers/new, /settings/providers/<id>): Back is the list.
  const { providerId } = state.nav;
  const open = (id, created = false, replace = false) => dispatch({ type: "nav", replace, patch: { providerId: id, providerCreated: created } });
  const [load, setLoad] = useState("loading");
  const [removing, setRemoving] = useState(null);
  const reload = useCallback(async () => {
    setLoad("loading");
    const res = await actions.loadProviders();
    setLoad(res.ok ? "ok" : "failed");
  }, [actions]);
  useEffect(() => {
    reload();
  }, [reload]);
  // The limits shown with a model's context (normally loaded with the connection).
  const defaultsKnown = state.providerDefaults !== null;
  useEffect(() => {
    if (!defaultsKnown) actions.loadModels();
  }, [actions, defaultsKnown]);

  const providers = Object.values(state.providers);
  const editing = providerId && providerId !== "new" ? state.providers[providerId] ?? null : null;
  // An address of a provider that is not here (gone, never mine): the list, with a notice, and the entry is made the list.
  const gone = load === "ok" && providerId && providerId !== "new" && !state.providers[providerId];
  useEffect(() => {
    if (!gone) return;
    dispatch({ type: "nav", replace: true, patch: { providerId: null, providerCreated: false } });
    dispatch({ type: "toast", text: "找不到这个模型供应商" });
  }, [gone, dispatch]);

  if (providerId === "new") {
    return (
      <ProviderForm
        key="new"
        draftKey="new"
        onBack={up}
        onCreated={(id, at) => {
          // (The form ends in what it made: its entry becomes the new provider's page, if the person is still on the form.)
          if (window.location.pathname === at) open(id, true, true);
        }}
      />
    );
  }
  if (editing) return <ProviderForm key={editing.id} draftKey={editing.id} provider={editing} created={state.nav.providerCreated} onBack={up} />;

  const full = providers.length >= MAX_PROVIDERS;
  return (
    <section className="page" aria-label="模型供应商">
      {back}
      <header className="profile-head">
        <div className="grow">
          <h2>模型供应商</h2>
          <p className="muted">
            在模型服务商那里有账号的话，把它的接口地址和密钥填在这里，你的 Agent 就可以用它的模型回复。
            {state.webSearchAvailable === true ? "用自己的供应商时，模型本身不扣本站的点数，但联网搜索照样扣点。" : "用自己的供应商不扣本站的点数。"}
          </p>
        </div>
        <div className="head-actions">
          <Btn variant="primary" disabled={full} reason="最多只能添加 10 个模型供应商" onClick={() => open("new")}>
            <Plus size={16} aria-hidden="true" /> 添加供应商
          </Btn>
        </div>
      </header>
      <div className="page-body">
        {full && <Reason>最多只能添加 10 个模型供应商。删除不用的之后可以再添加。</Reason>}
        {load === "failed" && (
          <Reason>
            没能读取你的模型供应商，请重试。 <Btn small onClick={reload}>重试</Btn>
          </Reason>
        )}
        {providers.length > 0 ? (
          <ul className="member-rows" aria-label="我的模型供应商">
            {providers.map((p) => (
              <ProviderRow key={p.id} provider={p} onEdit={() => open(p.id)} onDelete={() => setRemoving(p)} />
            ))}
          </ul>
        ) : load === "loading" ? (
          <p className="muted">正在读取…</p>
        ) : load === "ok" ? (
          <p className="muted">还没有添加模型供应商。</p>
        ) : null}
      </div>
      {removing && <DeleteModal provider={removing} onClose={() => setRemoving(null)} />}
    </section>
  );
}
