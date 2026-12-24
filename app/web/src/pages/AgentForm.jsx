import { listenForDismissal } from "../ui/popover.js";
import React, { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useUp } from "../state/appHistory.js";
import { useStore } from "../data/store.jsx";
import { commonErrorText } from "../data/errorTexts.js";
import { peekDraft } from "../data/drafts.js";
import { AGENT_HANDLE_HINT, agentName as agentNameProblem, appellation as appellationProblem, namePart as namePartProblem } from "../auth/validation.js";
import { PROACTIVE_LEVELS, isProactiveLevel } from "../data/viewmodel.js";
import { levelCeilingText, ownKeyText } from "../data/othersCopy.js";
import { Btn, Field, HowCounted, Modal, Notice, Reason, Switch, focusInvalid } from "../ui/primitives.jsx";
import { isEnter, isEscape } from "../ui/keys.js";
import { Select } from "../ui/Select.jsx";
import { ONE_COLUMN_MAX } from "../ui/breakpoints.js";
import { useMediaQuery } from "../ui/pointer.js";
import { ChevronDown, ChevronLeft, Lock, Sparkles } from "../icons.js";
import { AgentAppellations } from "./AgentAppellations.jsx";
import { AvatarEditor } from "./AvatarEditor.jsx";
import { CreateLook, CreatedLook, LookDescription, LookField, useLookDescription } from "./LookEditor.jsx";
import { useDecision } from "./AgentChatBits.jsx";
import { LEVELS, ModelPicker, choiceList, effectiveLevel, modelKey, useModelSources } from "./ModelPicker.jsx";
import { refusalText, settled, useAction } from "./useAction.js";
import { CONNECT_COPY, ConnectAgent } from "./ConnectAgent.jsx";
import { randomPart, suggestHandle } from "./agentHandle.js";
import { PERSONA_MAX, chars, profileProblems } from "./agentProfile.js";
import { KeptDraft, useFormDraft, useFreshForm } from "./KeptDraft.jsx";

/** The prototype's two private-reply choices, by the service's `replyMode`. */
export const REPLY_MODES = [
  ["always", "收到消息时回复"],
  ["mention", "仅在我点名时回复"],
];
/** Who may call it with @ in a group it is in, by the service's `groupMentions` (the first is the default). */
export const GROUP_MENTIONS = [
  ["members", "所有群成员"],
  ["owner", "仅我"],
];

/** 和别的 Agent 聊天最多花 when nothing else is said, in points (the service's default). */
export const CHAIN_BUDGET_DEFAULT = "50";
/** The 记忆 switches: the form key, its label and what it says; the last two only matter while the first is on. */
export const MEMORY_HELPER = "记住关于你的事和自己学到的事。记忆每天有自己的额度，不占用你聊天的额度。";
export const MEMORY_SWITCHES = [
  ["memoryAsk", "先问我再记", "记之前先在会话里问你，你同意了才记。"],
  ["sharedNotes", "使用共用的“关于我”", "和你名下其他开着这一项的 Agent 共用同一份。"],
];
/** Asked, under 记忆, when it is turned back on for an Agent that has had it off (named `name`): the answer is sent at once (`catchUp`). */
const catchUpQuestion = (name) => `关掉期间聊过的内容，要不要也让${name}回顾一下？`;
/** Under the question: how far back it looks, from the site's own numbers (`GET /api/models` `memoryCatchUp`). */
const catchUpBounds = ({ days, lines }) => `最多回看最近 ${days} 天、每个群最近 ${lines} 条。`;
/** What the service takes when a switch is not said (the form's defaults, `recordFields`). */
export const MEMORY_DEFAULTS = { memory: true, memoryAsk: false, sharedNotes: true };
export const MEMORY_KEYS = Object.keys(MEMORY_DEFAULTS);
/** Under 主动参与群聊: what it does, or — the site having no judgement model — why it does nothing now. */
const PROACTIVE_HELPER = "打开后，群里有人说到擅长领域里的事，没人 @ 也可能回复。花的是你的点。";
const PROACTIVE_LOST = "站点现在没有配置判断模型，主动参与不会生效。可以先关掉。";
/**
 * 群里没找到时悄悄告诉我 (`whisperElsewhere`, on unless the record says off): when a search in a group finds nothing there but
 * it has it elsewhere, it whispers to me first (only I see it) and asks whether to tell the group.
 */
const ELSEWHERE_LABEL = "群里没找到时悄悄告诉我";
const ELSEWHERE_HELPER = "在别处查到了，会先悄悄问你要不要告诉大家。";
/** 联网搜索 (`webSearch`, on unless the record says off): shown only while the site offers web search (`webSearchAvailable`). */
const WEB_LABEL = "联网搜索";
const WEB_WORDS = "搜索词会发给外部的搜索服务。";
/** The line under 联网搜索 (the product owner's words): the price the service gives (`webSearchPoints`), then where the words go. */
const webHelper = (points) =>
  typeof points === "string" && /^\d{1,9}(\.\d)?$/.test(points) && points !== "0" ? `联网搜索由站点提供，每次约 ${points} 点，先用每日免费额度。${WEB_WORDS}` : WEB_WORDS;

/** What this Agent may spend while Agents talk among themselves (`chainBudget`): the line one needs to decide. */
const CHAIN_LABEL = "和别的 Agent 聊天最多花（点）";
const CHAIN_HINT = "花到这个数就先停下，有人说话后重新算。";
/**
 * How it is counted, folded: while the site offers web search, an Agent on its owner's own provider's model still costs nothing for its
 * model, but its web searches are charged, and the budget bounds them (fix round 1, I2).
 */
const CHAIN_RULES = {
  off: "只算被别的 Agent 叫到时花的点数，有人直接 @ 时不受这个数限制。用你自己供应商模型的 Agent 不扣点，这个数不起作用。",
  web: "只算被别的 Agent 叫到时花的点数，有人直接 @ 时不受这个数限制。用你自己供应商模型的 Agent，模型本身不扣点，但联网搜索扣点，也算在这个数里。",
};
// The chain budget's amount, as the service takes it.
const BUDGET_MIN = 1;
const BUDGET_MAX = 100000;
/** Points as the service counts them: whole points, and at most six decimals (micro-points). */
const POINTS = /^\d+(?:\.\d{1,6})?$/;
const BUDGET_WRONG = `请填写 ${BUDGET_MIN} 到 ${BUDGET_MAX} 之间的点数（最多 6 位小数）`;

/**
 * A number of points as typed (和别的 Agent 聊天最多花, or the owner's one number for others' use), as the decimal string sent (" 012.50 " →
 * "12.5"); null when it is not 1–100000 points with at most six decimals.
 */
export function budgetOf(text) {
  const typed = typeof text === "string" ? text.trim() : "";
  if (!POINTS.test(typed)) return null;
  const value = Number(typed);
  if (!(value >= BUDGET_MIN && value <= BUDGET_MAX)) return null;
  const [whole, fraction = ""] = typed.split(".");
  const kept = fraction.replace(/0+$/, "");
  const points = whole.replace(/^0+(?=\d)/, "");
  return kept ? `${points}.${kept}` : points;
}

/** 和别的 Agent 聊天最多花 left empty: not said at all (the service's default on create, the stored amount kept on edit). */
const blankBudget = (text) => typeof text !== "string" || text.trim() === "";

/** What is wrong with a budget's amount as typed (`budgetOf`): the sentence shown under it, or "" (also when left empty). */
const budgetProblem = (text) => (!blankBudget(text) && budgetOf(text) === null ? BUDGET_WRONG : "");

/** Opens an Agent's conversation, or waits for it to arrive when this client does not hold it yet. */
export function openAgentChat(state, dispatch, actions, conversationId, { replace = false } = {}) {
  if (!conversationId) {
    dispatch({ type: "toast", text: "会话还没有同步下来，请稍后在消息列表里查看" });
    return;
  }
  if (state.convs[conversationId]) {
    dispatch({ type: "nav/openConv", convId: conversationId, replace });
    return;
  }
  // (`replace` waits with it: the chat takes the entry of the page that asked, as it would have at once.)
  dispatch({ type: "nav", patch: { opening: { convId: conversationId, replace } } });
  actions.syncNow();
}

/** The name part's box, after my handle and the dot shown as a fixed prefix (`id` and `aria-*` come from `Field`). */
export function NamePartInput({ prefix, ...input }) {
  return (
    <span className="handle-input">
      <span className="handle-prefix">{prefix}</span>
      <input {...input} />
    </span>
  );
}

/**
 * The persona as it is sent: NUL dropped (the service refuses it), trimmed (the service stores it trimmed). The look's description is sent
 * the same way: it is checked like the persona (design 2026-12-07 §4), with its far limit and no shorter one.
 */
export const personaOf = (text) => text.replaceAll("\u0000", "").trim();
/** What the description box says when its text is over the persona's far limit (the only limit it has). */
const LOOK_TOO_LONG = `描述不超过 ${PERSONA_MAX} 个字`;

/** The editable fields of a record (an Agent of the view model, or none), as the form holds them. */
const recordFields = (a) => ({
  name: a?.name ?? "",
  intro: a?.intro ?? "",
  field: a?.field ?? "",
  persona: a?.persona ?? "",
  replyMode: a?.replyMode ?? "always",
  groupMentions: a?.groupMentions ?? "members",
  chainBudget: budgetOf(a?.chainBudget) ?? CHAIN_BUDGET_DEFAULT,
  proactive: a?.proactive === true,
  proactiveLevel: isProactiveLevel(a?.proactiveLevel) ? a.proactiveLevel : "normal",
  whisperElsewhere: a?.whisperElsewhere !== false,
  webSearch: a?.webSearch !== false,
  ownerAppellation: a?.ownerAppellation ?? "",
  // The service's defaults when the record says nothing: remembers, tells me nothing first, uses the shared 关于我.
  memory: a?.memory !== false,
  memoryAsk: a?.memoryAsk === true,
  sharedNotes: a?.sharedNotes !== false,
  reasoning: a?.reasoning ?? "none",
  // The levels of its replies for others and of its proactive replies (null: as its own).
  othersReasoning: a?.othersReasoning ?? null,
  proactiveReasoning: a?.proactiveReasoning ?? null,
  model: modelKey(a?.model ?? null),
});

/**
 * The two thinking levels of replies made for others (Owner decision 2026-11-26): one plain question each. (The others' level is for
 * every reply somebody else causes: a call in a group, and a visitor's message in a conversation with it.) Each keeps ONE short hint: the
 * most one reply at the level shown can cost, or what one on my own key counts (`ceilingOf`).
 */
export const OTHERS_LEVEL_LABEL = "回复别人时的思考程度";
export const PROACTIVE_LEVEL_LABEL = "主动回复时的思考程度";
/** The choice of that select that names no level of its own. */
const AS_EVER = "as_ever";
/** The setting 群里谁可以叫…: in the Agent's name once it has one (design §8), else 「这个 Agent」. */
export const groupMentionsQuestion = (name) => `群里谁可以叫${name ?? "这个 Agent"}`;

/**
 * The hint under a level select for the model `choice` at `level`, as the service says it: on a site model the most one reply to
 * someone else can cost there (`othersCeiling`, `GET /api/models`); on my own key or 不花点数 what each such reply counts (`othersOwnKeyPoints`),
 * whatever the level, with its web searches charged besides; null when the service says nothing.
 */
function ceilingOf(state, choice, level) {
  if (!choice || (choice.stale && !choice.kept)) return null;
  if (choice.model.source === "site" && choice.tier !== "none") {
    const points = choice.othersCeiling?.[level];
    return typeof points === "string" ? levelCeilingText(points) : null;
  }
  return typeof state.othersOwnKeyPoints === "string" ? ownKeyText(state.othersOwnKeyPoints) : null;
}

/**
 * The status line of the bottom bar while something an Agent needs is still empty (`missing`, in the form's order): one, by name
 * (「还差一样：模型」), or all of them (「还差：名称、模型」). (The button itself always reads 创建 Agent or 保存, disabled meanwhile.)
 */
export const missingText = (missing) => (missing.length === 1 ? `还差一样：${missing[0]}` : `还差：${missing.join("、")}`);

/**
 * Under 下面的可以先空着 (in the card Agent 档案, while the persona is empty): what happens when one of them is left empty — only an empty 人设 starts the conversation in which the
 * Agent (by its name as typed, 「Agent」 before it has one) works it out with me (the service's onboarding).
 */
export const laterLine = (name) => `人设留空的话，${name ? name : "Agent "}会在聊天里和你一起定。`;

/**
 * The quiet note at the foot of the create form's left column: where one talks with it, and what no Agent of the site's can do.
 */
export const CREATED_NOTE = "创建后，你和 Agent 会有一个专属会话；你也可以把 Agent 拉进你的群。Agent 不能运行程序，也不能操作你的电脑。";

/** The fields a draft is written from (`POST /api/agents/draft-persona`): each is checked as creating would check it. */
const DRAFT_FIELDS = ["name", "intro", "field", "ownerAppellation"];

/** Where each of the three things an Agent needs is filled in (focused when the form is sent while it is missing). */
const NEEDED_AT = { 名称: '[data-need="名称"]', 账号名: '[data-need="账号名"]', 模型: ".form-first .model-select button" };

/**
 * The boxes Enter sends a form from (the browser's implicit submission): one line of text. While the primary button is disabled the
 * browser sends nothing, so the form itself takes that Enter (`enterWhileMissing`).
 */
const SINGLE_LINE_TYPES = new Set(["text", "search", "url", "email", "tel", "password", "number"]);

/** The room kept between a field scrolled to (by Tab, by an error) and the top of the bottom bar, in px (`--form-bar-room`). */
export const BAR_FOCUS_GAP = 12;

/** The titles of the form's cards (the owner's layout, 2026-12-05), in their order — the phone's one column, and the DOM's. */
export const CARD_TITLES = {
  basics: (editing) => (editing ? "基本设置" : "基本设置（必填）"),
  profile: "Agent 档案",
  reply: "回复方式",
  group: "群聊",
  abilities: "能力",
  memory: "记忆",
};

/**
 * A phone: the app's mobile width (one column at a time, ui/breakpoints.js `ONE_COLUMN_MAX`). Only there do the four setting cards open and
 * close by their headings, with a summary under each title. Anywhere wider they are always open, whether the form is in one column or two
 * (that is the stylesheet's alone: a container query on the form's own width).
 */
const PHONE_FORM_QUERY = `(max-width: ${ONE_COLUMN_MAX}px)`;

/** Where there are no media queries (a test's window): not a phone. */
const phoneNow = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && Boolean(window.matchMedia(PHONE_FORM_QUERY)?.matches);

const optionLabel = (list, id) => list.find(([value]) => value === id)?.[1] ?? "";
const levelLabel = (id) => optionLabel(LEVELS, id);
/** The 记忆 switch that asks first (its label, said in the summary when it is on). */
const MEMORY_ASK_LABEL = MEMORY_SWITCHES.find(([key]) => key === "memoryAsk")[1];

/**
 * The one-line summaries under the setting cards' titles on a phone, from the form's own option labels: what each card is set
 * to now, as it would take effect. The thinking level only on a model whose levels are known (`reasoning` null otherwise, also for a
 * model no longer offered, whose saved level says nothing); 主动参与 only while it can take effect (the site judges and it is on),
 * 不主动参与 otherwise — also when it is saved on but the site has no judgement model. Never 它.
 */
export const CARD_SUMMARIES = {
  reply: ({ replyMode, reasoning = null }) => [optionLabel(REPLY_MODES, replyMode), reasoning && `思考：${levelLabel(reasoning)}`].filter(Boolean).join(" · "),
  group: ({ groupMentions, proactive }) => `${optionLabel(GROUP_MENTIONS, groupMentions)}可以叫 · ${proactive ? "主动参与" : "不主动参与"}`,
  abilities: ({ webSearch }) => `联网搜索：${webSearch ? "开" : "关"}`,
  memory: ({ memory, memoryAsk }) => (memory ? `记忆：开 · ${memoryAsk ? MEMORY_ASK_LABEL : "直接记"}` : "记忆：关"),
};

/**
 * One of the two cards of the left column (基本设置, Agent 档案): a region named by its heading, with what is said under the heading
 * (`sub`) and an icon before it (`icon`).
 */
function FormCard({ title, icon = null, sub = null, className = "", children }) {
  const id = useId();
  return (
    <section className={`form-card ${className}`.trim()} aria-labelledby={id}>
      <h3 id={id} className="form-card-title">
        {icon}
        {title}
      </h3>
      {sub}
      {children}
    </section>
  );
}

/**
 * One of the four setting cards of the right column: a region named by its title.
 *
 * Wider than a phone (`collapsible` false) a plain heading, always open. On a phone its heading is the button that opens and
 * closes it — named by the title, described by the one-line `summary` shown under it (so the summary is said once, as the description);
 * `startOpen` is its first state, kept across a resize. Closed, what it holds is not mounted at all (its values live in the form), so
 * nothing of it — not a list a select opened into `document.body` — is left out of the closed box; the empty body stays, `hidden`, for
 * the button's `aria-controls`. `opening` (a number, 0 for none) opens it whenever it changes to another non-zero value: a field in it
 * has an error to show.
 */
function SettingsCard({ title, summary, collapsible, startOpen, opening = 0, children }) {
  const id = useId();
  const [open, setOpen] = useState(startOpen);
  // Before the paint and before the frame in which the field in error takes the focus (`focusInvalid`), which a hidden box would refuse.
  useLayoutEffect(() => {
    if (opening) setOpen(true);
  }, [opening]);
  const titleText = <span id={`${id}-title`} className="form-card-name">{title}</span>;
  return (
    <section className="form-card form-settings" aria-labelledby={`${id}-title`}>
      <h3 className="form-card-head">
        {collapsible ? (
          <button
            type="button"
            className="form-card-toggle"
            aria-expanded={open}
            aria-controls={`${id}-body`}
            aria-labelledby={`${id}-title`}
            aria-describedby={`${id}-summary`}
            onClick={() => setOpen((was) => !was)}
          >
            <span className="form-card-label">
              {titleText}
              <span id={`${id}-summary`} className="form-card-summary">{summary}</span>
            </span>
            <ChevronDown size={18} aria-hidden="true" className="form-card-chevron" />
          </button>
        ) : (
          titleText
        )}
      </h3>
      <div id={`${id}-body`} className="form-card-body" hidden={collapsible && !open}>
        {(!collapsible || open) && children}
      </div>
    </section>
  );
}

/**
 * 更多 in the card 基本设置: the account name, filled in already, which few people change. It opens by itself when that box needs its person
 * (`forced`: emptied, wrong, taken), and stays open once it is right again: it never folds away what is being typed in.
 */
function More({ forced, children }) {
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    if (forced) setOpen(true);
  }, [forced]);
  const shown = open || forced;
  const toggle = (event) => {
    event.preventDefault();
    setOpen(!shown);
  };
  return (
    <details className="form-more" open={shown}>
      <summary onClick={toggle}>更多</summary>
      {children}
    </details>
  );
}

/** A setting as it would be stored (the text fields trimmed, points as sent), to compare with the record's. */
const storedValue = (setting, f) => {
  if (setting === "persona") return personaOf(f.persona);
  if (setting === "name" || setting === "intro" || setting === "field" || setting === "ownerAppellation") return f[setting].trim();
  if (setting === "chainBudget") return budgetOf(f[setting]) ?? f[setting].trim();
  return f[setting];
};

/**
 * Create (no `agent`) or edit one of my Agents: the prototype's form with the avatar, the account name, the model and
 * its reasoning level, and the persona (with 帮我起草) in place of the role. Refusals are shown in the form, never toasted.
 *
 * Editing sends only the fields the owner changed. While the form is open the record may change elsewhere (another
 * device, a confirmed persona proposal): a setting the owner has not touched then shows the new value; a setting they
 * have touched keeps their text, and a notice says that saving overwrites it.
 *
 * What was typed and not saved is there again when the same form is opened again (data/drafts.js), with one line that says so; 不要了
 * there, or 取消, throws it away.
 */
export function AgentForm(props) {
  const { fresh, drop } = useFreshForm();
  return <AgentFields key={fresh} {...props} onDrop={drop} />;
}

function AgentFields({ agent = null, connectOffered = false, connectRoutes = undefined, onDrop }) {
  const { state, dispatch, actions } = useStore();
  /** 「连接我自己的 Agent」 (external Agents, §8.1): the connect flow in place of this form, only where the caller offers it (none yet). */
  const [connecting, setConnecting] = useState(false);
  const { busy, run } = useAction();
  const sources = useModelSources();
  const formRef = useRef(null);
  const personaId = useId();
  const [random] = useState(randomPart);
  /** What was typed here before and not saved: `{f, over, handleTyped, look, picture}` (the effect below that writes it), or null. */
  const draftKey = `agent:${agent?.id ?? "new"}`;
  const formDraft = useFormDraft(draftKey);
  const { kept } = formDraft;
  const [f, setF] = useState(() => ({ ...recordFields(agent), handle: agent ? "" : suggestHandle("", random), ...kept?.f }));
  const [handleTyped, setHandleTyped] = useState(kept?.handleTyped === true);
  const [touched, setTouched] = useState(false);
  /** How many times the form was sent with a field in error (each opens the closed card that holds one: `SettingsCard` `opening`). */
  const [attempts, setAttempts] = useState(0);
  /** A phone now (live, so a phone turned into a wider window drops the buttons): only there are the setting cards collapsible. */
  const phone = useMediaQuery(PHONE_FORM_QUERY);
  /** The setting cards' first state: closed when the form opens on a phone, open otherwise (read once; then each card's own). */
  const [cardsOpen] = useState(() => !phoneNow());
  /** The avatar picked for an Agent that does not exist yet (sent right after the create). */
  const [avatarFile, setAvatarFile] = useState(null);
  /** A local file OR the quote chosen with 按档案生成. Once created the form gives way to the picture's result: no second create. */
  const [firstLook, setFirstLook] = useState(null);
  const [createdLook, setCreatedLook] = useState(null);
  /** The service's refusal of the last create or save: {code, text}. */
  const [refusal, setRefusal] = useState(null);
  /** The outcome of the last 帮我起草: {done: true} or {error: text}. */
  const [draftNote, setDraftNote] = useState(null);
  const [confirmDraft, setConfirmDraft] = useState(false);
  /** 帮我起草 was pressed: the errors of the fields a draft is written from are shown (`DRAFT_FIELDS`). */
  const [draftChecked, setDraftChecked] = useState(false);
  /** The settings the owner changed (typed, chosen, drafted); only these are ever sent when editing. */
  const edited = useRef(new Set(Object.keys(kept?.f ?? {})));
  /** The record's fields as this form last saw them, to tell what changed elsewhere. */
  const record = recordFields(agent);
  const recordKey = JSON.stringify(record);
  const seen = useRef(record);
  const current = useRef(f);
  current.current = f;
  /** What the record said of each setting I changed when I first did, and of the look's description. */
  const over = useRef({ ...kept?.over });
  const lookText = agent?.look?.description ?? "";
  // (A setting kept that was changed elsewhere since it was typed is as one changed under an open form. A picture changed since is said
  // under the description's own box: LookEditor.jsx.)
  const [changedElsewhere, setChangedElsewhere] = useState(() =>
    Object.entries(over.current).some(([setting, was]) =>
      setting === "lookDescription" ? kept.look?.lookRevision === (agent?.look?.revision ?? 0) && was !== lookText : was !== storedValue(setting, record),
    ),
  );
  const editing = agent !== null;
  /**
   * An external Agent (design 2026-12-01 revision 4, §2.1, §9; task W1): its owner's own product replies, so its form asks for no model and
   * offers nothing that generates a reply on the site's side — no model, levels, 帮我起草, proactive replies, whisper elsewhere or web
   * search. Its ordinary settings (name, avatar, intro, field, persona, reply settings, appellations, memory) are edited as any Agent's.
   */
  const external = agent?.external ?? null;
  /** 记忆 turned back on for an Agent that has had it off: the question whether to look back is open (nothing is on until it is answered). */
  const [askCatchUp, setAskCatchUp] = useState(false);
  const catchUpRef = useRef(null);
  const catchUp = useDecision();
  /** How many answers to that question were refused (each opens 记忆 again, closed meanwhile on a phone: `SettingsCard` `opening`). */
  const [catchUpRefusals, setCatchUpRefusals] = useState(0);
  /** The refusal of a create or save shown above the bar (scrolled into view when it comes: the button pressed may be far from it). */
  const refusalRef = useRef(null);
  const barRef = useRef(null);

  // The look's description (形象): the form's own field, saved with 保存 together with the revision it is about (LookEditor.jsx).
  const look = useLookDescription({ agent, run, asSent: personaOf, onChangedElsewhere: () => setChangedElsewhere(true), kept: kept?.look });

  // Kept as it is typed: the settings I changed (`over`: what the record said of them), the look's description, and that a picture was
  // picked (a file cannot be kept; the line says so). Nothing of mine left, or all of it saved: nothing is kept.
  const picked = Boolean(avatarFile || firstLook?.file);
  useEffect(() => {
    const mine = [...edited.current].filter((setting) => setting in record && storedValue(setting, f) !== storedValue(setting, record));
    const description = look.patch();
    const now = mine.map((setting) => [setting, storedValue(setting, record)]);
    if ("lookDescription" in description) now.push(["lookDescription", lookText]);
    over.current = Object.fromEntries((agent ? now : []).map(([setting, is]) => [setting, setting in over.current ? over.current[setting] : is]));
    if (mine.length === 0 && !handleTyped && Object.keys(description).length === 0) return formDraft.keep(null);
    formDraft.keep({
      f: { ...Object.fromEntries(mine.map((setting) => [setting, f[setting]])), ...(agent ? {} : { handle: f.handle }) },
      over: over.current,
      handleTyped,
      look: description,
      picture: picked,
    });
  }, [f, handleTyped, look.box.value, recordKey, picked]);

  // The bar covers the foot of the form's scroll area: what the browser scrolls to (Tab, an error, the refusal) is kept clear of it by its
  // height as drawn — one line of status or two, the home indicator's room — and its distance from the foot, plus `BAR_FOCUS_GAP`. That
  // distance is its `bottom` AND the form's own bottom padding (a desktop's 28px: the stuck bar keeps clear of the padding too, while the
  // scroll-padding counts from the very foot of the scroll area).
  useLayoutEffect(() => {
    const bar = barRef.current;
    const form = formRef.current;
    if (!bar || !form) return undefined;
    const measure = () => {
      const lifted = (parseFloat(window.getComputedStyle(bar).bottom) || 0) + (parseFloat(window.getComputedStyle(form).paddingBottom) || 0);
      form.style.setProperty("--form-bar-room", `${Math.ceil(bar.offsetHeight + lifted + BAR_FOCUS_GAP)}px`);
    };
    measure();
    if (typeof ResizeObserver !== "function") return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    observer.observe(form);
    return () => observer.disconnect();
  }, []);

  // Esc, or a press anywhere else, closes the question and leaves 记忆 off (not while its answer is being sent).
  useEffect(() => {
    if (!askCatchUp || catchUp.busy !== null) return undefined;
    const outside = (event) => {
      if (!catchUpRef.current?.contains(event.target)) setAskCatchUp(false);
    };
    const escape = (event) => {
      if (isEscape(event)) setAskCatchUp(false);
    };
    return listenForDismissal(outside, escape);
  }, [askCatchUp, catchUp.busy]);

  // Memory turned out to be on already (turned on elsewhere, another tab): there is nothing left to ask.
  useEffect(() => {
    if (record.memory) setAskCatchUp(false);
  }, [record.memory]);

  // Keyed by the record's values (the view model makes a new Agent object whenever anything changes).
  useEffect(() => {
    if (!editing) return;
    const now = JSON.parse(recordKey);
    const before = seen.current;
    seen.current = now;
    const changed = Object.keys(now).filter((setting) => storedValue(setting, now) !== storedValue(setting, before));
    const theirs = changed.filter((setting) => !edited.current.has(setting));
    if (theirs.length > 0) {
      setF((cur) => {
        const next = { ...cur };
        for (const setting of theirs) next[setting] = now[setting];
        return next;
      });
    }
    // A setting I changed that now differs from the record (my own save brings back what I typed: no notice).
    if (changed.some((setting) => edited.current.has(setting) && storedValue(setting, current.current) !== storedValue(setting, now))) setChangedElsewhere(true);
  }, [recordKey, editing]);

  const options = choiceList(sources, agent?.model ?? null, agent?.reasoning ?? "none");
  // A new Agent has a model from the start (`first`), until I choose another: no choice of mine, so nothing to be asked about on leaving.
  // Once one is shown it stays as long as it is offered: the list held is shown while a fresh one is read, and another order there, or a
  // model put first since, must not change under my eyes what I am about to create. Only one that is gone gives way to the first.
  const [given, setGiven] = useState("");
  const first = options.some((o) => o.key === given) ? given : sources.choices.first;
  if (!editing && sources.status === "ready" && first !== given) setGiven(first);
  const modelNow = f.model || (editing ? "" : first);
  const choice = sources.status === "ready" ? options.find((o) => o.key === modelNow) ?? null : null;
  // The model the Agent has (saved): its look's 画一张 draws with it, whatever the form now holds unsaved.
  const savedChoice = agent && sources.status === "ready" ? options.find((o) => o.key === modelKey(agent.model ?? null)) ?? null : null;
  const levels = choice?.levels ?? ["none"];
  // The level shown is the one it runs at (`effectiveLevel`); the saved one (`f.reasoning`) is kept until I pick another.
  const reasoning = effectiveLevel(levels, f.reasoning);
  // The same for the two levels of replies it makes for others: what shows, and is sent, is the level that would run on this model.
  const [othersReasoning, proactiveReasoning] = [f.othersReasoning, f.proactiveReasoning].map((level) => (level === null ? null : effectiveLevel(levels, level)));
  const levelOptions = LEVELS.filter(([id]) => levels.includes(id)).map(([id, label]) => ({ value: id, label }));
  /** Under each of the two levels for others: the most one reply at the level shown can cost (none when the service says nothing). */
  const levelHint = (level) => {
    const hint = ceilingOf(state, choice, level);
    return hint === null ? undefined : hint;
  };
  // Only for a model whose levels are KNOWN (one that is offered, or one taken off the shelf that this Agent keeps: `kept`): a model no
  // longer offered otherwise has none listed here, and its entry in the picker carries the Agent's own saved level only so that it can be
  // kept, which says nothing of what the model lists.
  const known = Boolean(choice) && (!choice.stale || choice.kept === true);
  const thinks = !external && known && levels.some((level) => level !== "none");

  // 主动参与群聊 is offered (and sent) only while the site has a judgement model; its level and amount only while it is on.
  // Without one, an Agent that has it on still shows the switch alone, saying why, so that it can be turned off: never on.
  // Before the site's models have answered (null) neither is shown.
  const proactiveOffered = !external && state.proactiveAvailable === true;
  // 联网搜索: only while the site offers web search; otherwise neither shown nor sent.
  const webOffered = !external && state.webSearchAvailable === true;
  const proactiveOffOnly = !external && state.proactiveAvailable === false && record.proactive;
  const proactiveAsked = proactiveOffered && f.proactive;

  const name = f.name.trim();
  const intro = f.intro.trim();
  const field = f.field.trim();
  const persona = personaOf(f.persona);
  const profile = Boolean(persona || intro || field);
  const chosen = firstLook?.points && profile && name && choice?.canDraw && state.picturesAvailable && firstLook.points === state.picturePoints;
  // Clearing the profile, losing the model or seeing another price cancels the press. It cannot come back by itself.
  useEffect(() => {
    if (firstLook?.points && !chosen) setFirstLook(null);
  }, [firstLook, chosen]);
  const ownerAppellation = f.ownerAppellation.trim();
  const errors = {
    name: agentNameProblem(f.name),
    handle: agent ? "" : namePartProblem(f.handle),
    ...profileProblems({ intro, field, persona }),
    chainBudget: budgetProblem(f.chainBudget),
    ownerAppellation: appellationProblem(f.ownerAppellation),
    lookDescription: look.picture && chars(look.sent) > PERSONA_MAX ? LOOK_TOO_LONG : "",
  };
  const invalid = Object.values(errors).some(Boolean);
  // A field's error shows once the form was submitted, or — for the fields a draft is written from — once 帮我起草 was pressed.
  const shown = (key) => (touched || (draftChecked && DRAFT_FIELDS.includes(key)) ? errors[key] : "");
  const handleError = shown("handle") || (refusal?.code === "handle_taken" ? refusal.text : "");

  // What keeps the form from being sent that is not a field left empty (said beside the buttons, as before).
  // (An external Agent — its owner's own product replies — asks for no model: nothing of the models blocks its form. W1, re-applied on the card form.)
  const blockReason = external ? "" : sources.status === "loading" ? "正在读取可用的模型…" : !choice && sources.nothing ? "还没有可用的模型，需要先添加模型供应商" : "";
  // The three things an Agent needs, still empty: the status line of the bottom bar says them (`missingText`)
  // until none is. While a reason above holds, the model is not something to fill in now: only 名称 and 账号名 are said.
  const missing = [!name && "名称", !agent && !f.handle.trim() && "账号名", !external && !choice && "模型"].filter(Boolean);
  const missingShown = blockReason ? missing.filter((what) => what !== "模型") : missing;
  // 帮我起草 needs a name and a model that can be called (what its hint says); a field it is written from that creating would
  // refuse is shown, inline, when it is pressed, and nothing is drafted (`askDraft`).
  // (A model taken off the shelf that this Agent keeps drafts too: the service lets the form of the Agent that uses it, `agentId`.)
  const draftReady = !external && Boolean(name) && known;
  const draftInvalid = DRAFT_FIELDS.some((key) => errors[key]);

  /** A setting chosen (a Select's value) or typed (`set`: an input's change). */
  const setValue = (key) => (value) => {
    edited.current.add(key);
    setF((cur) => ({ ...cur, [key]: value }));
  };
  const set = (key) => (event) => setValue(key)(event.target.value);
  /** The box a budget's amount is typed in (`budgetOf`). */
  // Left empty it is not said: its placeholder is what then holds (the service's default on create, the stored amount on edit).
  const budgetBox = (key) => <input value={f[key]} onChange={set(key)} inputMode="decimal" autoComplete="off" placeholder={agent ? record[key] : CHAIN_BUDGET_DEFAULT} />;
  const setProactive = (event) => {
    const value = event.target.checked;
    edited.current.add("proactive");
    setF((cur) => ({ ...cur, proactive: value }));
  };
  /** One of the two levels of replies for others: as the Agent's own (`null`) until I pick one. */
  const levelForOthers = (key, label, level) => (
    <Field label={label} hint={levelHint(level ?? reasoning)}>
      <Select
        value={level ?? AS_EVER}
        onChange={(value) => setValue(key)(value === AS_EVER ? null : value)}
        listLabel={label}
        options={[{ value: AS_EVER, label: `跟平时一样（${levelLabel(reasoning)}）` }, ...levelOptions]}
      />
    </Field>
  );
  const setSwitch = (key) => (event) => {
    const value = event.target.checked;
    edited.current.add(key);
    setF((cur) => ({ ...cur, [key]: value }));
  };
  /**
   * 记忆: turned back on for an Agent that has had it off (not the create form), it is not just flipped — the question under it asks
   * whether what was said while it was off is to be looked back at, and its answer turns it on at once (`answerCatchUp`). Off is one click.
   */
  const setMemory = (event) => {
    if (editing && event.target.checked && !record.memory && !f.memory) {
      // The form's 记忆 equals the record's (off) again: an earlier change of it in this form is no change any more, so 保存 never
      // sends it, and the record (turned on by the answer, or elsewhere) is what the switch shows.
      edited.current.delete("memory");
      setAskCatchUp(true);
      return;
    }
    setAskCatchUp(false);
    setSwitch("memory")(event);
  };
  const answerCatchUp = async (lookBack) => {
    const res = await catchUp.decide(lookBack ? "back" : "later", actions.patchAgent(agent.id, { memory: true, catchUp: lookBack }));
    // On: the record says so, and the switch shows it (a setting this form did not change follows the record).
    if (res.ok && catchUp.mounted.current) setAskCatchUp(false);
    // Refused: said under the question, in 记忆 — opened again if it was closed while the answer was on its way.
    if (!res.ok && catchUp.mounted.current) setCatchUpRefusals((n) => n + 1);
  };
  const setName = (event) => {
    const value = event.target.value;
    edited.current.add("name");
    setF((cur) => ({ ...cur, name: value, handle: agent || handleTyped ? cur.handle : suggestHandle(value, random) }));
  };
  const setHandle = (event) => {
    const value = event.target.value;
    setHandleTyped(true);
    setF((cur) => ({ ...cur, handle: value }));
    if (refusal?.code === "handle_taken") setRefusal(null);
  };
  const setModel = (key) => {
    if (key !== modelNow && firstLook?.points) setFirstLook(null);
    edited.current.add("model");
    // The level is not touched by it: `f.reasoning` stays the one saved or picked, and what shows (and is sent with a new model) is
    // the level that runs on the model chosen now (`effectiveLevel`, above). So a model picked and the first picked again changes
    // nothing, and the level I picked comes back on a model that lists it.
    setF((cur) => ({ ...cur, model: key }));
  };
  const setPersona = (event) => {
    const value = event.target.value;
    edited.current.add("persona");
    setF((cur) => ({ ...cur, persona: value }));
    // Whatever the last draft said is about text that is no longer there.
    if (draftNote) setDraftNote(null);
  };
  const pickAvatar = (file) => setAvatarFile(file);

  const back = useUp();
  /** 取消: what was typed is not wanted (返回 and any other way out keep it). */
  const cancel = () => {
    formDraft.done();
    back();
  };

  /** A refusal to show in the form (`busy_here`: another action of this form is running, nothing to say). */
  const refused = (error) => {
    if (error?.code === "busy_here") return;
    const code = error?.error?.code ?? "unknown";
    // The picture changed since the description was typed (nothing of the save was kept): said under the box, which shows the new one's
    // text once the Agent is read again; 保存 again sends the rest.
    if (look.refused(code)) return;
    setRefusal({ code, text: refusalText(error) });
    if (code === "agent_limit") actions.loadUsage();
    if (code === "handle_taken") focusInvalid(formRef.current);
  };

  const create = async () => {
    const body = { namePart: f.handle, name };
    if (intro) body.intro = intro;
    if (field) body.field = field;
    if (persona) body.persona = persona;
    body.replyMode = f.replyMode;
    body.groupMentions = f.groupMentions;
    // Left empty: not said (the service's default).
    if (!blankBudget(f.chainBudget)) body.chainBudget = budgetOf(f.chainBudget);
    // Said only when it is one of its own (the service's default: as the Agent's).
    if (thinks && othersReasoning !== null) body.othersReasoning = othersReasoning;
    if (thinks && proactiveAsked && proactiveReasoning !== null) body.proactiveReasoning = proactiveReasoning;
    // Said only when it is on (off is the service's default).
    if (proactiveAsked) Object.assign(body, { proactive: true, proactiveLevel: f.proactiveLevel });
    if (ownerAppellation) body.ownerAppellation = ownerAppellation;
    // Said only when it is off (on is the service's default).
    if (!f.whisperElsewhere) body.whisperElsewhere = false;
    if (webOffered && !f.webSearch) body.webSearch = false;
    // Said only when it is not the service's default.
    for (const key of MEMORY_KEYS) if (f[key] !== MEMORY_DEFAULTS[key]) body[key] = f[key];
    body.reasoning = reasoning;
    body.model = choice.model;
    if (chosen) body.lookPoints = firstLook.points;
    const res = await run(
      "save",
      async () => {
        const created = await settled(actions.createAgent(body));
        // Only creation itself can refuse the form. Both files belong to the Agent we already have, and the drawing (if
        // chosen) to its greeting on the server. Never ask for a second creation because a file or the progress read failed.
        if (created?.id && (chosen || firstLook?.file)) {
          const status = firstLook.file ? "uploading" : created.firstLook ?? "unknown";
          setCreatedLook({ created, status });
          const avatar = avatarFile ? actions.uploadAgentAvatar(created.id, avatarFile).catch(() => ({ ok: false })) : null;
          if (firstLook.file) {
            const uploaded = await actions.uploadAgentLook(created.id, firstLook.file).catch(() => ({ ok: false }));
            setCreatedLook((before) => ({ ...before, status: uploaded.ok ? "done" : "upload_failed" }));
          }
          if (avatar && !(await avatar).ok) setCreatedLook((before) => ({ ...before, avatarText: true }));
          return { created, showingLook: true };
        }
        // The avatar can only be sent once the Agent exists; if it fails, the Agent stays created.
        let avatarText = null;
        if (avatarFile && created?.id) {
          const upload = await actions.uploadAgentAvatar(created.id, avatarFile);
          if (!upload.ok) avatarText = upload.text;
        }
        return { created, avatarText };
      },
      () => "",
    );
    if (!res.ok) return refused(res.error);
    const { created, avatarText, showingLook } = res.value;
    if (!formDraft.done() || showingLook) return;
    if (!created?.id) {
      dispatch({ type: "nav", replace: true, patch: { agentView: "detail", agentId: null, pane: "list" } });
      return;
    }
    // (The form ends in what it made: its entry becomes the Agent's page or its chat, so Back does not return to an empty form.)
    const detail = { agentView: "detail", agentId: created.id, agentTab: "profile", pane: "main" };
    if (avatarText) {
      const text = `Agent 已创建，但头像没有上传成功：${avatarText}可以在「编辑」里重新上传。`;
      dispatch({ type: "nav", replace: true, patch: { ...detail, agentNote: { agentId: created.id, text } } });
      return;
    }
    dispatch({ type: "nav", replace: true, patch: detail });
    openAgentChat(state, dispatch, actions, created.conversationId, { replace: true });
  };

  const save = async () => {
    // Only what I changed, and only where it differs from the record as it is now: a field I did not touch is never
    // sent, so a change made elsewhere meanwhile is not overwritten by the value this form opened with.
    const mine = (setting) => edited.current.has(setting) && storedValue(setting, f) !== storedValue(setting, record);
    const patch = {};
    for (const key of ["name", "intro", "field", "persona", "replyMode", "groupMentions"]) if (mine(key)) patch[key] = storedValue(key, f);
    // 和别的 Agent 聊天最多花 emptied: not said, so the stored amount stays.
    if (mine("chainBudget") && !blankBudget(f.chainBudget)) patch.chainBudget = storedValue("chainBudget", f);
    // 主动参与群聊: while the site can judge, or (only off, then) while it is on without a judgement model; how readily only
    // while it is on and can be.
    if (proactiveOffered || proactiveOffOnly) {
      if (mine("proactive")) patch.proactive = f.proactive;
      if (proactiveAsked && mine("proactiveLevel")) patch.proactiveLevel = storedValue("proactiveLevel", f);
    }
    if (!external && mine("whisperElsewhere")) patch.whisperElsewhere = f.whisperElsewhere;
    if (webOffered && mine("webSearch")) patch.webSearch = f.webSearch;
    // 它怎么称呼你: cleared (emptied) is null, which the service reads as none.
    if (mine("ownerAppellation")) patch.ownerAppellation = ownerAppellation || null;
    for (const key of MEMORY_KEYS) if (mine(key)) patch[key] = f[key];
    // The service checks the model and the reasoning level together: a new model goes with its level. The level alone
    // is sent only when I changed it (a stored level the model no longer takes is not reset behind my back).
    const modelChanged = !external && mine("model") && !choice.stale;
    if (modelChanged) patch.model = choice.model;
    if (!external && (modelChanged || (edited.current.has("reasoning") && reasoning !== record.reasoning))) patch.reasoning = reasoning;
    // The two levels of replies for others: sent only when I picked one (the service runs the effective level of what is saved).
    if (thinks && edited.current.has("othersReasoning") && othersReasoning !== record.othersReasoning) patch.othersReasoning = othersReasoning;
    if (thinks && proactiveAsked && edited.current.has("proactiveReasoning") && proactiveReasoning !== record.proactiveReasoning) patch.proactiveReasoning = proactiveReasoning;
    // The look's description, with the revision it was written for (a picture changed since refuses the whole save: `refused`).
    Object.assign(patch, look.patch());
    const changes = Object.keys(patch).length > 0;
    if (!changes) {
      cancel();
      return;
    }
    const formPath = window.location.pathname;
    const res = await run("save", () => settled(actions.patchAgent(agent.id, patch)), () => "");
    if (!res.ok) return refused(res.error);
    // Saved: the form is closed like its own back button does (the Agent page is the entry below it), so no entry points back into the form just saved;
    // only if the person is still on the form (they may have left while it saved).
    if (formDraft.done()) back(formPath);
  };

  /** The first thing still to be filled in takes the focus (the status line says what). */
  const focusMissing = () => formRef.current?.querySelector(NEEDED_AT[missingShown[0]])?.focus();

  /**
   * Enter in a one-line box while something is missing: the primary button is disabled then, and a disabled submit button stops the
   * browser from sending the form at all — so it is taken here, and the first missing field takes the focus. (A box that keeps its own
   * Enter, such as a 称呼 row, has taken it already; Enter confirming an input method's candidate is not Enter.)
   */
  const enterWhileMissing = (event) => {
    if (!isEnter(event) || event.defaultPrevented || busy !== null || missingShown.length === 0) return;
    const box = event.target;
    if (box?.tagName !== "INPUT" || !SINGLE_LINE_TYPES.has(box.type) || !formRef.current?.contains(box)) return;
    event.preventDefault();
    focusMissing();
  };

  const submit = async (event) => {
    event.preventDefault();
    if (busy !== null || firstLook?.processing) return;
    // Something to fill in still empty: the first of them takes the focus.
    if (missingShown.length > 0) {
      focusMissing();
      return;
    }
    if (blockReason || missing.length > 0) return;
    setTouched(true);
    setRefusal(null);
    if (invalid) {
      setAttempts((n) => n + 1);
      focusInvalid(event.currentTarget);
      return;
    }
    if (agent) await save();
    else await create();
  };

  const draft = async () => {
    setConfirmDraft(false);
    setDraftNote(null);
    const body = { name };
    if (intro) body.intro = intro;
    if (field) body.field = field;
    // How I want to be addressed: the persona drafted calls me so. (The model only writes the draft: it is not part of it.)
    if (ownerAppellation) body.ownerAppellation = ownerAppellation;
    body.model = choice.model;
    // A model taken off the shelf is draftable only for the Agent that uses it: which one, for the service to check.
    if (agent && choice.kept) body.agentId = agent.id;
    const res = await run("draft", () => settled(actions.draftPersona(body)), () => "");
    if (!res.ok) {
      if (res.error?.code !== "busy_here") setDraftNote({ error: refusalText(res.error) });
      return;
    }
    if (typeof res.value?.persona !== "string") {
      setDraftNote({ error: commonErrorText(null) });
      return;
    }
    edited.current.add("persona");
    setF((cur) => ({ ...cur, persona: res.value.persona }));
    setDraftNote({ done: true });
  };
  // A field the draft is written from that creating would refuse: its error is shown, it takes the focus, and nothing is
  // drafted (no call, nothing charged). Drafting never replaces what was written without asking.
  const askDraft = () => {
    if (draftInvalid) {
      setDraftChecked(true);
      focusInvalid(formRef.current);
      return;
    }
    if (f.persona.trim()) setConfirmDraft(true);
    else draft();
  };

  // What each setting card is set to, under its title on a phone (live).
  const summaries = {
    reply: CARD_SUMMARIES.reply({ replyMode: f.replyMode, reasoning: thinks ? reasoning : null }),
    group: CARD_SUMMARIES.group({ groupMentions: f.groupMentions, proactive: proactiveAsked }),
    abilities: CARD_SUMMARIES.abilities({ webSearch: f.webSearch }),
    memory: CARD_SUMMARIES.memory({ memory: f.memory, memoryAsk: f.memoryAsk }),
  };

  const personaError = shown("persona");
  const describedBy = [`${personaId}-count`, personaError && `${personaId}-error`, draftNote?.error && `${personaId}-draft`, `${personaId}-hint`]
    .filter(Boolean)
    .join(" ");
  const limitText =
    refusal?.code === "agent_limit" && Number.isFinite(state.usage?.agentLimit)
      ? `你的 Agent 数量已达到当前档位的上限（最多 ${state.usage.agentLimit} 个）。删除不用的 Agent 后可以再创建。`
      : refusal?.text;
  // Any other refusal is said above the bar, after both columns: possibly screens below where 创建 Agent / 保存 was pressed. Again when its
  // text changes (agent_limit gains the tier's number once the usage is read: a longer text may take a second line, under the bar).
  useEffect(() => {
    if (refusal && refusal.code !== "handle_taken") refusalRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [refusal, limitText]);

  if (createdLook) {
    const { created } = createdLook;
    const detail = { agentView: "detail", agentId: created.id, agentTab: "profile", pane: "main" };
    return <CreatedLook result={createdLook} onChat={() => {
      dispatch({ type: "nav", replace: true, patch: detail });
      openAgentChat(state, dispatch, actions, created.conversationId, { replace: true });
    }} onEdit={() => dispatch({ type: "nav", replace: true, patch: { ...detail, agentView: "edit" } })} />;
  }
  if (connecting) return <ConnectAgent routes={connectRoutes} onBack={() => setConnecting(false)} />;
  return (
    <section className="page" aria-label={agent ? "编辑 Agent" : "创建 Agent"}>
      <button type="button" className="back" onClick={back}>
        <ChevronLeft size={20} aria-hidden="true" /> 返回
      </button>
      <header className="profile-head">
        <div>
          <p className="eyebrow">我的 Agent</p>
          <h2>{agent ? `编辑 ${agent.name}` : "创建 Agent"}</h2>
        </div>
        {!agent && connectOffered && (
          <div className="head-actions">
            <Btn onClick={() => setConnecting(true)}>{CONNECT_COPY.entry}</Btn>
          </div>
        )}
      </header>
      <form ref={formRef} className="page-body form agent-form" onSubmit={submit} onKeyDown={enterWhileMissing} noValidate>
        {kept && <KeptDraft also={kept.picture ? "图片要重新选。" : ""} onDrop={() => onDrop(draftKey, peekDraft(draftKey))} />}
        {changedElsewhere && <Notice tone="warn">这个 Agent 的配置刚刚在别处有改动，保存会用你这里的内容覆盖你改过的几项。</Notice>}
        {/* Two columns of cards on a wide form (styles.css: CSS only), one on a phone; the DOM is the phone's order — the left column's
            cards, then the right's — so the tab order is the reading order in both. */}
        <div className="form-columns">
          <div className="form-col">
            {/* The three things an Agent needs: the page's anchor. */}
            <FormCard title={CARD_TITLES.basics(editing)} icon={<Sparkles size={18} aria-hidden="true" className="form-card-icon" />} className="form-first">
              <Field label="名称" error={shown("name")}>
                <input value={f.name} onChange={setName} autoComplete="off" placeholder="例如：我的美食助手" aria-required="true" data-need="名称" />
              </Field>
              {external ? (
                <div className="field">
                  <span className="field-label">回复</span>
                  <p className="readonly">{`由你自己的 ${external.productLabel} 回复`}</p>
                </div>
              ) : (
                <>
                  {savedChoice?.replacedBy && <p className="field-hint">原来的 {savedChoice.name} 已换成 {savedChoice.replacedBy}</p>}
                  <ModelPicker
                    sources={sources}
                    options={options}
                    value={modelNow}
                    onChange={setModel}
                    required
                    focus={state.nav.agentFocus === "model"}
                    onFocused={() => dispatch({ type: "nav", patch: { agentFocus: null } })}
                  />
                </>
              )}
              <More forced={!agent && (Boolean(handleError) || !f.handle.trim())}>
                {agent ? (
                  <div className="field">
                    <span className="field-label">账号名</span>
                    <p className="readonly"><Lock size={14} aria-hidden="true" /> {agent.handle}（名字部分创建后不可修改，前面跟随你的账号名）</p>
                  </div>
                ) : (
                  <Field label="账号名" hint={AGENT_HANDLE_HINT} error={handleError}>
                    <NamePartInput prefix={`${state.account?.handle ?? ""}.`} value={f.handle} onChange={setHandle} autoComplete="off" autoCapitalize="none" spellCheck={false} aria-required="true" data-need="账号名" />
                  </Field>
                )}
              </More>
            </FormCard>
            <FormCard
              title={CARD_TITLES.profile}
              sub={
                <div className="form-later">
                  <p className="form-card-sub">下面的可以先空着</p>
                  {/* Only while there is no persona: then the Agent works it out with me in the chat. */}
                  {!persona && <p className="field-hint">{laterLine(name)}</p>}
                </div>
              }
            >
              <div className="field">
                <span className="field-label">头像</span>
                {agent ? (
                  /* The Agent exists: the dialog's 保存 stores the avatar at once, by itself; the form's own 保存 sends only its fields.
                     While that save is under way the picker does not open: it ends by leaving the page, and would take the dialog with it. */
                  <AvatarEditor id={agent.id} upload={(file) => settled(actions.uploadAgentAvatar(agent.id, file))} errorText={refusalText} disabled={busy !== null} />
                ) : (
                  /* Not created yet: nothing can be stored, so the crop is held until 创建. */
                  <AvatarEditor id={null} onPick={pickAvatar} disabled={busy !== null} />
                )}
              </div>
              {/* On creation the choice stays here until the Agent exists. On edit each picture is stored at once. */}
              {!agent ? (
                <div className="field">
                  <span className="field-label">形象</span>
                  <CreateLook name={name} choice={choice} profile={profile} value={firstLook} onChange={setFirstLook} disabled={busy !== null} />
                </div>
              ) : (
                <div className="field">
                  <span className="field-label">形象</span>
                  <LookField agent={agent} disabled={busy !== null} onOwnChange={look.ownChange} canDraw={savedChoice?.canDraw !== false} />
                  {/* (The picture taken away elsewhere while its description was typed: the box went with it, so its line is said here.) */}
                  {look.gone && (
                    <p className="field-msg" role="status">
                      {look.gone.text}
                    </p>
                  )}
                </div>
              )}
              {agent && look.picture && (
                <LookDescription agent={agent} {...look.box} rewriting={busy === "lookDraft"} disabled={busy !== null} error={shown("lookDescription")} />
              )}
              <Field label={agent ? `${agent.name}怎么称呼你` : "怎么称呼你"} hint="最多 20 个字。只影响怎么叫你，不影响谁是主人。" error={shown("ownerAppellation")}>
                <input value={f.ownerAppellation} onChange={set("ownerAppellation")} autoComplete="off" placeholder="留空就用你的名字" />
              </Field>
              {/* An Agent must exist to name others for it. */}
              {agent && <AgentAppellations agent={agent} />}
              <Field label="简介" error={shown("intro")}>
                <input value={f.intro} onChange={set("intro")} autoComplete="off" placeholder="一句话介绍这个 Agent 能做什么" />
              </Field>
              <Field label="擅长领域" error={shown("field")}>
                <input value={f.field} onChange={set("field")} autoComplete="off" placeholder="例如：旅行规划" />
              </Field>
              <div className={`field ${personaError ? "field-error" : ""}`}>
                <label htmlFor={personaId}>人设</label>
                <textarea
                  id={personaId}
                  rows={10}
                  value={f.persona}
                  onChange={setPersona}
                  readOnly={busy === "draft"}
                  aria-invalid={personaError ? true : undefined}
                  aria-describedby={describedBy}
                />
                <div className="member-actions">
                  {!external && (
                    <Btn small disabled={!draftReady || busy !== null} reason="填写名称并选择模型后可以起草" onClick={askDraft}>
                      {busy === "draft" ? "起草中…" : "帮我起草"}
                    </Btn>
                  )}
                  <span id={`${personaId}-count`} className="field-hint">{chars(persona)} / {PERSONA_MAX}</span>
                </div>
                {personaError && <p id={`${personaId}-error`} className="field-msg" role="alert">{personaError}</p>}
                {draftNote?.error && <p id={`${personaId}-draft`} className="field-msg" role="alert">{draftNote.error}</p>}
                {draftNote?.done && <p className="field-hint" role="status">{agent ? "已填入起草的内容，保存后才会生效。" : "已填入起草的内容，创建后才会生效。"}</p>}
                <p id={`${personaId}-hint`} className="field-hint">
                  决定 Agent 是谁、怎么说话。{!external && !draftReady && "填写名称并选择模型后，可以帮你起草。"}
                </p>
              </div>
            </FormCard>
            {/* What happens once it is made (or saved): quiet text at the foot of the left column. */}
            <p className="form-note">{agent ? "修改从下一次回复起生效。" : CREATED_NOTE}</p>
          </div>
          <div className="form-col">
            <SettingsCard title={CARD_TITLES.reply} summary={summaries.reply} collapsible={phone} startOpen={cardsOpen}>
              {!external && choice && levels.some((level) => level !== "none") && (
                <Field label="思考程度" hint="思考越多，回复越慢，用量也越多。">
                  <Select
                    value={reasoning}
                    onChange={setValue("reasoning")}
                    listLabel="思考程度"
                    options={LEVELS.filter(([id]) => levels.includes(id)).map(([id, label]) => ({ value: id, label }))}
                  />
                </Field>
              )}
              {thinks && levelForOthers("othersReasoning", OTHERS_LEVEL_LABEL, othersReasoning)}
              <Field label="私聊回复方式" hint="“点名”就是在消息里 @ 这个 Agent。">
                <Select value={f.replyMode} onChange={setValue("replyMode")} listLabel="私聊回复方式" options={REPLY_MODES.map(([id, label]) => ({ value: id, label }))} />
              </Field>
            </SettingsCard>
            {/* Its one field that can be wrong (和别的 Agent 聊天最多花): shown in error, the card opens by itself. */}
            <SettingsCard title={CARD_TITLES.group} summary={summaries.group} collapsible={phone} startOpen={cardsOpen} opening={shown("chainBudget") ? attempts : 0}>
              <Field label={groupMentionsQuestion(agent?.name ?? null)} hint="被叫到时会在群里回复，费用算你的。">
                <Select value={f.groupMentions} onChange={setValue("groupMentions")} listLabel={groupMentionsQuestion(agent?.name ?? null)} options={GROUP_MENTIONS.map(([id, label]) => ({ value: id, label }))} />
              </Field>
              <Field
                label={CHAIN_LABEL}
                hint={CHAIN_HINT}
                more={<HowCounted>{CHAIN_RULES[webOffered ? "web" : "off"]}</HowCounted>}
                error={shown("chainBudget")}
              >
                {budgetBox("chainBudget")}
              </Field>
              {(proactiveOffered || proactiveOffOnly) && (
                <>
                  <div className="field switch-row">
                    <Switch checked={f.proactive} onChange={setProactive} label="主动参与群聊" hint={proactiveOffered ? PROACTIVE_HELPER : PROACTIVE_LOST} hintClass="field-hint" />
                  </div>
                  {proactiveAsked && (
                    <>
                      <Field label="话多话少">
                        <Select value={f.proactiveLevel} onChange={setValue("proactiveLevel")} listLabel="话多话少" options={PROACTIVE_LEVELS.map(([id, label]) => ({ value: id, label }))} />
                      </Field>
                      {thinks && levelForOthers("proactiveReasoning", PROACTIVE_LEVEL_LABEL, proactiveReasoning)}
                    </>
                  )}
                </>
              )}
              {!external && (
                <div className="field switch-row">
                  <Switch checked={f.whisperElsewhere} onChange={setSwitch("whisperElsewhere")} label={ELSEWHERE_LABEL} hint={ELSEWHERE_HELPER} hintClass="field-hint" />
                </div>
              )}
            </SettingsCard>
            {/* The abilities it may use (only those the site offers: with none, no card). */}
            {webOffered && (
              <SettingsCard title={CARD_TITLES.abilities} summary={summaries.abilities} collapsible={phone} startOpen={cardsOpen}>
                <div className="field switch-row">
                  <Switch checked={f.webSearch} onChange={setSwitch("webSearch")} label={WEB_LABEL} hint={webHelper(state.webSearchPoints)} hintClass="field-hint" />
                </div>
              </SettingsCard>
            )}
            {/* A refused answer to the 回顾 question is said in it: the card opens to show it. */}
            <SettingsCard title={CARD_TITLES.memory} summary={summaries.memory} collapsible={phone} startOpen={cardsOpen} opening={catchUpRefusals}>
              <div className="field switch-row">
                <Switch checked={f.memory} onChange={setMemory} label="记忆" hint={MEMORY_HELPER} hintClass="field-hint" />
              </div>
              {editing && (
                <div className={askCatchUp ? "memory-catch-up" : undefined} ref={catchUpRef}>
                  {/* Announced: the switch itself stays off until it is answered, so a screen reader is told the question. Its live region is
                      there all along, empty and unseen, and the question is put into it (one that arrives with its text inside is often not
                      announced); emptied again when the question closes. */}
                  <p role="status" className={askCatchUp ? undefined : "sr-only"}>
                    {askCatchUp ? catchUpQuestion(agent?.name ?? "Agent") : ""}
                  </p>
                  {askCatchUp && (
                    <>
                      {state.memoryCatchUp && <p className="field-hint">{catchUpBounds(state.memoryCatchUp)}</p>}
                      <div className="card-actions">
                        <Btn variant="primary" disabled={catchUp.busy !== null} onClick={() => answerCatchUp(false)}>
                          {catchUp.busy === "later" ? "处理中…" : "只记以后的"}
                        </Btn>
                        <Btn disabled={catchUp.busy !== null} onClick={() => answerCatchUp(true)}>
                          {catchUp.busy === "back" ? "处理中…" : "也回顾一下"}
                        </Btn>
                      </div>
                      {catchUp.refusal && (
                        <p className="field-msg" role="alert">
                          {catchUp.refusal}
                        </p>
                      )}
                    </>
                  )}
                </div>
              )}
              {/* A disabled fieldset turns off every switch inside it: with 记忆 off the other two do nothing. */}
              <fieldset className="memory-switches" disabled={!f.memory}>
                {MEMORY_SWITCHES.map(([key, label, hint]) => (
                  <div className="field switch-row" key={key}>
                    <Switch checked={f[key]} onChange={setSwitch(key)} label={label} hint={hint} hintClass="field-hint" />
                  </div>
                ))}
              </fieldset>
            </SettingsCard>
          </div>
        </div>
        {refusal && refusal.code !== "handle_taken" && (
          <Notice tone="warn" ref={refusalRef}>
            {limitText}
          </Notice>
        )}
        {/* The bar at the foot of the page's scroll area (sticky): the status line, then 取消 and the primary button. */}
        <div className="form-actions form-bar" ref={barRef}>
          {/* One live line, there all along (so what is put into it is announced): the reason that is not a field, and what is still
              to be filled in — the only place it is said (the button reads 创建 Agent or 保存 throughout; disabled, it is skipped by Tab). */}
          <div className="form-status" role="status">
            <Reason>{blockReason}</Reason>
            <Reason>{missingShown.length > 0 ? missingText(missingShown) : ""}</Reason>
            {chosen && <Reason>{`生成形象会从你的点数里扣约 ${firstLook.points} 点`}</Reason>}
          </div>
          <Btn onClick={cancel}>取消</Btn>
          {/* The same words throughout, also while it is sent (disabled meanwhile). */}
          <Btn variant="primary" type="submit" disabled={Boolean(blockReason) || missing.length > 0 || busy !== null || Boolean(firstLook?.processing)} reason={blockReason}>
            {agent ? "保存" : "创建 Agent"}
          </Btn>
        </div>
      </form>
      {confirmDraft && (
        <Modal
          title="替换已写的人设？"
          onClose={() => setConfirmDraft(false)}
          footer={
            <>
              <Btn data-autofocus onClick={() => setConfirmDraft(false)}>取消</Btn>
              <Btn variant="primary" onClick={draft}>起草并替换</Btn>
            </>
          }
        >
          <p>起草的内容会替换现在的人设。</p>
        </Modal>
      )}
    </section>
  );
}
