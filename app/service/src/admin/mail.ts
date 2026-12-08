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
