import { PRODUCT_NAME } from "../brand.ts";
import { RESET_PASSWORD_TTL_SECONDS } from "../auth/mail-copy.ts";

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
};
export type ReportedKind = "agent" | "look" | "person" | "group" | "message";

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
 * words); the person sees the removal in the chat itself.
 */
export function contentRemovedMail(byAgent: string | null): { subject: string; body: string } {
  return {
    subject: `${PRODUCT_NAME}：你的一条消息被管理员移除了`,
    body: [
      "你好，",
      byAgent === null
        ? `你在 ${PRODUCT_NAME} 发的一条消息违反了服务条款，管理员已经把它移除，大家看到的是“已被管理员移除”。`
        : `你的 Agent ${byAgent} 在 ${PRODUCT_NAME} 发的一条消息违反了服务条款，管理员已经把它移除，大家看到的是“已被管理员移除”。`,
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
