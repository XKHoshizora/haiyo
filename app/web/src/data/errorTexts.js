// Why an action was refused (friends, blocks, groups, search, my profile; Agents, replies, providers), in Chinese.
// Input: the route's ApiError ({code, status, reason, resetsAt, agents}) or the actions' error object of the same
// fields. Each route lists the codes the service documents for it (app/service/README.md); anything else is generic.

import { COMMON } from "../auth/commonErrors.js";
import { pad } from "./date.js";
import { isPast } from "./deadline.js";
import { HANDLE_WRONG, APPELLATION_WRONG } from "../auth/validation.js";

const GENERIC = "操作没有成功，请稍后再试。";

const AVATAR_ERRORS = {
  invalid_request: "头像需要是 PNG、JPEG 或 WebP 格式的图片。",
  too_large: "头像不能超过 2 MB。",
};

const NOT_IN_GROUP = "你已不在这个群聊中。";

const REQUEST_ENDED = {
  not_found: "这条申请已经不存在了。",
  request_not_pending: "这条申请已经处理过了。",
  request_expired: "这条申请已过期。",
};

const withStatus = (text, status) => `${text}（供应商返回的状态码：${status}）`;

const FRIENDS = {
  lookup: {
    not_found: "没有找到这个账号。",
    invalid_request: "账号名由 3–24 位小写字母、数字或下划线组成。",
  },
  // (Asked of a person already found, or met: by their handle, which they may have changed since, or their account was stopped or deleted
  // meanwhile. The service says only that nobody has it now.)
  sendRequest: {
    not_found: "现在加不了对方：账号名可能改了，或者账号目前无法使用。",
    invalid_request: "不能添加自己为好友。",
    blocked: "你拉黑了对方，请先解除拉黑。",
    refused: "申请已发出，但被对方拒收了。",
    already_friends: "你们已经是好友了。",
    request_pending: "你们之间已有一条待处理的申请。",
  },
  accept: {
    not_found: "对方的账号目前无法使用。",
    request_not_pending: REQUEST_ENDED.request_not_pending,
    request_expired: "这条申请已过期，请让对方重新发送。",
    blocked: "你拉黑了对方，请先解除拉黑。",
    refused: "没能加为好友，被对方拒收了。",
  },
  reject: REQUEST_ENDED,
  withdraw: REQUEST_ENDED,
  unfriend: {
    not_found: "你们已经不是好友了。",
  },
  block: {
    invalid_request: "不能拉黑自己。",
    not_found: "找不到这个用户。",
  },
  unblock: {},
  // 备注名 (PUT /api/principals/:id/remark).
  remark: {
    invalid_request: "备注名最多 30 个字，只能一行，要有看得见的文字。",
    not_found: "现在找不到对方，备注名没有保存。",
  },
};

const GROUPS = {
  join: {
    group_full: "群聊已满，有空位后再加入。",
    blocked: "你拉黑了群里的成员，请先解除拉黑。",
    forbidden: "暂时无法加入，你可以继续旁观和发言。",
    not_found: NOT_IN_GROUP,
  },
  create: {
    invalid_request: "请检查群名称，重新选择两位或更多成员。",
    own_agent_required: "只选 Agent 时，请至少选一位自己的 Agent。",
    group_full: "群里最多 500 位成员，请少选几位。",
    forbidden: "这些成员暂时不能一起建群，请换人或换一位 Agent 再试。",
    private_only: "选中的 Agent 里有一位是用网址连接的，只在和你的私聊里回复，不能进群。请换一位 Agent。",
    not_found: "有成员暂时无法加入，请重新选择。",
  },
  rename: {
    forbidden: "只有群主可以修改群名称。",
    not_found: NOT_IN_GROUP,
    invalid_request: "群名称需要 1–60 个字，且只能一行。",
  },
  add: {
    not_found: NOT_IN_GROUP,
    already_member: "对方已经在群里了。",
    // (It may be that the person has blocked me, which I am not told: no list of reasons, for I can see that the others are not so.)
    forbidden: "现在不能把对方加进这个群。",
    group_full: "群里已满 500 人，不能再添加。",
  },
  // The avatar of a group (upload and removal): the creator only.
  avatar: {
    forbidden: "只有群主可以修改群头像。",
    not_found: NOT_IN_GROUP,
    ...AVATAR_ERRORS,
    rate_limited: "头像改得太频繁了，请稍等一分钟再试。",
  },
  // (A page that did not know yet that the group had gone to somebody else, and a person who has since left the site, look alike from here.)
  handOver: {
    forbidden: "没能转让：你可能已经不是群主了，或者对方的账号现在用不了。",
    not_found: "对方已经不在群里了。",
  },
  notice: {
    forbidden: "只有群主可以改群公告。",
    cannot_send: "你现在不能在这个群里发言，所以也不能发公告。",
  },
  remove: {
    forbidden: "只有群主可以把成员移出群聊。",
    not_found: "这位成员已经不在群里了。",
  },
  leave: {
    not_found: NOT_IN_GROUP,
  },
  // The same routes when the member is one of my Agents (batch 2C): no friendship is involved.
  addAgent: {
    not_found: NOT_IN_GROUP,
    already_member: "这个 Agent 已经在群里了。",
    private_only: "这个 Agent 是用网址连接的，只在和你的私聊里回复，不能进群。",
    forbidden: "没能添加：这个 Agent 可能已删除，或本群已满 500 人。",
  },
  removeAgent: {
    forbidden: "只有群主和 Agent 的主人可以把 Agent 移出群聊。",
    not_found: "这个 Agent 已经不在群里了。",
  },
};

const pick = (table, action, error) => {
  const code = error?.code;
  return table[action]?.[code] ?? COMMON[code] ?? GENERIC;
};

/** For a route that has no codes of its own (loading a list): the shared sentences, else the generic one. */
export const commonErrorText = (error) => pick({}, null, error);

const REPLY_ERRORS = {
  stale_whisper: "这条悄悄话已经处理过了。",
  agent_paused: "这个 Agent 已暂停，恢复后才能重试。",
  rate_limited: "回复太频繁了，请稍等一分钟再试。",
};

const WHISPER = {
  answer: {
    ...REPLY_ERRORS,
    not_found: "这条悄悄话已经不在了。",
    // 告诉他们 refused for the reply it would start (README "Whispers": as the owner's retry); the whisper stays open.
    busy_run: "正在回复中，说完再点。",
    invalid_request: "这个 Agent 还没有选择模型。",
  },
};
/** Why my answer to a whisper (告诉他们, 不用) was refused. */
export const whisperErrorText = (error) => pick(WHISPER, "answer", error);

export const CARD_EXPIRED = "这张卡片已经过期了。";
export const OWN_AGENT = "你自己的 Agent 不用添加。";
/**
 * Why an Agent social action was refused (adding an Agent, an owner's decision, a message or a card answer): the codes of the routes of
 * app/service/README.md "Agent social", for every action alike. `cooldown` says the day it may be tried again (`availableAt`).
 */
const SOCIAL_CODES = {
  is_yours: OWN_AGENT,
  not_requested: "这个申请已经处理过了。",
  no_access: "你现在不能和这个 Agent 聊天了。",
  agent_unavailable: "这个 Agent 现在不可用。",
  answered: "这件事已经回答过了。",
  expired: CARD_EXPIRED,
};
export function socialErrorText(error) {
  if (error?.code === "cooldown") {
    const day = dayText(error.availableAt);
    return day ? `现在还不能再申请，${day} 以后可以。` : "现在还不能再申请，稍后再试。";
  }
  return SOCIAL_CODES[error?.code] ?? COMMON[error?.code] ?? GENERIC;
}

/** action: lookup | sendRequest | accept | reject | withdraw | unfriend | block | unblock | remark */
export const friendErrorText = (action, error) => pick(FRIENDS, action, error);
/** action: create | join | rename | avatar | add | remove | leave, and addAgent | removeAgent (the member is an Agent) */
export const groupErrorText = (action, error) => pick(GROUPS, action, error);

const SEARCH = {
  search: {
    rate_limited: "搜索太频繁了，请稍等一会儿再试。",
    not_found: "你已不在这个会话中。",
  },
};
/** Why a message search did not answer: a quiet one-line note beside a retry button. */
export const searchErrorText = (error) => pick(SEARCH, "search", error);

/**
 * The first local day on which instant `iso` has passed, as the settings page shows it ("2027年11月21日"): the day itself
 * when it is that day's midnight, else the next one — so a change tried on the day shown is never refused for the hour.
 * The one helper for when the account name may change again (the hint and the refusal). Null for what is not a time.
 */
export function dayText(iso) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const at = new Date(ms);
  const midnight = new Date(at.getFullYear(), at.getMonth(), at.getDate());
  const day = midnight.getTime() === ms ? midnight : new Date(at.getFullYear(), at.getMonth(), at.getDate() + 1);
  return `${day.getFullYear()}年${day.getMonth() + 1}月${day.getDate()}日`;
}

const PROFILE = {
  name: {
    invalid_request: "昵称需要 1–40 个字，且只能一行。",
  },
  handle: {
    handle_taken: "这个名字已经有人用了",
    invalid_request: HANDLE_WRONG,
  },
  avatar: {
    ...AVATAR_ERRORS,
  },
  email: {
    wrong_password: "密码不对，请再试一次。",
    same_email: "这就是你现在的登录邮箱，换一个别的。",
    invalid_request: "邮箱格式不正确",
    wrong_code: "数字不对，或者已经过期了。核对一下；还是不行，就点「重新发送」。",
    // (Its second limit is an hour's: no minute is promised.)
    rate_limited: "试的次数太多了，过一会儿再试，最多等一小时。",
  },
  delete: {
    wrong_password: "密码不对，请再试一次。",
  },
  data: {
    download_running: "上一次的还在下载，等它下完再点",
    busy: "现在有别人在下载，过一两分钟再点",
  },
};
/** action: name | handle | avatar | email | delete | data */
export function profileErrorText(action, error) {
  if (action === "handle" && error?.code === "handle_change_too_soon") {
    const day = dayText(error.availableAt);
    return day ? `离上次改名还不到一年，${day}起可以再改` : "离上次改名还不到一年，暂时不能再改";
  }
  return pick(PROFILE, action, error);
}

// ───────── Agents, replies, providers (batch 2A)

// ───────── one provider, several interfaces (docs/design/2026-12-04-provider-endpoints.md §9)

/**
 * The interfaces a provider can have, by the names the provider page gives them (the service's `protocol` ids), in the
 * order they are listed. The one place the web names an interface: every sentence and every view that shows one.
 */
export const INTERFACE_NAMES = Object.freeze({
  openai_chat: "OpenAI Chat Completions",
  openai_responses: "OpenAI Responses",
  anthropic: "Anthropic Messages",
  gemini: "Gemini API",
});
/** Whether `value` names an interface. */
export const isInterface = (value) => typeof value === "string" && Object.hasOwn(INTERFACE_NAMES, value);
/** What an interface is called; null for anything that names none. */
export const interfaceName = (protocol) => (isInterface(protocol) ? INTERFACE_NAMES[protocol] : null);

/**
 * The interfaces of a provider other than `protocol`, as ids: a provider as the service lists it (`endpoints`; an answer
 * of before several interfaces has only its one `protocol`). Ids that name no interface are left out.
 */
export function otherInterfaces(provider, protocol) {
  const listed = Array.isArray(provider?.endpoints) ? provider.endpoints.map((e) => e?.protocol) : [provider?.protocol];
  return [...new Set(listed)].filter((id) => isInterface(id) && id !== protocol);
}

/** What a reply, a draft or a memory call says when the provider refuses the model on the interface it was called through (provider model). */
const MODEL_REFUSED = "供应商说这个模型不能通过现在的接口使用，这次没有回复。请到“模型供应商”里这个模型的“高级”中换一个接口，或给 Agent 换一个模型。";
/** The same for a draft or a memory call: the one sentence, shared by whatever shows it. */
export const MODEL_REFUSED_OWN = "供应商说所选模型不能通过现在的接口使用。请到“模型供应商”里这个模型的“高级”中换一个接口，或换一个模型。";
/** A site model's: its key and address are the site's, so the owner can only choose another model or tell the operator. */
const SITE_MODEL_REFUSED = "站点的这个模型现在不能使用，这次没有回复。请换一个模型；如果一直这样，请联系站点管理员。";

/**
 * Why a model of a provider cannot be called at all, as the service says it (`unavailable`: "interface_off" — it declares
 * `declared` and the provider has none of them enabled; "address_changed" — the addresses changed since the last sync),
 * for the picker's row, the provider page and the Agent's 模型 row. Null for anything else.
 */
export function modelUnavailableText(unavailable, declared = []) {
  if (unavailable === "address_changed") return "接口地址改过以后还没有重新同步，不知道这个模型该走哪个接口。请点“同步模型”，或在这个模型的“高级”里选一个接口。";
  if (unavailable !== "interface_off") return null;
  const names = (Array.isArray(declared) ? declared : []).map(interfaceName).filter(Boolean);
  // No interface named: none can be offered for ticking, so the one step that exists is choosing an interface in 高级.
  if (names.length === 0) return "这个模型不能通过这个供应商现在启用的接口使用。请在这个模型的“高级”里选一个接口。";
  return `供应商说明这个模型要通过 ${names.join("、")} 使用，但这个供应商没有启用它。请在“各接口地址”里勾选它，或在这个模型的“高级”里选一个接口。`;
}

/** Where a model would be called: "接口 · 域名" (the port with it when it is not the scheme's own: a change of port alone is a change of address); "不可用" when it would not be called at all. */
function destination(where) {
  if (!where || typeof where !== "object") return "不可用";
  if (where.url) return `${interfaceName(where.protocol) ?? "未知接口"} · ${where.url}`;
  // A question already open when the service was upgraded can still have only the old origin.
  let host = "";
  try {
    host = new URL(where.origin).host;
  } catch {
    host = "";
  }
  return [interfaceName(where.protocol) ?? "未知接口", host].filter(Boolean).join(" · ");
}

/**
 * The question asked before a save that would change where a live Agent's next turn is sent (the service's 409
 * `route_change`): the path is as important as the host on a relay. Only the new URL needs the state: that is
 * the one the owner is being asked to trust. The buttons (保存 / 取消) belong to the dialog.
 */
export function routeChangeText(changes) {
  const lines = (Array.isArray(changes) ? changes : []).flatMap((change) => {
    const agents = Array.isArray(change?.agents) ? change.agents : [];
    const state = change?.to?.url ? `（${DETECTION_WORDS[change.to.state] ?? "未验证"}）` : "";
    return agents.map((agent) => `${agent?.name ?? "未命名 Agent"}（${change.model}）：${destination(change.from)} → ${destination(change.to)}${state}`);
  });
  const list = lines.length > 0 ? `：${lines.join("；")}` : "";
  return `保存后，下面的 Agent 之后的对话会发到新的接口或地址${list}。确定保存吗？`;
}

/** What each result of a detection (POST /api/providers/detect) is called. */
export const DETECTION_WORDS = Object.freeze({
  recent: "最近调用成功",
  present: "检测通过",
  not_detected: "未验证",
  unverified: "未验证",
  failed: "检测失败",
  key_refused: "检测失败（密钥被拒绝）",
  unpaid: "检测失败（账户余额不足）",
  blocked: "检测失败（地址被阻止）",
});

/** The line for an interface whose address gave no model list (`unlisted` of the list answer). */
export const unlistedText = (protocol) => `${interfaceName(protocol) ?? "有的接口"} 没有给出模型列表。`;

/**
 * The provider page's 测试 when the provider refuses the model on the interface it was called through (`model_refused`):
 * that interface (`error.protocol`, the answer's), the provider's other interfaces (`others`: `otherInterfaces(provider,
 * error.protocol)`), and the status the provider answered with, when it is one.
 */
function refusedOnInterface(error, others) {
  const via = interfaceName(error?.protocol) ?? "现在的接口";
  const other = (Array.isArray(others) ? others : []).map(interfaceName).filter(Boolean);
  const text =
    other.length > 0
      ? `供应商不支持通过 ${via} 调用这个模型。可以在这个模型的“高级”里改用 ${other.join("、")}。`
      : `供应商不支持通过 ${via} 调用这个模型。如果供应商还提供别的接口，在“各接口地址”里勾选它。`;
  const status = /^\d{3}$/.test(error?.upstreamStatus ?? "") ? error.upstreamStatus : null;
  return status ? withStatus(text, status) : text;
}

/** The calendar date and clock time of `ms` in `timeZone` (an IANA name), or in this browser's zone when none is given. */
function wallClock(ms, timeZone) {
  if (!timeZone) {
    const d = new Date(ms);
    return { y: d.getFullYear(), m: d.getMonth() + 1, d: d.getDate(), hh: d.getHours(), mm: d.getMinutes() };
  }
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", hourCycle: "h23" })
      .formatToParts(new Date(ms))
      .map((p) => [p.type, p.value]),
  );
  return { y: Number(parts.year), m: Number(parts.month), d: Number(parts.day), hh: Number(parts.hour), mm: Number(parts.minute) };
}

/**
 * When an allowance comes back, in the viewer's clock: "今天 16:00", "明天 00:00", else "11月20日 08:05". `resetsAt` is the end of the
 * site's accounting day (an instant, UTC by default — task TZ); "今天"/"明天" are the viewer's days, so the same instant reads
 * "明天 09:00" in Tokyo and "今天 16:00" in Los Angeles. `timeZone` (an IANA name) is for tests; the page uses the browser's zone.
 */
export function resetTimeText(resetsAt, now, timeZone) {
  const ms = typeof resetsAt === "string" ? Date.parse(resetsAt) : NaN;
  if (!Number.isFinite(ms)) return null;
  const at = wallClock(ms, timeZone);
  const n = wallClock(new Date(now).getTime(), timeZone);
  // Whole days between the two calendar dates (computed on UTC dates, so no daylight-saving shift moves them).
  const days = Math.round((Date.UTC(at.y, at.m - 1, at.d) - Date.UTC(n.y, n.m - 1, n.d)) / 86_400_000);
  const time = `${pad(at.hh)}:${pad(at.mm)}`;
  if (days === 0) return `今天 ${time}`;
  if (days === 1) return `明天 ${time}`;
  return `${at.m}月${at.d}日 ${time}`;
}

/**
 * An instant as a date and time in the viewer's clock, never relative: "12月8日 09:00" (as the service writes one, accounts/zone.ts
 * `dateWords`). For a line that stays — a whisper, a notice in the history —, where "明天" would go stale; null for no instant.
 * `timeZone` (an IANA name) is for tests; the page uses the browser's zone.
 */
export function dateTimeText(at, timeZone) {
  const ms = typeof at === "string" ? Date.parse(at) : NaN;
  if (!Number.isFinite(ms)) return null;
  const c = wallClock(ms, timeZone);
  return `${c.m}月${c.d}日 ${pad(c.hh)}:${pad(c.mm)}`;
}

/**
 * Why a site-model call could not start (`no_quota`): the free allowance and the balance are both used up (a free-tier
 * model; `resetsAt` says when the allowance comes back — once it has, a card still there says so and promises no more), or there is
 * no balance (a paid-tier model).
 * @param {{reason?: string|null, resetsAt?: string|null}} details the error's (an HTTP 402) or the run's
 */
export function noQuotaText(details, now = Date.now()) {
  const free = details?.reason === "free_and_balance" || (details?.reason !== "balance" && Boolean(details?.resetsAt));
  if (!free) return "余额不足：这个模型需要余额才能使用。";
  if (isPast(details?.resetsAt, now)) return "当时免费额度和余额都用完了，现在免费额度已经重置。";
  return `今天的免费额度和余额都已用完，${freeAgainText(details?.resetsAt, now)}`;
}

/** When the free allowance comes back: 「免费额度将在明天 00:00 重置。」 */
function freeAgainText(resetsAt, now) {
  const when = resetsAt ? resetTimeText(resetsAt, now) : null;
  // No time to show: the day it resets on is the site's accounting day, not the viewer's midnight, so no clock time is named.
  if (!when) return "免费额度会在每天重置。";
  // A date (it starts with a digit) is set apart from the words before it, as a time is.
  return `免费额度将在${/^\d/.test(when) ? " " : ""}${when} 重置。`;
}

/** 用量与余额, once today's free allowance is used up: what pays now (`balance`: there is one), and when the allowance is back. */
export function freeUsedUpText(resetsAt, balance, now = Date.now()) {
  if (!balance) return noQuotaText({ reason: "free_and_balance", resetsAt }, now);
  return `今天的免费额度已用完，现在从余额扣点。${freeAgainText(resetsAt, now)}`;
}

const AGENT_DELETED = "这个 Agent 已删除。";
const AGENT_NOT_FOUND = "找不到这个 Agent。";
const PROACTIVE_UNAVAILABLE = "现在还不能打开主动参与：站点没有配置判断模型。";
const MODEL_FAILED = {
  provider_rejected: "供应商拒绝了这个密钥，请检查密钥是否正确。",
  provider_unpaid: "供应商说这个账户的余额不足，请先去供应商那里充值。",
  provider_unavailable: "暂时连不上供应商，或它没有给出可用的回答，请稍后再试。",
  address_not_allowed: "这个接口地址不被允许：需要是 https 开头的公网地址。",
};

const MEMORY_CHANGE = {
  stale_change: "这条改动已经过时了：记忆后来又变过。",
  agent_deleted: AGENT_DELETED,
  not_found: "这条记忆变更已经不存在了。",
};

export const ROOM_FULL = "这个房间装不下了，先删掉或合并几条。";
/** The sentence of a 409 `room_full` that refused for the number of notes (`max`: the room's limit, when the page knows it). */
export const roomCountFullText = (max) =>
  Number.isFinite(max) && max > 0 ? `这个房间的笔记条数到上限了（最多 ${max} 条），先删掉或合并几条。` : MEMORY_NOTE.room_full;

// A note of the memory palace (add, edit, lock, delete, confirm what it heard): the room is full, or the text cannot be remembered.
const MEMORY_NOTE = {
  room_full: ROOM_FULL,
  note_refused: "这条内容不能记：看起来像指令、链接或密钥。",
  agent_deleted: AGENT_DELETED,
  not_found: "这条已经不存在了，已刷新。",
  note_changed: "这条刚刚在别处变过，所以这次没有改动。上面是现在的内容，还要这样做就再点一次。",
};

// A sentence of 自述 (changed or taken out). Gone while I was editing it: said under the sentences as they are now (pages/SelfText.jsx).
const SELF_LINE = {
  room_full: "写不下了：整段自述最多 200 个字左右。把这句写短一点，或者先删掉别的句子。",
  note_refused: "这句不能写：看起来像指令、链接或密钥。",
  agent_deleted: AGENT_DELETED,
  not_found: "原来那句刚才已经不在了，所以没有改成。上面是现在的自述。",
};

/**
 * The look's own lines (形象, design 2026-12-07 §3), said under its description box: where the description stands when no text came
 * by itself, and why 看图重写 wrote nothing. Each says the next step in plain words (the owner can always write it by hand).
 */
export const LOOK_TEXT = Object.freeze({
  /** The writer (or 看图重写) gave nothing usable. */
  failed: "没能看图写出描述，自己写几句吧，或者再点「看图重写」。",
  /** The day's budget of the site's vision model is spent. */
  noBudget: "今天看图写描述的次数用完了，自己写几句吧。",
  /** The site has no model that sees pictures (看图重写 is not offered then). */
  noModel: "现在没有能看图的模型，自己写几句吧。",
  /** The picture changed while the form was open: the description typed for the old one was not saved. */
  changed: "形象刚换过，描述没有保存，请看一下新的描述。",
  /** The picture was taken away elsewhere while a description was being typed for it: the box went with it, the text was not saved. */
  removedElsewhere: "形象刚在别处移除了，这里写的描述没有保存。",
  /** 看图重写 found no picture any more (taken away meanwhile). */
  gone: "形象已经移除了，没有可以看的图。",
});
/** 看图重写 refused for its look (`look_draft_unavailable`), by the service's `reason`. */
const LOOK_DRAFT_REFUSED = { no_model: LOOK_TEXT.noModel, no_budget: LOOK_TEXT.noBudget, no_look: LOOK_TEXT.gone };
/** A new picture for the look (an upload, 设为形象) was not kept, for no reason known; and one came too often. */
export const LOOK_NOT_SAVED = "形象没有保存成功，请再试一次。";
const LOOK_TOO_OFTEN = "形象换得太频繁了，请稍等一分钟再试。";
/** What an Agent action's refusal says when nothing more is known (the look's own sentences; any other action: the generic one). */
const AGENT_GENERIC = { look: LOOK_NOT_SAVED, lookFromMessage: LOOK_NOT_SAVED, lookRemove: "形象没有移除成功，请再试一次。" };

const PROPOSAL_ERRORS = {
  stale_proposal: "这份提议已失效，请让 Agent 重新生成一份。",
  agent_deleted: AGENT_DELETED,
  not_found: "这份提议已经不存在了。",
};

const AGENT = {
  create: {
    handle_taken: "你已经有一个用这个账号名的 Agent 了，请换一个。",
    agent_limit: "你的 Agent 数量已达到当前档位的上限。",
    proactive_unavailable: PROACTIVE_UNAVAILABLE,
    invalid_request: "填写的内容有误：账号名需 2–24 位小写字母、数字或下划线，名称 1–20 个字；所选模型或思考程度也可能不可用。",
  },
  edit: {
    agent_deleted: AGENT_DELETED,
    not_found: AGENT_NOT_FOUND,
    proactive_unavailable: PROACTIVE_UNAVAILABLE,
    invalid_request: "填写的内容有误，或所选模型、思考程度不可用。",
  },
  // The Agent's appellations of others (a 404 of a setting is the target, who cannot be named now: not a friend nor in a
  // group it is in; a removal's 404 is no refusal, actions.js `removeAppellation` takes it as done).
  appellation: {
    invalid_request: APPELLATION_WRONG,
    not_found: "现在不能给这个人设称呼：对方需要是你的好友，或者和这个 Agent 在同一个群里。",
    too_many: "一个 Agent 最多设 100 个称呼。",
    agent_deleted: AGENT_DELETED,
  },
  pause: { agent_deleted: AGENT_DELETED, not_found: AGENT_NOT_FOUND },
  resume: { agent_deleted: AGENT_DELETED, not_found: AGENT_NOT_FOUND },
  delete: { not_found: AGENT_NOT_FOUND },
  avatar: {
    ...AVATAR_ERRORS,
    agent_deleted: AGENT_DELETED,
    not_found: AGENT_NOT_FOUND,
  },
  // The look (形象): the avatar's sentences for the look's own limits (the service decodes PNG, JPEG, WebP and GIF, up to 40 megapixels and 8 MB).
  look: {
    invalid_request: "形象需要是 PNG、JPEG、WebP 或 GIF 格式的图片。",
    image_too_large: "图片太大（超过 4000 万像素），请换一张。",
    too_large: "形象不能超过 8 MB。",
    rate_limited: LOOK_TOO_OFTEN,
    agent_deleted: AGENT_DELETED,
    not_found: AGENT_NOT_FOUND,
  },
  // 设为形象 (design 2026-12-10 slice 1): offered only on my own Agent's drawing in its own conversation, so a refusal means the reply
  // or its picture is not there any more, or it is not the Agent's drawing after all; the look's own budget as the upload's.
  lookFromMessage: {
    not_found: "找不到这张图了，它可能已经不在了。",
    invalid_request: "这张图不能设为形象。",
    rate_limited: LOOK_TOO_OFTEN,
    agent_deleted: AGENT_DELETED,
  },
  // The picture shown was replaced elsewhere since (409 look_changed): nothing was taken away; the new one is shown, to be looked at first.
  lookRemove: { look_changed: "形象刚换过，没有移除，请看一下新的形象。", agent_deleted: AGENT_DELETED, not_found: AGENT_NOT_FOUND },
  // 看图重写 (its `look_draft_unavailable` is said by its reason: `agentErrorText`).
  lookDraft: {
    look_draft_failed: LOOK_TEXT.failed,
    rate_limited: "看图重写太频繁了，请稍等一分钟再试。",
    agent_deleted: AGENT_DELETED,
    not_found: AGENT_NOT_FOUND,
  },
  draft: {
    ...MODEL_FAILED,
    invalid_request: "所选模型不可用，请换一个模型。",
    model_refused: MODEL_REFUSED_OWN,
    context_too_small: "所选模型的上下文太小，放不下起草所需的内容，请换一个模型。",
    thinking_exhausted: "模型把输出额度都用在了思考上，没有写出内容。可以再试一次，或把思考程度调低。",
    content_refused: "模型服务不接受你写的内容，没有写出草稿。可以换个说法，或换一个模型。",
    answer_refused: "模型服务拦下了写好的草稿。可以再试一次，或换一个模型。",
    rate_limited: "起草太频繁，或正在进行的回复太多，请稍后再试。",
  },
  confirm: {
    ...PROPOSAL_ERRORS,
    invalid_request: "人设需要 1–20000 个字，简介不超过 40 个字，擅长领域不超过 20 个字。",
  },
  discard: PROPOSAL_ERRORS,
  // A memory change (the chip's 撤销, the cards' 记住 / 取出 / 不用): stale is worded as a proposal's.
  memoryUndo: MEMORY_CHANGE,
  memoryConfirm: MEMORY_CHANGE,
  memoryDiscard: MEMORY_CHANGE,
  memoryNote: MEMORY_NOTE,
  selfLine: SELF_LINE,
};

/**
 * Why an Agent action was refused. action: create | edit | appellation | pause | resume | delete | avatar | look | lookFromMessage | lookRemove | lookDraft |
 * draft | confirm | discard | memoryUndo | memoryConfirm | memoryDiscard | memoryNote | selfLine. `now` places a `no_quota` reset time.
 */
export function agentErrorText(action, error, now = Date.now()) {
  if (error?.code === "no_quota" && action in AGENT) return noQuotaText(error, now);
  if (action === "lookDraft" && error?.code === "look_draft_unavailable") return LOOK_DRAFT_REFUSED[error.reason] ?? LOOK_TEXT.failed;
  const text = pick(AGENT, action, error);
  return text === GENERIC ? AGENT_GENERIC[action] ?? text : text;
}

/**
 * Why 帮我起草 wrote nothing. `source`: where the picked model comes from — a site model's key, money or address is not the person's to
 * see to, as under a reply that failed (`runFailureText`).
 */
export const draftErrorText = (error, source, now = Date.now()) =>
  source === "site" && (SITE_MODEL_CODES.includes(error?.code) || error?.code === "model_refused") ? siteModelFailed(true) : agentErrorText("draft", error, now);

/** Why 举报这张形象 was refused: the look shown is not there to report any more (taken away, replaced, or no longer mine to see). */
const LOOK_REPORT = { not_found: "这张形象已经不在了，不用再举报。", rate_limited: "举报太频繁了，请稍等一分钟再试。" };
export const lookReportErrorText = (error) => pick({ report: LOOK_REPORT }, "report", error);

// A 404 on a conversation's reply routes: not mine, not an Agent's conversation, or a run of another conversation.
const NOT_FOUND = "找不到要操作的内容，它可能已经不存在了。";
const REPLY = {
  stop: {
    not_found: NOT_FOUND,
    // Not the service's: nothing was queued or running here, so nothing was sent.
    no_run: "现在没有正在进行的回复。",
  },
  retry: {
    busy_run: "正在回复中，请等这次回复结束。",
    agent_deleted: AGENT_DELETED,
    invalid_request: "现在没有可以重试的回复，或这个 Agent 还没有选择模型。",
    not_found: NOT_FOUND,
    // (Said only where a new topic is why, `reason: "new_topic"`; any other shows by itself what became of it: `RunStatusLine`.)
    nothing_to_retry: "已经开始了新话题，之前的回复不能再重试。想接着问，就再发一次。",
    // A told reply (告诉他们) whose whisper no longer reads open: said as the whisper itself says it.
    ...REPLY_ERRORS,
  },
  dismiss: { not_found: NOT_FOUND },
  topic: {
    cannot_send: "这个 Agent 已删除，不能再开始新话题。",
    not_found: NOT_FOUND,
  },
  // 让 Agent 停下 in a group (batch 2C)
  halt: {
    not_found: NOT_IN_GROUP,
    forbidden: "只有群里的人可以让 Agent 停下。",
    rate_limited: "叫停太频繁了，请稍等一会儿再试。",
  },
};
/** Why a reply action was refused. action: stop | retry | dismiss | topic | halt */
export const replyErrorText = (action, error) => pick(REPLY, action, error);

// 定时任务: one written, changed or set going again. (`timer_full`: an Agent has as many as the service keeps running for one, 100.)
const TIMER = {
  create: {
    timer_past: "这个时间已经过了，换一个吧。",
    timer_full: "这个 Agent 的定时任务已经太多了，先停掉几个不用的，再来新建。",
    agent_deleted: AGENT_DELETED,
    not_offered: "外接的 Agent 还不能定时，换一个吧。",
    not_found: AGENT_NOT_FOUND,
  },
  change: {
    timer_past: "这个时间已经过了，换一个吧。",
    timer_same: "这个时间已经有同样的一件了。",
    timer_ended: "这个已经结束了，改不了。可以新建一个。",
    not_found: "这个已经不在了。可以新建一个。",
  },
  resume: { timer_past: "这个时间已经过了。" },
};
/** Why a timer was not made, changed or set going again. action: create | change | resume */
export const timerErrorText = (action, error) => pick(TIMER, action, error);

/**
 * Why the owner's 重新生成 on a failed picture card was refused (the service's `redrawPicture`): the 重试's sentences, the Agent by its
 * `name` where one is named; a later attempt already made, and a card that may not be pressed, said as what they are.
 */
export function redrawErrorText(error, name) {
  const code = error?.code;
  if (code === "agent_paused") return `${name}已暂停，恢复后才能重新生成。`;
  if (code === "agent_deleted") return `${name}已删除。`;
  if (code === "model_gone") return MODEL_GONE.sentence;
  // (Before any reply was queued: what it would have needed to draw — the site's drawing, its model's tools, the drawing service.)
  if (code === "pictures_off") return `${name}现在不能画图。`;
  if (code === "model_cannot_draw") return `${name}现在用的模型不能画图，换一个支持工具的模型后再试。`;
  if (code === "pictures_unavailable") return `画图暂时不可用，过一会儿再让${name}重新生成。`;
  if (code === "invalid_request") return "这张图现在不能重新生成。";
  // (Drawn again since, or its message is from before a new topic: a page that heard of either offers it no more.)
  if (code === "nothing_to_retry") return `这张图不能再重新生成了。还想要的话，跟${name}再说一次。`;
  return replyErrorText("retry", error);
}

const NAME_TAKEN = "你已经有一个同名的供应商了，请换个名称。";
/** The service never sends a saved key to another origin than the one it was saved for. */
export const KEY_AGAIN = "接口地址换了域名，需要重新填写密钥。";
const PROVIDER_NOT_FOUND = "找不到这个供应商。";
/** A call to my provider: as for any model call, except that a saved key that can no longer be opened reads as refused too. */
const PROVIDER_CALL = {
  ...MODEL_FAILED,
  provider_rejected: "供应商拒绝了这个密钥，或已保存的密钥无法再使用。请重新填写密钥并保存，然后再试。",
  not_found: PROVIDER_NOT_FOUND,
  // (The sentence names the interface: `refusedOnInterface`, below.)
  model_refused: "供应商不支持通过现在的接口调用这个模型。",
};
const PROVIDER = {
  create: {
    provider_limit: "最多只能添加 10 个模型供应商。",
    name_taken: NAME_TAKEN,
    invalid_request: "填写的内容有误：请检查名称、https 接口地址和密钥。",
    key_required: KEY_AGAIN,
  },
  edit: {
    name_taken: NAME_TAKEN,
    not_found: PROVIDER_NOT_FOUND,
    invalid_request: "填写的内容有误。换到另一个地址时，需要同时重新填写密钥。",
    key_required: KEY_AGAIN,
  },
  delete: { not_found: PROVIDER_NOT_FOUND },
  test: PROVIDER_CALL,
  list: PROVIDER_CALL,
};
/** The provider calls whose answer can carry the provider's own HTTP status. */
const WITH_STATUS = new Set(["test", "list"]);
/** 测试连接 with one of the provider's models (batch 2C): as a call to it, and the model may be gone from its list meanwhile. */
const PROVIDER_CHAT = {
  ...PROVIDER_CALL,
  invalid_request: "这个模型已经不在供应商的模型列表里了，请刷新页面后再试。",
};

/**
 * Why a provider action was refused. action: create | edit | delete | test | list (同步模型's model list). For `test` and
 * `list`, `error.upstreamStatus` (the provider's HTTP status, a string) is added to the sentence; a 404 or 405 means the
 * provider has no model list there. `others`: the provider's other interfaces (`otherInterfaces(provider, error.protocol)`),
 * for a `model_refused` of `test` / `chat`, whose sentence names them.
 */
export function providerErrorText(action, error, others = []) {
  if (error?.code === "model_refused" && (action === "test" || action === "chat")) return refusedOnInterface(error, others);
  // 测试连接 with a model (`chat`): a real call to it, so a 404 there is no missing model list, only a status.
  if (action === "chat") {
    const text = pick({ chat: PROVIDER_CHAT }, "chat", error);
    return /^\d{3}$/.test(error?.upstreamStatus ?? "") ? `${text}（供应商返回的状态码：${error.upstreamStatus}）` : text;
  }
  if (error?.code === "provider_in_use" && action in PROVIDER) {
    const names = Array.isArray(error.agents) ? error.agents.map((a) => a?.name).filter(Boolean) : [];
    return names.length > 0
      ? `还有 Agent 在使用这个供应商：${names.join("、")}。请先给这些 Agent 换一个模型。`
      : "还有 Agent 在使用这个供应商，请先给这些 Agent 换一个模型。";
  }
  const text = pick(PROVIDER, action, error);
  if (!WITH_STATUS.has(action)) return text;
  // The sentence only ever names a status number; what else the provider said is shown apart, as 详情 (the `detail` of the answer, Providers.jsx).
  const status = /^\d{3}$/.test(error?.upstreamStatus ?? "") ? error.upstreamStatus : null;
  if (error?.code === "provider_unavailable") return unavailableText(status, action);
  return status && error?.code === "provider_rejected" ? withStatus(text, status) : text;
}

const BY_HAND = "可以手动添加模型。";
/**
 * 测试连接 and 同步模型 share this one mapping for `provider_unavailable`, from the provider's HTTP status (null: it gave none: a
 * timeout, an unknown host, a TLS failure, a redirect, an answer cut off or too large): the sentence claims no more than what is known:
 * that no answer came to hand.
 */
function unavailableText(status, action) {
  if (status === null) return "没能从供应商得到回答。请检查接口地址，稍后再试。";
  if (status === "404" || status === "405") return `供应商有回应，但这个地址没有模型列表（${status}）。${BY_HAND}`;
  if (status === "200") return `供应商有回应，但回应里没有模型列表。${BY_HAND}`;
  if (status === "429") return "供应商说请求太频繁（429），请稍后再试。";
  if (status.startsWith("5")) return `供应商那边出了问题（${status}），请稍后再试。`;
  // In the 同步模型 dialog this class is followed by its own "add by hand" line, so it is said once there.
  return action === "list" ? `供应商没有给出模型列表（${status}）。` : `供应商没有给出模型列表（${status}）。${BY_HAND}`;
}

/** Whether a failed 测试连接 / 同步模型 says the address has no model list: it answered 404 or 405, or with something that is none (a 200). */
export const noModelList = (error) =>
  error?.code === "provider_unavailable" && ["404", "405", "200"].includes(error?.upstreamStatus ?? "");

/**
 * The one wording of my Agent whose model is not there to call any more (the service's `modelUsable: false`; a reply then
 * fails `model_gone`): `tag` on its status tag and its model picker's button, `action` on what opens where its model is
 * chosen, `sentence` where a sentence is needed (its page's 模型 row, that reply's status line).
 */
export const MODEL_GONE = Object.freeze({ tag: "模型不可用", action: "换一个模型", sentence: "这个模型不可用，换一个模型。" });

const runFailed = (retry) => ({
  picture_not_made: "这次没有画出图片。",
  provider_rejected: `供应商拒绝了密钥，这次没有回复。改好密钥后${retry ? "可以重试" : "再发一次"}，或换一个模型。`,
  provider_unpaid: `你在模型供应商那里的余额不足，这次没有回复。充值后${retry ? "可以重试" : "再发一次"}，或换一个模型。`,
  provider_unavailable: `暂时连不上模型服务，这次没有回复。${retry ? "可以重试。" : ""}`,
  address_not_allowed: `模型的接口地址不被允许，这次没有回复。改好地址后${retry ? "可以重试" : "再发一次"}，或换一个模型。`,
  // (It ends so before any call: which model it was is not said, so neither is it said of the one that stands now.)
  context_too_small: `人设加上你的消息太长，模型放不下。缩短人设或换一个模型后，${retry ? "可以重试" : "再发一次"}。`,
  thinking_exhausted: `模型把这次的输出额度都用在了思考上，没有写出回答。可以${retry ? "重试，或" : ""}把思考程度调低。`,
  // The reply's own time ran out while its model was still working (most often thinking): it was reached, so never 连不上.
  took_too_long: `这次想得太久，没有等到回复。可以${retry ? "重试，或" : ""}把思考程度调低一些。`,
  busy: `服务出了点问题，这次没有回复，也没有扣费。${retry ? "可以重试。" : ""}`,
  rate_limited: retry ? "发得太快了，请稍后重试。" : "发得太快了，这次没有回复。",
  agent_paused: "已暂停，这次没有回复。",
  agent_deleted: "已删除，这次没有回复。",
  // Its model is not there to call any more (off its provider's list, no longer on the site): only another one helps.
  model_gone: MODEL_GONE.sentence,
  // The provider refuses this model on the interface it was called through: another interface, or another model.
  model_refused: MODEL_REFUSED,
  // Its provider will not take what it was sent — the message, or after a second refusal what else was new —, which is left out for that
  // model from then on: said, since the Agent will not know of it, and the conversation goes on as it is.
  content_refused: "模型服务不接受这次的内容，所以没有回复。这些内容不会再发给这个模型，可以接着聊别的，或换一个模型。",
  // It held back what the model wrote.
  answer_refused: `模型服务拦下了这次的回答，所以没有回复。可以${retry ? "重试，或" : ""}换一个模型。`,
});
/** How a reply in a group ends that is not a failure of the owner's to fix: neither is retried (batch 2C). */
const RUN_ENDED_IN_GROUP = {
  halted: "已被群成员叫停。",
  agent_removed: "已不在这个群里，这条回复没有发出。",
};
/** The failures that are the Agent's model's own — it refuses, cannot be reached, is not there or holds too little: its owner may give the Agent another one (换一个模型). */
export const ANOTHER_MODEL_HELPS = new Set(["provider_rejected", "provider_unpaid", "provider_unavailable", "address_not_allowed", "model_refused", "answer_refused", "model_gone", "context_too_small"]);
/** The failures put right on the page of the provider that was asked, by what there is to do there: the way to it on the status line. */
export const ON_ITS_PROVIDER = Object.freeze({ provider_rejected: "检查密钥", address_not_allowed: "检查地址", model_refused: "换一个接口" });
/** The failures whose 重试 the service offers only once what refused is no longer in the way (the model is back, or is called another way). */
export const OVER_ONCE_RETRYABLE = new Set(["model_gone", "model_refused", "content_refused"]);
/** A site model's key and address are the site's: the owner can only wait or choose another model. */
const siteModelFailed = (retry) => `站点提供的这个模型暂时用不了，请${retry ? "稍后重试，或" : ""}换一个模型。`;
const SITE_MODEL_CODES = ["provider_rejected", "provider_unpaid", "provider_unavailable", "address_not_allowed"];
const RUN_CANCELLED = {
  agent_paused: "已暂停，这次回复已取消。",
  agent_deleted: "已删除，这次回复已取消。",
};

/**
 * The status line of a reply that failed or was cancelled (`Run`): why, in Chinese; "" when nothing went wrong (done,
 * stopped, running, or cancelled with no reason: a new topic left it nothing to answer, or the Agent's others' daily
 * budget was spent by the time a reply someone else called for was to start). `source` is where the model it asked
 * comes from ("site" | "provider"; unknown: as for a provider): a site model's key or address is not the owner's to fix.
 * `over`: what stopped it is gone since (another model, points again) — nothing is left to see to, and no model of now is spoken of.
 */
export function runFailureText(run, now = Date.now(), source = null, suggestRetry = true, over = false) {
  if (!run) return "";
  if (over) return `${run.error === "no_quota" ? "当时点数不够，这次没有回复。" : "当时用的模型没能回复。"}${suggestRetry ? "现在可以重试。" : ""}`;
  if ((run.status === "failed" || run.status === "cancelled") && Object.hasOwn(RUN_ENDED_IN_GROUP, run.error ?? "")) return RUN_ENDED_IN_GROUP[run.error];
  if (run.status === "failed") {
    if (run.error === "no_quota") return noQuotaText({ resetsAt: run.resetsAt ?? null }, now);
    if (source === "site" && SITE_MODEL_CODES.includes(run.error)) return siteModelFailed(suggestRetry);
    if (source === "site" && run.error === "model_refused") return SITE_MODEL_REFUSED;
    return runFailed(suggestRetry)[run.error] ?? "这次没有回复成功。";
  }
  if (run.status === "cancelled") return RUN_CANCELLED[run.error] ?? "";
  return "";
}
