import { dateTimeText } from "../data/errorTexts.js";

/** Said once, in the app, after the sign-in that took the request back (the service's `deletionWithdrawn`). */
export const DELETION_WITHDRAWN = "注销已取消，账号照常使用。";

/** Use the same local deadline as the email. Rounding up to the next day would promise extra time. */
export function undoDeletionText(finalAt) {
  const deadline = dateTimeText(finalAt);
  return `${deadline ? `${deadline} 之前` : "14 天内"}用原来的邮箱和密码登录，就会取消删除，恢复账号。已停止的托办和回复需要重新发起。`;
}
