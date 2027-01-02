import { PRODUCT_NAME } from "../brand.ts";
import { renderMailHtml } from "./mail-html.ts";

/** How long each mailed link works; Better Auth's `expiresIn` settings (auth.ts) and the mail text both read these. */
export const VERIFY_EMAIL_TTL_SECONDS = 24 * 60 * 60;
export const RESET_PASSWORD_TTL_SECONDS = 60 * 60;
/** How long the code works that is mailed to a new sign-in e-mail, and the link back that is mailed to the one before (email-change.ts). */
export const EMAIL_CODE_TTL_SECONDS = 10 * 60;
export const EMAIL_UNDO_TTL_SECONDS = 7 * 24 * 60 * 60;

/** A mail is two parts that say the same: the plain text (`body`) and an HTML version (`html`, src/auth/mail-html.ts). */
export interface MailCopy {
  subject: string;
  body: string;
  html: string;
}

const IGNORE_LINE = "如果这不是你本人的操作，请忽略这封邮件。";
/**
 * The verification mail's version of IGNORE_LINE: someone may register an address that is not theirs, and following
 * the link would confirm that account (and the password they chose) as the address owner's.
 */
const NOT_REGISTERED_LINE = `如果你没有注册 ${PRODUCT_NAME}，请不要点击链接，直接忽略这封邮件。`;

/** "7 天", "24 小时", "1 小时", "30 分钟": the lifetime in the unit people say it in. */
function validFor(seconds: number): string {
  if (seconds > 86400 && seconds % 86400 === 0) return `${seconds / 86400} 天`;
  if (seconds % 3600 === 0) return `${seconds / 3600} 小时`;
  if (seconds % 60 === 0) return `${seconds / 60} 分钟`;
  return `${seconds} 秒`;
}

export function verifyEmailMail(url: string): MailCopy {
  const subject = `验证你的 ${PRODUCT_NAME} 邮箱`;
  const welcome = `欢迎来到 ${PRODUCT_NAME}。`;
  const lifetime = `链接 ${validFor(VERIFY_EMAIL_TTL_SECONDS)}内有效。`;
  return {
    subject,
    body: ["你好，", `${welcome}请点击下面的链接，确认这个邮箱属于你：`, url, lifetime, NOT_REGISTERED_LINE].join("\n"),
    html: renderMailHtml({
      title: subject,
      preheader: welcome,
      heading: "验证你的邮箱",
      paragraphs: [welcome, "点一下下面的按钮，确认这个邮箱属于你。"],
      button: { label: "验证邮箱", url },
      ...(url ? { fallbackUrl: url } : {}),
      lifetime,
      notYou: NOT_REGISTERED_LINE,
    }),
  };
}

/** To the owner of a verified account, when someone tries to register its address again or to change to it (nothing was changed). */
export function registrationAttemptMail(signInLink: string, resetLink: string): MailCopy {
  const subject = `有人想把你的邮箱用在另一个 ${PRODUCT_NAME} 账号上`;
  const news = `刚刚有人想用这个邮箱注册 ${PRODUCT_NAME}，或者把自己账号的登录邮箱换成它。`;
  const nothing = "这个邮箱已经有账号了，所以没有成功，你的账号也没有任何变化。";
  return {
    subject,
    body: ["你好，", `${news}${nothing}`, "如果是你本人，请直接登录：", signInLink, "如果忘记了密码，可以在这里重置：", resetLink, IGNORE_LINE].join("\n"),
    html: renderMailHtml({
      title: subject,
      preheader: news,
      heading: "有人想用你的邮箱",
      paragraphs: [news, nothing, "如果是你本人，请直接登录。"],
      button: { label: "去登录", url: signInLink },
      links: [{ lead: "如果忘记了密码，可以在这里重置：", url: resetLink }],
      ...(signInLink ? { fallbackUrl: signInLink } : {}),
      notYou: IGNORE_LINE,
    }),
  };
}

/**
 * To a person who asked to delete their account (accounts/deletion.ts): that it is done, until when a sign-in brings it back, and that it
 * is final after that. `until`: that moment in the person's own words (`dateWords`, their time zone). Signed out everywhere already.
 */
export function deletionRequestedMail(signInLink: string, until: string): MailCopy {
  const subject = `你的 ${PRODUCT_NAME} 账号已申请删除`;
  const news = `你刚刚申请删除 ${PRODUCT_NAME} 账号，所有设备都已退出登录。未完成的托办和回复已停止。`;
  const back = `${until} 之前用这个邮箱和你的密码登录，就会取消删除，恢复账号。已停止的托办和回复需要重新发起。`;
  const final = "过了这个时间，账号和其中的内容会被彻底删除，不能恢复。";
  const notYou = "如果这不是你本人的操作，请马上登录取消删除，并修改密码。";
  return {
    subject,
    body: ["你好，", news, back, final, "登录：", signInLink, notYou].join("\n"),
    html: renderMailHtml({
      title: subject,
      preheader: news,
      heading: "账号已申请删除",
      paragraphs: [news, back, final],
      button: { label: "登录并取消删除", url: signInLink },
      fallbackUrl: signInLink,
      notYou,
    }),
  };
}

/**
 * The last letter, to a person whose account was erased (accounts/erase.ts): that it is done, what is gone and what stays (as 设置 said before
 * they asked: app/web/src/pages/Settings.jsx `DELETE_LINES`), and that nothing is left to do. No link: there is nothing to go back to.
 */
export function accountErasedMail(): MailCopy {
  const subject = `你的 ${PRODUCT_NAME} 账号已删除`;
  const news = `你申请删除的 ${PRODUCT_NAME} 账号已经彻底删除，不能恢复。`;
  const gone = "你的资料、Agent 和它们的记忆、点数，以及只有你能看到的聊天、图片和文件都已删除。";
  const stays = "你在群里和别人聊天时说过的话还在，名字显示为“已注销用户”。";
  const nothing = "你不需要再做什么。";
  return {
    subject,
    body: ["你好，", news, gone, stays, nothing].join("\n"),
    html: renderMailHtml({ title: subject, preheader: news, heading: "账号已删除", paragraphs: [news, gone, stays], notYou: nothing }),
  };
}

export function resetPasswordMail(link: string): MailCopy {
  const subject = `重置你的 ${PRODUCT_NAME} 密码`;
  const asked = `我们收到了重置你 ${PRODUCT_NAME} 账号密码的请求。`;
  const lifetime = `链接 ${validFor(RESET_PASSWORD_TTL_SECONDS)}内有效，且只能使用一次。`;
  return {
    subject,
    body: ["你好，", `${asked}请点击下面的链接设置新密码：`, link, lifetime, IGNORE_LINE].join("\n"),
    html: renderMailHtml({
      title: subject,
      preheader: asked,
      heading: "重置你的密码",
      paragraphs: [asked, "点一下下面的按钮，设置新密码。"],
      button: { label: "设置新密码", url: link },
      ...(link ? { fallbackUrl: link } : {}),
      lifetime,
      notYou: IGNORE_LINE,
    }),
  };
}

/** To the new address of a change of sign-in e-mail: the code that shows its reader owns it (email-change-routes.ts). */
export function emailCodeMail(code: string): MailCopy {
  const subject = `更换 ${PRODUCT_NAME} 登录邮箱的验证码`;
  const asked = `有人要把 ${PRODUCT_NAME} 账号的登录邮箱换成这个邮箱。`;
  const lifetime = `验证码 ${validFor(EMAIL_CODE_TTL_SECONDS)}内有效。`;
  return {
    subject,
    body: ["你好，", `${asked}请在更换邮箱的页面填上这个验证码：`, code, lifetime, IGNORE_LINE].join("\n"),
    html: renderMailHtml({ title: subject, preheader: asked, heading: `验证码：${code}`, paragraphs: [asked, "请在更换邮箱的页面填上这个验证码。"], lifetime, notYou: IGNORE_LINE }),
  };
}

/** "n***@example.com": enough for its owner to know it by, not enough for anybody else to write to. */
const shownInPart = (email: string): string => `${[...email][0]}***${email.slice(email.lastIndexOf("@"))}`;

/**
 * To the address an account was signed in with until now: that it is another one, and the link that changes it back (`undoLink`;
 * email-change.ts). Null: no way back from here, because this change was itself a way back.
 */
export function emailChangedMail(newEmail: string, undoLink: string | null): MailCopy {
  const subject = `你的 ${PRODUCT_NAME} 登录邮箱已更换`;
  const news = `你的 ${PRODUCT_NAME} 账号的登录邮箱已换成 ${shownInPart(newEmail)}。`;
  if (undoLink === null) {
    const left = "这个邮箱不再用来登录这个账号。";
    return { subject, body: ["你好，", news, left].join("\n"), html: renderMailHtml({ title: subject, preheader: news, heading: "登录邮箱已更换", paragraphs: [news], notYou: left }) };
  }
  const lifetime = `链接 ${validFor(EMAIL_UNDO_TTL_SECONDS)}内有效，且只能使用一次。`;
  const yours = "如果是你本人操作的，不用理会这封邮件。";
  return {
    subject,
    body: ["你好，", news, "不是你本人操作的话，点下面的链接换回来，并设置新密码：", undoLink, lifetime, yours].join("\n"),
    html: renderMailHtml({
      title: subject,
      preheader: news,
      heading: "登录邮箱已更换",
      paragraphs: [news, "不是你本人操作的话，点下面的按钮换回来，并设置新密码。"],
      button: { label: "换回来", url: undoLink },
      fallbackUrl: undoLink,
      lifetime,
      notYou: yours,
    }),
  };
}
