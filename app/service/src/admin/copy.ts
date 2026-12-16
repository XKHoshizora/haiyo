import { PRODUCT_NAME } from "../brand.ts";

/**
 * The back office's fixed copy for points (docs/design/2026-12-07-admin-foundation.md §3 "Exact strings"): one place, plain Chinese, each
 * saying what is true or what to do next. The dispatcher puts a refusal's sentence in its answer (`message`, beside `error` and the
 * code's own values) and the money commands put their receipt's in `result.message`; the admin app shows them as they are. The strings
 * marked "§3" are the design's own, word for word; the others follow them and are named in the B1 report.
 */

/** 「操作号 7f3a…」: the first four characters of an operation id (§3's receipt). */
export const operationShort = (operationId: string): string => `${operationId.slice(0, 4)}…`;

/** §3: 「已发放 500 点 · @mika 现在有 1012 点 · 操作号 7f3a…」. */
export const grantReceipt = (o: { points: string; handle: string; balance: string; operationId: string }): string =>
  `已发放 ${o.points} 点 · @${o.handle} 现在有 ${o.balance} 点 · 操作号 ${operationShort(o.operationId)}`;

/** 「已收回 30 点 · @mika 现在有 982 点 · 操作号 7f3a…」 (the grant's receipt, for 收回点数). */
export const takeBackReceipt = (o: { points: string; handle: string; balance: string; operationId: string }): string =>
  `已收回 ${o.points} 点 · @${o.handle} 现在有 ${o.balance} 点 · 操作号 ${operationShort(o.operationId)}`;

/**
 * 撤销这笔: the committed amount and the new balance (§2g "The receipt shows the committed amount and the new balance"). A grant's reversal
 * takes back what is left of it (「已被用掉的部分不能收回」, §3's dialog): `short` names what stayed.
 */
export const reverseReceipt = (o: { direction: "took" | "returned"; points: string; short: string | null; handle: string; balance: string; operationId: string }): string =>
  `已撤销这笔：${o.direction === "took" ? "收回" : "退回"} ${o.points} 点${o.short === null ? "" : `（另有 ${o.short} 点已被用掉或正被占用，没有收回）`} · @${o.handle} 现在有 ${o.balance} 点 · 操作号 ${operationShort(o.operationId)}`;

/** 「已发出确认邮件到 @mika 的邮箱，请在 1 小时内打开邮件里的链接」 — the link's request. */
export const linkRequestReceipt = (o: { handle: string; hours: number }): string => `已发出确认邮件到 @${o.handle} 的邮箱，请在 ${o.hours} 小时内用登录了运营后台的浏览器打开邮件里的链接`;

/** 「已关联你的个人账号 @mika」 — the link confirmed. */
export const linkConfirmedReceipt = (handle: string): string => `已关联你的个人账号 @${handle}`;

/** A price past what one reply on the model can hold (src/site-models.ts `pricesFit`); the page's dialog says the same before sending. */
export const PRICE_TOO_LARGE = "价格太大了：按这个价格，这个模型一条回复最多要预留的点数超过了系统能记录的上限";

/** A refusal's sentence, by its code and the values the refusal carries (strings); undefined for a code that has none here. */
export function refusalMessage(code: string, v: Readonly<Record<string, string>> = {}): string | undefined {
  switch (code) {
    // §3, word for word.
    case "invalid_points":
      return "点数要大于 0，最多 6 位小数";
    case "over_ceiling":
      return `这个数超过了今天还能发放的 ${v.left ?? "0"} 点`;
    case "own_account":
      return "不能给你自己的账号发放点数";
    case "not_a_person":
      return "这是一个 Agent，点数只能发给人";
    case "account_disabled":
      return "这个账号已停用，不能发放";
    case "proof_required":
      return "验证码不对或已过期，请重新输入";
    case "over_unreserved":
      return `现在最多能收回 ${v.n ?? "0"} 点，其余已被正在进行的回复占用`;
    // B1's, in the same voice.
    case "link_required":
      return `操作点数前，请先关联你自己的 ${PRODUCT_NAME} 账号，并打开发到那个账号邮箱的确认邮件`;
    case "already_linked":
      return "你已经关联了个人账号，不能再换；需要更换请联系站点所有者";
    case "link_invalid":
      return "这个确认链接无效或已过期，请重新发起关联";
    case "no_verified_address":
      return "这个账号的邮箱还没有验证，收不到确认邮件";
    case "link_mail_not_queued":
      return "确认邮件这一小时已发得太多，请过一会儿再试";
    case "not_reversible":
      return "这一笔不能撤销：只有运营后台发放或收回的点数可以撤销";
    case "already_reversed":
      return "这一笔已经撤销过了";
    case "grant_spent":
      return "这笔点数已经用掉或正在被使用，没有剩下可以收回的；要收回其他点数，请用“收回点数”";
    // 外部服务 (docs/design/2026-12-09-admin-external-services.md), in the same voice.
    case "secret_slot_refused":
      return "本站的配置里没有这一项外部服务，不能在这里保存或测试它的密钥";
    // 站点模型 (docs/design/2026-12-10-admin-site-models-and-prices.md, revision 2): the second of two tabs, or a model the deployment has not.
    case "site_model_changed":
      return "别人刚改过，请重新打开";
    case "site_model_unknown":
      return "本站的部署配置里没有这个模型";
    case "site_model_price_too_large":
      return PRICE_TOO_LARGE;
    // 每日额度 (docs/design/2026-12-16-free-allowance.md §4): the second of two tabs, a number the site does not have, a typing error.
    case "site_number_changed":
      return "别人刚改过，请重新打开";
    case "site_number_day_changed":
      return "页面打开后已经过了每天恢复的时间，请重新打开再改";
    case "site_number_unknown":
      return "本站现在没有这一项：画图还没有在部署配置里定价";
    case "site_number_out_of_range":
      return v.whole === "true" ? `这个数不对：请填 ${v.min} 到 ${v.max} 之间的整数点数。没有保存。` : `这个数不对：请填 ${v.min} 到 ${v.max} 之间的点数（最多 6 位小数）。没有保存。`;
    case "site_number_again":
      return "改动超过三倍，请把新的数字再输一遍。没有保存。";
    // Push's pair (revision 5 §2): which of the two is wrong; nothing was saved.
    case "push_pair_refused":
      return v.wrong === "key_id"
        ? "密钥编号不对：应为 10 位大写字母或数字（苹果后台这把密钥的 Key ID）。没有保存。"
        : v.wrong === "p8"
          ? "密钥文件不对：应为从苹果后台下载的 .p8 文件的全部内容。没有保存。"
          : "密钥编号和密钥文件都不对：编号应为 10 位大写字母或数字，文件应为从苹果后台下载的 .p8 文件的全部内容。没有保存。";
    default:
      return undefined;
  }
}
