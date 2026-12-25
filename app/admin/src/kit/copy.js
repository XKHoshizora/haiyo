import { NUMBERS, REASONS, SPEND_PARTS, TRIAL_LINES, takeBackLimit } from "../../../shared/admin-copy.mjs";

/**
 * The back office's fixed copy (plain Simplified Chinese, each line saying what is true or what to do next). The design's own strings
 * (docs/design/2026-12-07-admin-foundation.md §2g, §3 "Exact strings") are word for word; a refusal the service words itself
 * (`message`, app/service/src/admin/copy.ts) is shown as the service sends it, and these lines cover the codes it leaves unworded.
 */

export const OPERATOR_ROLE = "目前只有所有者可以使用后台功能";
export const OPERATOR_STATES = { active: "正常", pending: "还没设置密码", disabled: "已停用" };
export const OPERATOR_ACTIONS = {
  add: {
    label: "添加管理员",
    consequence: "新管理员和你一样，可以发放点数、更换密钥、处理举报、添加和停用管理员。添加后会给这个邮箱发一封设置密码的邮件，每一步操作都会记录，并发邮件通知所有管理员。",
    done: "已添加管理员，设置密码的邮件已排队发送",
  },
  disable: {
    label: "停用",
    consequence: "停用后，这位管理员会立即退出所有设备，之前的设置密码链接也会失效。",
    done: "已停用管理员",
  },
  restore: {
    label: "恢复",
    consequence: "恢复后可以继续用原来的密码和验证器登录。如果还没有设置密码，请在恢复后重新发送设置邮件。",
    done: "已恢复管理员",
  },
  reset: {
    label: "重置",
    consequence: "这位管理员会立即退出所有设备，原来的密码、验证器和备用码都会失效。请对方通过新邮件设置密码，再绑定验证器。",
    done: "已重置管理员，设置密码的邮件已排队发送",
  },
  resend: {
    label: "重新发送设置邮件",
    consequence: "之前的链接会失效。请对方在一小时内打开新邮件里的链接设置密码。",
    done: "设置密码的邮件已重新排队发送",
  },
};

/** §2g: the answer to a command was lost on the way. */
export const UNCERTAIN = "发出去了没有还不确定";
/** §2g: … while the operator's check is running. */
export const CHECKING = "发出去了没有还不确定，正在核对……";

/** 「操作号 7f3a…」 (§3's receipt): the first four characters of an operation id. */
export const operationShort = (operationId) => `操作号 ${String(operationId).slice(0, 4)}…`;

/** The reason categories a command takes (app/service/src/admin/audit.ts REASON_CATEGORIES), as §2g names them. */
export { REASONS, takeBackLimit };
export const reasonLabel = (value) => REASONS.find((r) => r.value === value)?.label ?? value ?? "";

/** §3: the case reference's hint (`[A-Za-z0-9-]{1,32}`, app/service/src/admin/audit.ts CASE_REF). */
export const CASE_REF_HINT = "选填，只能用字母、数字和横线";
export const CASE_REF = /^[A-Za-z0-9-]{1,32}$/;

/** §3: a bad amount (the service's own sentence for `invalid_points`). */
export const INVALID_POINTS = "点数要大于 0，最多 6 位小数";

/**
 * A request with a typed key whose answer never came, met again after the page was reloaded: the key was not kept in the browser
 * (kit/CommandDialog.jsx `secretFields`), so it is typed again and sent as a new operation.
 */
export const RETYPE_SECRET = "上次提交后没有收到服务器的回答，不确定有没有生效。填写的密钥不会留在浏览器里，请重新填写一次再提交。";

/**
 * 外部服务 (docs/design/2026-12-09-admin-external-services.md, revision 3): the site's keys for outside services, one per USE. Plain
 * words for the owner, who is not an engineer: what each use is, where its key comes from now, and what a test found. No variable is
 * ever named.
 */
/** What a key is for (app/service/src/site-keys.ts SITE_KEY_PURPOSES); the mail's by the mails the site sends (src/auth/mail-copy.ts). */
const KEY_PURPOSES = {
  chat_models: "聊天模型",
  judge: "判断模型",
  image: "画图",
  image_edit: "照图改图",
  web_search: "联网搜索",
  mail: "发邮件（验证邮箱、找回密码）",
  push: "手机推送（iOS 通知）",
};
export const keyPurpose = (purpose) => KEY_PURPOSES[purpose] ?? purpose;
/**
 * One use when the same purpose has several (`index` from 0 of `count`, the configuration's order): the judgement model's channels are
 * 判断模型（主）, 判断模型（备用）, 判断模型（备用 2）…; any other purpose is numbered, 聊天模型（1）, 聊天模型（2）…. One alone: its name.
 */
export function keyUseLabel(purpose, index, count) {
  const base = keyPurpose(purpose);
  if (count < 2) return base;
  if (purpose === "judge") return `${base}（${index === 0 ? "主" : index === 1 ? "备用" : `备用 ${index}`}）`;
  return `${base}（${index + 1}）`;
}
/** Where a use's key comes from now (app/service/src/site-keys.ts SiteKeySource). */
const KEY_SOURCES = { table: "后台", variable: "部署变量", none: "未设置", unreadable: "需要重新填写" };
export const keySource = (source) => KEY_SOURCES[source] ?? source;
/** The other uses that read the same deployment key as this one, for now (an explanation: each row still acts on its own use alone). */
export const sharedWithLine = (labels) => `和 ${labels.join("、")} 共用`;
/** The page's one line above the list. */
export const SERVICES_LINE = "更换后立即生效，不用重启。密钥填入后不会再显示。";
/** What 清除 does to one use, said in its dialog. */
export const clearConsequence = (label) => `清除后，${label} 改用部署变量里的密钥（如果有），立即生效。`;
/** What 更换 / 填写 does, said in its dialog. */
export const SET_CONSEQUENCE = "保存后立即生效。密钥保存后不会再显示，也不会留在这个浏览器里。";
/** 更换 on a use that shares its deployment key: only this use changes. */
export const onlyThisUse = (label) => `只更换 ${label} 的密钥，其他功能不变。`;
/**
 * A test's outcome in a few words, beside the use it is for (app/service/src/site-key-test.ts KeyTestOutcome). `not_refused` is push's
 * alone (docs/design/2026-12-09-admin-external-services.md, revision 5 §5): a test cannot prove a push key works, only that Apple did
 * not refuse it — a delivered push, shown above it in the row, is the proof.
 */
const KEY_TEST_OUTCOMES = {
  works: "能正常调用",
  refused: "密钥被拒绝",
  unpaid: "账户余额不足",
  unreachable: "连不上",
  cannot_test: "没有免费的测试方法",
  not_set: "还没有密钥",
  not_refused: "苹果没有拒绝这把密钥；有通知送达后上面会显示成功",
};
export const keyTestOutcome = (outcome) => KEY_TEST_OUTCOMES[outcome] ?? outcome;

/**
 * Push's row (revision 5 §5, §6): what Apple last said of the key in effect, one line per environment the site has phones in — 「正式环境：
 * 最近一次送达成功 · 2 分钟前」 —, and how to change the key without a gap.
 */
const PUSH_ENVS = { production: "正式环境", sandbox: "测试环境" };
const APPLE_ANSWERS = { delivered: "最近一次送达成功", refused: "被苹果拒绝（密钥或编号不对）", none: "还没有发过" };
export const appleSaid = ({ env, answer }, ago) => `${PUSH_ENVS[env] ?? env}：${APPLE_ANSWERS[answer] ?? answer}${ago ? ` · ${ago}` : ""}`;
/** No phone yet and no answer: nothing sent with this key. */
export const APPLE_NOTHING_YET = APPLE_ANSWERS.none;
/** (True whether the row's button reads 更换 or, with no key yet, 填写.) */
export const PUSH_ROTATION = "在苹果后台新建密钥 → 在这里填入新的 → 等上面出现送达成功 → 再去苹果后台吊销旧的";
/** Push's 更换 dialog: the key's id and its file, as Apple's console names them, each with one line of where to find it. */
export const PUSH_KEY_ID_LABEL = "密钥编号（Key ID）";
export const PUSH_KEY_ID_EXTRA = "苹果开发者后台 → Keys 里这把密钥的 Key ID，10 位字母和数字";
export const PUSH_P8_LABEL = "密钥文件（.p8）";
export const PUSH_P8_EXTRA = "创建密钥时下载的 .p8 文件，只能下载一次";
export const PUSH_KEY_ID_HINT = "密钥编号应为 10 位大写字母或数字，在苹果后台这把密钥的详情里";
export const PUSH_P8_HINT = "请粘贴 .p8 文件的全部内容，或选择这个文件";
export const PUSH_P8_CHOOSE = "选择 .p8 文件";
/** A test that got no answer, in the same few words (the reason is in its tooltip). */
export const KEY_TEST_UNFINISHED = "没有测完";
/** The judgement model has no free call: its test asks one very short question (app/service/src/site-key-test.ts). */
export const JUDGE_TEST_COST = "测试判断模型用的密钥时，会真的问它一个很短的问题，花一点点费用。";

/**
 * 模型与功能 and 供应商 (docs/design/2026-12-16-admin-models-and-services.md, slice 1): the words of both pages, for an owner who runs them
 * himself, often on a phone. What a choice does, never how; a model is named by its name, a vendor by its own.
 */
/**
 * Everything the site itself spent, today by where it went: its models at the prices on the page (one point is $0.001 of the vendor's list
 * price), searches, pictures and judgements. `spent`: the service's (app/service/src/admin/site-routes.ts), US dollars as decimal strings.
 * A figure some of which was worked out — pictures and judgements always, a call whose usage the vendor did not report — is said with 约.
 */
export function siteSpendLine(spent) {
  const usd = (n) => (n > 0 && n < 0.01 ? "不到 $0.01" : `$${n.toFixed(2)}`);
  const week = spent.days.reduce((sum, d) => sum + Number(d.usd), 0);
  const inWeek = spent.days.some((d) => d.estimated === true);
  /** 「约 $1.25」, 「约不到 $0.01」; without 约, a space before the figure. */
  const said = (n, about) => `${about ? "约" : ""}${n > 0 && n < 0.01 ? "" : " "}${usd(n)}`;
  const parts = SPEND_PARTS.filter((p) => Number(spent.parts[p.key]) > 0).map((p) => `${p.label}${said(Number(spent.parts[p.key]), p.about)}`);
  const where = parts.length > 0 ? `（${parts.join("，")}）` : "";
  const warn = spent.warnUsdPerDay === null ? "" : `一天花到 $${spent.warnUsdPerDay} 的 80% 和 100% 时会发邮件提醒，不影响任何人使用。`;
  const line = `本站今天花了${said(Number(spent.today), spent.todayEstimated === true)}${where}，最近 7 天${said(week, inWeek)}。`;
  return `${line}聊天按下面的价格折算，1 点是 $0.001。${line.includes("约") ? "带“约”的是按大概的用量或单价算的。" : ""}${warn}`;
}
export const tierLabel = (tier) => ({ free: "免费", paid: "付费", none: "不花点数" })[tier];
/** The choices the service says a model has (app/service/src/admin/commands/site.ts `tiersFor`). */
export const tierOptions = (m) => (m.tiers ?? []).map((value) => ({ value, label: tierLabel(value) }));
/** 免费 / 付费, as what it means for people. */
export const tierHint = (tier) => tier === "none"
  ? "这家不收费、或者是你自己的机器时选。大家用它不扣点数；要是其实收费，钱由本站出。"
  : tier === "free" ? "从每人每天的免费点数里扣" : "从各人的余额里扣";
/** Whom a model is offered to (app/service/src/site-config.ts AUDIENCES). */
export const AUDIENCES = [
  { value: "all", label: "大家", hint: "新建 Agent 或换模型时，大家都能选" },
  { value: "me", label: "只给我自己试", hint: "只有你关联的个人账号能选到，试好了再给大家" },
  { value: "no_new", label: "不再给新的人选", hint: "已经在用的 Agent 照常回复" },
];
export const NO_LINK_FOR_ME = "要先只给你自己试，先在「找人」里找到你自己的账号，点「关联」。";
/** One ordinary reply's points, short: 「一条约 0.4 点」 (at least 0.1 shown as such, less as 「不到 0.1」). */
export function replyLine(replyMicro) {
  if (replyMicro === null || replyMicro === undefined) return "价格不明";
  const points = Number(BigInt(replyMicro)) / 1_000_000;
  if (points === 0) return "不花点数";
  return points < 0.1 ? "一条不到 0.1 点" : `一条约 ${points.toFixed(points < 10 ? 1 : 0)} 点`;
}
export const MODELS_LINE = "大家选模型时看到的就是这张表。改动从下一条回复起生效，每一版都留着，随时可以恢复。";
export const VENDORS_LINE = "密钥只在这里填一次，用到它的地方都跟着变。";
/** The jobs Haiyo itself runs on a model (slice 1: memory and looks). */
export const JOBS = [
  { key: "memory", label: "记忆、整理长聊天", hint: "本站出钱" },
  { key: "look", label: "描述 Agent 的样子", hint: "要会看图" },
];
/** A trial's or a key's outcome, in the page's words (app/service/src/site-trials.ts TrialRefusal). */
export const trialLine = (r) => (r.error === "key_of_other_vendor" ? `这是 ${r.vendor} 的密钥，没有发出去。请改成接 ${r.vendor}。` : (TRIAL_LINES[r.error] ?? `出错了（${r.error}），请稍后再试`));
/** Known prefixes, checked in the browser before anything is sent (the service checks again: app/service/src/site-vendors.ts). */
export const KEY_PREFIXES = [
  { prefix: "sk-ant-", vendor: "anthropic", name: "Anthropic" },
  { prefix: "sk-or-", vendor: "openrouter", name: "OpenRouter" },
  { prefix: "AIza", vendor: "google_gemini", name: "Google Gemini" },
  { prefix: "xai-", vendor: "xai", name: "xAI" },
  { prefix: "gsk_", vendor: "groq", name: "Groq" },
];
/**
 * A model whose official price is not known yet: when it will be looked up again (the service reads the catalogue once in the first
 * minute after it starts, then about hourly: `prices.nextAt`) — so the operator knows to come back. Once the catalogue has prices
 * (`prices.known`) and this model has none, waiting would not bring one, and the line says so.
 */
export function priceUnknownLine(prices, now = Date.now(), tiers = ["none"]) {
  if (prices?.known) return tiers.length === 0 ? "这个模型的官方价格对不上，暂时不能给大家用" : "查不到这个模型的官方价格，只能选「不花点数」";
  const at = prices?.nextAt ? new Date(prices.nextAt).getTime() : Number.NaN;
  if (Number.isNaN(at)) return "官方价格还没查到，查到就能给大家用";
  // The page was read before that look-up: what it found is not on the page yet.
  if (at <= now) return "官方价格刚更新过，刷新页面再看";
  const minutes = Math.ceil((at - now) / 60_000);
  return `官方价格还没查到，约 ${minutes < 60 ? `${minutes} 分钟` : `${Math.round(minutes / 60)} 小时`}后再查，查到就能给大家用`;
}
/** Where a value in effect comes from (每日额度). */
export const MODEL_SOURCES = { deployment: "部署配置", backOffice: "后台改过" };
export const KEY_NEEDED = "这家的地址变了，原来的密钥不会发到新地址。请重新填写密钥。";
export const recipientLine = (vendor) => `大家用它聊天时，内容会发给 ${vendor}。`;

/**
 * 每日额度 (docs/design/2026-12-16-free-allowance.md §4): the free points a day, others' daily part, memory's daily amount and two prices,
 * changed over the deployment's own values. Every name is said as what it is for a person, never as the variable behind it.
 */
/** How the day is going (`people`: the service's two counts): what the numbers below are judged by. */
export const peopleLine = ({ came, usedUp }) => `今天来过 ${came} 人，${usedUp === 0 ? "没有人用完免费点数" : `有 ${usedUp} 人用完了免费点数`}。`;
export const SITE_NUMBERS_LINE = "改每天的数量，从下次恢复时起生效，今天谁的点数都不变，在那之前可以撤回；改价格，从下一条回复起生效，已经开始的回复仍按开始时的价格。";
/** The numbers by the service's names (app/service/src/site-numbers.ts SITE_NUMBER_NAMES): what each is, and one line of what it does. */
export const numberLabel = (name) => NUMBERS[name]?.label ?? name;
export const numberHint = (name) => NUMBERS[name]?.hint ?? "";
/** Why a number is not in use now, or cannot be changed here. */
export const NUMBER_OFF = { searchPrice: "联网搜索现在没有开启。", picturePrice: "画图现在没有开启。" };
export const PICTURES_UNPRICED = "画图还没有在部署配置里定价，不能在这里改。";
/** When the day starts again: the site's zone, and the instant in this browser's time. */
export const resetLine = (timeZone, time) => `每天按站点时区（${timeZone}）的 0 点恢复，下一次是你这里的 ${time}。`;
/** The last spend may pass a daily amount (docs/design: whatever is left can be spent). */
export const OVERSHOOT_LINE = "额度只看已经用掉的：还有剩余就放行，最后一次可能超出一点。";
/** What a picture made from pictures adds: the deployment's own, not changed here. */
export const pictureInputLine = (points) => `照着图片画时，每张参考图另加 ${points} 点（部署配置）。`;
/** How many searches a reply may make: the deployment's number, which the price never changes; each charged at the price. */
export const searchesLine = (n) => `一条回复最多搜 ${n} 次，不随价格变，每次都按这个价格扣点。`;
/** When a change takes effect, by kind. */
export const dailyWhen = (time) => `${time} 起生效，今天谁的点数都不变。在那之前可以撤回。`;
export const PRICE_WHEN = "从下一条回复起生效；已经开始的回复仍按开始时的价格。";
/** Past threefold: the number typed a second time (the service holds to it too: `site_number_again`). */
export const TYPE_AGAIN = "改动超过三倍，请把新的数字再输一遍。";
/** What may be typed: the service's range (`site_number_out_of_range`, in its words). */
export const numberRange = (row) => (row.whole ? `请填 ${row.min} 到 ${row.max} 之间的整数点数` : `请填 ${row.min} 到 ${row.max} 之间的点数，最多 6 位小数`);

/**
 * After a setup link, which address to sign in with: the one the service's answer names (`signInAs`), or — from a service that does not
 * name it yet — the one that received the mail.
 */
export const SETUP_EMAIL_HINT = "登录邮箱是收到这封设置邮件的那个地址。";
export const signInAs = (email) => `用这个邮箱登录：${email}`;

const INVALID_REQUEST = "填写的内容不对，请检查后再试";
const INVALID_CODE = "验证码不对或已过期，请重新输入";

/** Codes the service answers without a sentence of its own (`error`), and what the operator does next. */
const LINES = {
  network: "连不上服务器，请检查网络后再试",
  unauthenticated: "登录已失效，请重新登录",
  session_expired: "登录已超时，请重新登录",
  enrolment_required: "请先绑定验证器，完成后才能使用后台",
  already_enrolled: "这个账号已经绑定过验证器，请直接登录",
  forbidden: "你的角色不能做这件事",
  rate_limited: "操作太频繁了，请过一分钟再试",
  busy: "服务器正忙，请稍后再试",
  internal: "服务器出错了，请稍后再试",
  failed: "服务器出错了，这次操作没有生效，请稍后再试",
  not_found: "没有找到，请检查后再试",
  invalid_request: INVALID_REQUEST,
  invalid_input: INVALID_REQUEST,
  operation_mismatch: "这个操作号已经用在另一项操作上，请关闭对话框重新开始",
  unknown_command: "后台和服务器版本不一致，请刷新页面",
  ambiguous: "这个编号对应不止一个邀请码，请多输入几位",
  already_handled: "这条举报已经处理过了，请刷新列表",
  material_not_granted: "本次查看已失效，请重新查看举报材料",
  // The operators' sign-in (Better Auth's codes, lower-cased by app/service/src/admin/routes.ts).
  invalid_email_or_password: "邮箱或密码不对",
  invalid_password: "密码不对",
  invalid_code: INVALID_CODE,
  otp_has_expired: INVALID_CODE,
  invalid_two_factor_cookie: "这次登录已过期，请重新输入邮箱和密码",
  too_many_attempts_request_new_code: "验证码错误次数太多，请重新输入邮箱和密码",
  account_temporarily_locked: "验证码错误次数太多，账号暂时锁定，请稍后再试",
  invalid_backup_code: "备用码不对或已经用过",
  invalid_token: "这个链接无效或已过期，请联系站点所有者重新发送",
  password_too_short: "密码至少要 10 个字符",
  password_too_long: "密码最多 128 个字符",
  enrolment_not_rotated: "绑定没有完成，请重新登录后再试",
};

/** The line for a refusal: the service's own sentence when it sent one, else ours for its code, else a general one naming the code. */
export function refusalLine(code, message) {
  if (typeof message === "string" && message !== "") return message;
  return LINES[code] ?? `出错了（${code}），请稍后再试`;
}
