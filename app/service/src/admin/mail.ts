import { NUMBERS, REASONS, SPEND_PARTS } from "../../../shared/admin-copy.mjs";
import { PRODUCT_NAME } from "../brand.ts";
import { formatPoints } from "../accounts/store.ts";
import { offsetName, siteDateTime } from "../agents/tools/clock.ts";
import { RESET_PASSWORD_TTL_SECONDS } from "../auth/mail-copy.ts";
import type { DaySpend } from "../metering/site-spend.ts";
import { isSiteNumberName } from "../site-numbers.ts";
import type { AuditRow } from "./audit.ts";
import type { Receipt } from "./operations.ts";

/**
 * The back office's mails (docs/design/2026-12-07-admin-foundation.md §2d, §3): plain text, Chinese — the operators', to the operator's own
 * address, and the one a person gets when an operator disables their account. None of them is ever logged; the link in a setup mail is the
 * only way to (re)set an operator's password.
 */

/** Where the admin app takes a setup link (its page for a new password; `app/admin` builds it, task A4). */
export const SETUP_PATH = "/setup-password";

/** "1 小时": a setup link lives as long as a people's reset link (`RESET_PASSWORD_TTL_SECONDS`, reused: §2d). */
const lifetime = `${RESET_PASSWORD_TTL_SECONDS / 3600} 小时`;

export function operatorSetupMail(link: string): { subject: string; body: string } {
  return {
    subject: `${PRODUCT_NAME} 运营后台：设置你的登录密码`,
    body: [
      "你好，",
      `这是 ${PRODUCT_NAME} 运营后台的登录设置链接。请点击下面的链接设置密码，然后用手机上的验证器 App 绑定验证码：`,
      link,
      `链接 ${lifetime}内有效，且只能使用一次。之前的密码、验证器和备用码都已作废。`,
      "如果你没有在等这封邮件，请立刻联系站点所有者。",
    ].join("\n"),
  };
}

/**
 * To a PERSON whose account an operator disabled (design §3: one neutral mail, Revision 4: disabled + a contact address, no reason): the
 * reply goes to the site's reply address (`MAIL_REPLY_TO`).
 */
export function accountDisabledMail(): { subject: string; body: string } {
  return {
    subject: `你的 ${PRODUCT_NAME} 账号已被停用`,
    body: `你的 ${PRODUCT_NAME} 账号已被停用。如果你觉得是误会，请回复这封邮件。`,
  };
}

/** To the same person once an operator restored the account (`person.restore`): as neutral, and where to write. */
export function accountRestoredMail(): { subject: string; body: string } {
  return {
    subject: `你的 ${PRODUCT_NAME} 账号已恢复`,
    body: `你的 ${PRODUCT_NAME} 账号已恢复，重新登录后就可以继续使用。如有疑问，请回复这封邮件。`,
  };
}

/** Where the admin app shows the report queue (`app/admin/src/App.jsx`, the 举报 screen). */
export const REPORTS_PATH = "/reports";

/**
 * To each active owner when a person makes a new report (src/admin/report-notice.ts): that one came in, of what kind, and where the queue
 * is. Never the note, a name, a handle or an id: a mailbox is outside the back office's audit and its five minutes on a report's material.
 * `origin`: the back office's address (`ADMIN_ORIGIN`), or null on a site without one (the command line's lists then).
 */
/** What a report is of, as the owners' mail says it. */
const REPORTED: Readonly<Record<ReportedKind, string>> = {
  agent: "有人举报了一个 Agent。",
  look: "有人举报了一张 Agent 形象。",
  person: "有人举报了一个人。",
  group: "有人举报了一个群。",
  message: "有人举报了一条消息。",
  ownMessage: "有人举报了自己的 Agent 说的一条消息。",
};
export type ReportedKind = "agent" | "look" | "person" | "group" | "message" | "ownMessage";

export function reportReceivedMail(what: ReportedKind, origin: string | null, last = false): { subject: string; body: string } {
  return {
    subject: `${PRODUCT_NAME}：有一条新的举报`,
    body: [
      "你好，",
      REPORTED[what],
      origin ? `请到运营后台的「举报」里查看和处理：${origin}${REPORTS_PATH}` : "这个站点还没有运营后台，请用命令行 reports:list --open 和 look:list --open 查看和处理。",
      // The hour's last one this address may get (the outbox's cap, `MAIL_PER_ADDRESS_HOUR`): what comes after it is in the queue only.
      ...(last ? ["这一小时里发给你的举报通知到此为止，之后可能还有新的举报，请直接看「举报」。"] : []),
      "服务条款写着：举报由运营者本人在 24 小时内查看和处理。",
      "这封邮件里没有举报的内容，也没有当事人的名字。",
    ].join("\n"),
  };
}

/**
 * To the person whose message an operator removed (`message.hide`, src/admin/commands/reports.ts) — or, for an Agent's message, its owner:
 * plainly what happened and where to write. Which message and where it was are not in it (a mailbox is no place for a conversation's
 * words); the person sees the removal in the chat itself. `files`: that many of its files were removed and the message stands; null: all of it.
 */
export function contentRemovedMail(byAgent: string | null, files: number | null = null): { subject: string; body: string } {
  const message = `${byAgent === null ? "你" : `你的 Agent ${byAgent} `}在 ${PRODUCT_NAME} 发的一条消息`;
  return {
    subject: files === null ? `${PRODUCT_NAME}：你的一条消息被管理员移除了` : `${PRODUCT_NAME}：你的一条消息里有文件被管理员移除了`,
    body: [
      "你好，",
      files === null
        ? `${message}违反了服务条款，管理员已经把它移除，大家看到的是“已被管理员移除”。`
        : `${message}里有 ${files} 个文件违反了服务条款，管理员已经移除，大家在原来的位置看到的是“已被管理员移除”。这条消息的其他内容还在。`,
      "如果你觉得是误会，请回复这封邮件。",
    ].join("\n"),
  };
}

/** Where the admin app takes a personal-account link (its page sends `operator.confirmLink` with the token; `app/admin` builds it). */
export const LINK_PATH = "/link-account";

/**
 * The personal-account link (§2d "a one-time link mailed to that account's verified address"): to a PERSON's verified address — the
 * account an operator named as their own — so it says plainly who asks and that nothing happens if it is not them.
 */
export function operatorLinkMail(link: string, handle: string): { subject: string; body: string } {
  return {
    subject: `${PRODUCT_NAME}：确认把这个账号关联到运营后台`,
    body: [
      "你好，",
      `${PRODUCT_NAME} 运营后台的一位运营人员申请把这个账号（@${handle}）关联为自己的个人账号。`,
      "如果这是你本人，请用已经登录运营后台的浏览器打开下面的链接确认：",
      link,
      `链接 ${lifetime}内有效，只能使用一次。`,
      "如果你不知道这件事，不用理会这封邮件：这个账号不会被关联，也不会有任何变化。",
    ].join("\n"),
  };
}

/** After an operator's password was (re)set or their login was recovered: so that a reset nobody asked for is noticed. */
export function operatorNoticeMail(what: "password_set" | "recovered"): { subject: string; body: string } {
  const line =
    what === "recovered"
      ? "你的运营后台登录刚刚被恢复流程重置：所有登录已退出，验证器和备用码已作废，新的设置链接另有一封邮件。"
      : "你的运营后台登录密码刚刚设置成功：之前的登录已全部退出，之前的验证器和备用码已作废，下次登录时需要重新绑定验证器。";
  return {
    subject: `${PRODUCT_NAME} 运营后台：你的登录有变化`,
    body: ["你好，", line, "如果这不是你本人的操作，请立刻联系站点所有者。"].join("\n"),
  };
}

export function modelAlertMail(id: string, failed: number, reason: string) {
  return {
    subject: `${PRODUCT_NAME} 运营后台：站点模型的回复接连失败`,
    body: [
      "你好，",
      `过去 15 分钟，站点模型 ${id} 有 ${failed} 条回复失败，没有一条成功。`,
      `最常见的原因：${reason}。`,
      "请登录运营后台，到「模型与功能」查看。",
    ].join("\n"),
  };
}

/** A vendor that refuses the site's key or account, told once for all the models called there. */
export function vendorAlertMail(vendor: string, refused: number, reason: string, models: readonly string[]) {
  return {
    subject: `${PRODUCT_NAME} 运营后台：供应商 ${vendor} 拒绝了站点的请求`,
    body: [
      "你好，",
      `供应商 ${vendor} 接连拒绝了站点的 ${refused} 次请求，中间没有一次成功。`,
      `原因：${reason}。`,
      `站点在这家用的模型：${models.join("、")}。设了备用模型的，先由备用模型回答；其余的现在回答不了。`,
      "请到对方网站查看账户；密钥在运营后台的「供应商」或「外部服务」里，可以在那里更换。",
    ].join("\n"),
  };
}

/** Channels of the judgement model that stopped answering, each with why; `none`: no other is left to answer. */
export function judgeAlertMail(down: ReadonlyArray<{ host: string; reason: string }>, none: boolean) {
  return {
    subject: `${PRODUCT_NAME} 运营后台：判断模型${none ? "停止回答了" : "有一条线路停止回答了"}`,
    body: [
      "你好，",
      ...down.map((d) => `判断模型的线路 ${d.host} 已经至少 15 分钟没有答过。最近一次的原因：${d.reason}。`),
      none
        ? "现在没有一条线路能回答。要先判断一下的功能会停着：群里 Agent 接话（有的群里点名也不回）、定提醒、一部分记忆整理。和 Agent 一对一聊天照常。"
        : "其他线路还没有出现同样的情况，功能暂时照常。",
      "请到对方网站查看账户；密钥在运营后台的「外部服务」里，可以在那里测试。",
    ].join("\n"),
  };
}

/** A day's money and where it went, in dollars: 「花了约 3.4 美元：聊天和记忆 2.1，画图约 0.75」, a part with nothing left out. */
export function spentWords(spent: Omit<DaySpend, "day">): string {
  const parts = SPEND_PARTS.filter((p) => spent.parts[p.key] > 0n).map((p) => `${p.label}${p.about ? "约" : ""} ${formatPoints(spent.parts[p.key])}`);
  return `花了${spent.estimated ? "约" : ""} ${formatPoints(spent.microUsd)} 美元${parts.length > 0 ? `：${parts.join("，")}` : ""}`;
}

export function spendAlertMail(share: number, amount: number, spent: Omit<DaySpend, "day">, closedDay?: string) {
  const when = closedDay ? closedDay + " " : "今天";
  return {
    subject: `${PRODUCT_NAME} 运营后台：${when}站点的花费已达到提醒金额的 ${share}%`,
    body: [
      "你好，",
      `站点每天的提醒金额是 ${amount} 美元，${when}已达到这个金额的 ${share}%。`,
      `${closedDay ? "当天" : "今天到目前为止"}${spentWords(spent)}。`,
      "这只是提醒，站点不会因此拒绝任何人。",
    ].join("\n"),
  };
}

type ActionLine = (row: AuditRow, result: Receipt["result"]) => string | null;

const pointsLine = (action: string): ActionLine => ({ fields, reasonCategory }) => {
  // A reversal can go either way and can be partial. Only the audited movement has its sign.
  const delta = BigInt(String(fields.amountMicro));
  const reason = REASONS.find(r => r.value === reasonCategory)!.label;
  return `${action}：${delta > 0n ? "+" : ""}${formatPoints(delta)} 点。原因：${reason}。`;
};

const numberLine: ActionLine = ({ fields }, result) => {
  if (result.unchanged || fields.before === fields.after || !isSiteNumberName(result.name)) return null;
  // A withdrawn change never took effect: say what was called off and what stays, not a change from one to the other.
  if (result.kind === "withdraw") {
    return `「${NUMBERS[result.name].label}」原定改成 ${formatPoints(BigInt(String(fields.before)))} 点的改动已撤回，仍是 ${formatPoints(BigInt(String(fields.after)))} 点。`;
  }
  return `「${NUMBERS[result.name].label}」从 ${fields.from} 起生效：${formatPoints(BigInt(String(fields.before)))} → ${formatPoints(BigInt(String(fields.after)))} 点。`;
};

// Several connections can have the same vendor id (in particular, every custom address is "other").
const vendor = (result: Receipt["result"]) => `供应商 ${result.vendor}（连接 ${result.connection}）`;
const addedKey: ActionLine = (_, result) => result.keyStored ? `${vendor(result)} 新增了一把密钥。` : null;

/** Only these effects are mailed. Never interpolate a receipt message, key suffix, display name or case reference. */
export const ACTION_LINES: Readonly<Record<string, ActionLine>> = {
  "operator.add": () => "新增了一位管理员。",
  "operator.disable": (_, result) => result.unchanged ? null : "一位管理员被停用。",
  "operator.restore": (_, result) => result.unchanged ? null : "一位管理员被恢复。",
  "operator.reset": () => "一位管理员被重置。",
  "secret.set": ({ fields }) => `服务 ${fields.slot} 的密钥已更换。`,
  "secret.clear": ({ fields }) => fields.wasSet ? `服务 ${fields.slot} 的密钥已清除。` : null,
  "connection.key": (_, result) => `${vendor(result)} 的密钥已更换。`,
  "connection.save": addedKey,
  "connection.moveIn": addedKey,
  "connection.retire": (_, result) => result.keyRemoved ? `${vendor(result)} 的密钥已清除。` : null,
  "account.grant": pointsLine("发放点数"),
  "account.takeBack": pointsLine("收回点数"),
  "account.reverse": pointsLine("撤销一笔点数操作"),
  "siteNumber.set": numberLine,
  "siteNumber.clear": numberLine,
};

/** The subject says which kind of thing was done, by the command's family; the line in the body says exactly what. */
const ACTION_SUBJECTS: Readonly<Record<string, string>> = { operator: "管理员有变动", secret: "有密钥被更换", connection: "有密钥被更换", account: "有点数变动", siteNumber: "每日额度或价格有改动" };

/** A moment as an owner reads it: the site's own date and time of day, with its offset (`2026-12-19 11:20（UTC+09:00）`). */
export function mailTime(at: Date, timeZone: string): string {
  const { date, time } = siteDateTime(at, timeZone);
  return `${date} ${time}（${offsetName(at, timeZone)}）`;
}

export function actionMail(line: string, actor: string, receipt: Receipt, timeZone: string) {
  const details = [
    line,
    `操作人：${actor}`,
    `时间：${mailTime(new Date(receipt.at), timeZone)}`,
    `操作编号：${receipt.auditId}`,
    "如果不是你们中的某一位做的，请立刻登录运营后台查看，并按运营手册重设密码（operator:recover）。",
  ].join("\n");
  return { subject: `${PRODUCT_NAME} 运营后台：${ACTION_SUBJECTS[receipt.command.split(".")[0]!] ?? "有一项新操作"}`, body: `你好，\n${details}`, details };
}
