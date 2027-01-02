import { COMMON } from "./commonErrors.js";

// The service's error codes (app/service/README.md) as Chinese texts, and which form field a code belongs to.

const MESSAGES = {
  ...COMMON,
  invalid_email_or_password: "邮箱或密码不对，请再试一次。",
  // An account an operator disabled (the service's 401 `account_disabled`, src/session.ts): whom to write to, never why.
  account_disabled: "这个账号已被停用。如有疑问，请写信到 support@haiyo.org。",
  // An account whose 14 days after its person asked to delete it are over (the service's 401 `account_deleted`): the request is final.
  account_deleted: "这个账号已经删除，不能再登录了。",
  email_not_verified: "请点最近收到的验证邮件里的链接。没收到？先看看垃圾邮件；还是没有，请 1 小时后再登录一次。",
  invalid_invite: "邀请码无效、已过期或已用完，请向邀请你的人确认。",
  handle_taken: "这个账号名已被占用，换一个试试。",
  // The page is older than the terms or the privacy policy in force (POST /api/register, POST /api/me/terms).
  terms_outdated: "条款刚刚更新了，请刷新页面后再试。",
  // A registration sent without the two boxes, on a site that asks for them (POST /api/register): the page shows them now.
  terms_required: "请先勾选下面两项，再注册。",
  invalid_token: "链接无效或已过期，请重新申请。",
  // The link in the mail to an address an account has left (it changes the e-mail back): not used up, it works once the address is free.
  email_taken: "你原来的邮箱现在是另一个账号的登录邮箱。先登录那个账号，把它换成别的邮箱，再来用这个链接。",
  invalid_email: "邮箱格式不正确",
  password_too_short: "密码至少 10 位",
  password_too_long: "密码最多 128 位",
};

export const FALLBACK_MESSAGE = "出了点问题，请稍后再试。";

/** On a site that sends no mail (`GET /api/site`): what would promise a mail says the truth instead. */
const NO_MAIL_MESSAGES = {
  email_not_verified: "这个站点不发送邮件，请向管理员索取验证链接。",
};

/**
 * A sign-in refused because the account had too many wrong passwords lately (429 `sign_in_locked`, `availableAt`: when it may try
 * again, at most 10 minutes on): that time on the viewer's clock, and the way in that works right now — resetting the password, which
 * ends the lock (the screen's 「忘记密码」 link). On a site that sends no mail the reset link comes from the administrator instead.
 * `timeZone` is for tests.
 */
export function signInLockedText(availableAt, noMail = false, timeZone) {
  const ms = typeof availableAt === "string" ? Date.parse(availableAt) : NaN;
  const when = Number.isFinite(ms)
    ? `请在 ${new Intl.DateTimeFormat("en-US", { ...(timeZone ? { timeZone } : {}), hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(ms))} 以后再试`
    : "请过几分钟再试";
  const reset = noMail ? "也可以向管理员索取重置密码的链接，重设后马上就能登录。" : "也可以点下面的「忘记密码」重设密码，重设后马上就能登录。";
  return `这个邮箱最近输错密码的次数太多，暂时不能登录。${when}；${reset}`;
}

/**
 * `code` as a text; `noMail`: the site sends no mail (a text that would promise one says so instead). `error`: the ApiError, for the
 * codes whose text carries one of its details (`sign_in_locked`: its `availableAt`).
 */
export const messageFor = (code, noMail = false, error = null) =>
  code === "sign_in_locked" ? signInLockedText(error?.availableAt, noMail) : ((noMail ? NO_MAIL_MESSAGES[code] : undefined) ?? MESSAGES[code] ?? FALLBACK_MESSAGE);

const FIELDS = {
  invalid_invite: "inviteCode",
  handle_taken: "handle",
  invalid_email: "email",
  password_too_short: "password",
  password_too_long: "password",
};

/** The form field a code is about, or null when it belongs to the form as a whole. */
export const fieldOf = (code) => FIELDS[code] ?? null;

const VERIFY_MESSAGES = {
  TOKEN_EXPIRED: "验证链接已过期。请先试试登录；登录不了，就重新注册一次。",
  USER_NOT_FOUND: "这次注册已失效，请重新注册。",
  INVITE_USED_UP: "邀请码已失效，请用新邀请码重新注册。",
};
export const VERIFY_FALLBACK = "验证链接无效或已被使用。请尝试登录。";

/** On a site that sends no mail, whatever went wrong with a verification link. */
export const VERIFY_NO_MAIL = "验证链接已过期或无效。这个站点不发送邮件，请向管理员索取新的验证链接。";

export const needsRegistration = (code) => code === "INVITE_USED_UP" || code === "USER_NOT_FOUND";
export const verifyMessage = (code, noMail = false) => (noMail && !needsRegistration(code) ? VERIFY_NO_MAIL : VERIFY_MESSAGES[code] ?? VERIFY_FALLBACK);
