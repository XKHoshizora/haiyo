import { PRODUCT_NAME } from "../brand.ts";
import { renderMailHtml } from "./mail-html.ts";

/** How long each mailed link works; Better Auth's `expiresIn` settings (auth.ts) and the mail text both read these. */
export const VERIFY_EMAIL_TTL_SECONDS = 24 * 60 * 60;
export const RESET_PASSWORD_TTL_SECONDS = 60 * 60;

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

/** "24 小时", "1 小时", "30 分钟": the lifetime in the unit people say it in. */
function validFor(seconds: number): string {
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

/** To the owner of a verified account, when someone tries to register its address again (nothing was changed). */
export function registrationAttemptMail(signInLink: string, resetLink: string): MailCopy {
  const subject = `有人尝试用你的邮箱注册 ${PRODUCT_NAME}`;
  const news = `刚刚有人尝试用这个邮箱注册 ${PRODUCT_NAME}。`;
  const nothing = "这个邮箱已经有账号了，所以没有创建新账号，你的账号也没有任何变化。";
  return {
    subject,
    body: ["你好，", `${news}${nothing}`, "如果是你本人，请直接登录：", signInLink, "如果忘记了密码，可以在这里重置：", resetLink, IGNORE_LINE].join("\n"),
    html: renderMailHtml({
      title: subject,
      preheader: news,
      heading: "有人尝试用你的邮箱注册",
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
  const back = `${until} 之前用原来的邮箱和密码登录，就会取消删除，恢复账号。已停止的托办和回复需要重新发起。`;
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
