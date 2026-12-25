import type { Permission } from "./permissions.ts";
import { PRODUCT_NAME } from "../brand.ts";
import { takeBackLimit } from "../../../shared/admin-copy.mjs";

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

/** A refusal's sentence, by its code and the values the refusal carries (strings); undefined for a code that has none here. */
export function refusalMessage(code: string, v: Readonly<Record<string, string>> = {}, permission?: Permission): string | undefined {
  switch (code) {
    // §3, word for word.
    case "invalid_points":
      return "点数要大于 0，最多 6 位小数";
    case "over_ceiling":
      return `这个数超过了今天还能发放的 ${v.left ?? "0"} 点`;
    // Not "0 left today": no role has a number until it is set on the server, and the person reading this can set it nowhere here. The
    // whole command, as the running container takes it: it is copied from the page.
    case "no_ceiling":
      return `还没有设置每天最多能发放多少点。请先在服务器上运行一次：node dist/cli.js ceiling:set --role ${v.role ?? "owner"} --points <点数>`;
    case "own_account":
      return permission === "operators.manage" ? "不能停用或重置你自己" : "不能给你自己的账号发放点数";
    case "operator_exists":
      return "这个邮箱已经是管理员的登录邮箱，请在列表里查看";
    case "last_owner":
      return "至少要保留一位可以登录的所有者";
    case "no_such_operator":
      return "找不到这位管理员，请刷新列表";
    case "operator_changed":
      return "这位管理员刚刚已经设置好密码，不需要再发设置邮件。请刷新列表";
    case "operator_disabled":
      return "这位管理员已停用，请先恢复";
    case "setup_mail_not_queued":
      return "设置密码的邮件没能发出，没有改动，请稍后再试";
    case "not_a_person":
      return "这是一个 Agent，点数只能发给人";
    case "account_disabled":
      return "这个账号已停用，不能发放";
    case "over_unreserved":
      return takeBackLimit({ most: v.n ?? "0", held: v.held ?? "0" });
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
    // 供应商 and 模型与功能 (docs/design/2026-12-16-admin-models-and-services.md): what cannot be done, and the one next step.
    case "site_changed":
      return "别人刚改过，请重新打开";
    case "trial_gone":
      return "试过的结果已经过期（10 分钟），请再试一次";
    case "key_needed_again":
      return "这家供应商的地址变了，请重新填写密钥";
    case "connection_exists":
      return "这个地址已经接上了，请在「供应商」里打开它";
    case "no_linked_account":
      return "先只给你自己试，需要先关联你自己的账号（在「找人」里找到它，点「关联」）";
    case "model_not_tried":
      return "这个模型还没有试过，请先试一次";
    case "vendor_trains":
      return `${v.company ?? "这家服务商"} 可能用聊天内容训练模型，不能用来整理记忆和描述外貌。`;
    case "vendor_internal_only":
      return `${v.company ?? "这家服务商"} 的条款不允许把服务提供给别人，不能给大家用。`;
    case "price_unknown":
      return "查不到这个模型的官方价格，只能选「不花点数」";
    case "price_known":
      return "官方价格查到了，去设置里选免费或付费";
    case "price_unclear":
      return "这个模型的官方价格对不上，暂时不能给大家用";
    case "prices_loading":
      return "正在查官方价格，请稍后刷新页面";
    case "price_too_high":
      return "官方价格太高，暂时不能上架";
    case "model_window_small":
      return "这个模型能记住的太短，放不下一条回复";
    case "model_offered_already":
      return "这个模型已经在列表里了";
    case "connection_gone":
      return "这家供应商已经撤下了，请重新打开页面";
    case "route_gone":
      return "这一项已经搬进后台了，请重新打开页面";
    case "connection_in_use":
      return "这家供应商还有模型在列表里，不能撤下";
    case "model_gone":
      return "列表里已经没有这个模型了，请重新打开页面";
    case "takeover_invalid":
      return "这个模型不能接替，请从列表里重新选一个";
    case "takeover_in_use":
      return "别的模型正在用这个模型接替，请先取消接替或换一个";
    case "job_model_refused":
      return "这个模型做不了这件事（描述样子要会看图）";
    case "nothing_changed":
      return "没有改动";
    case "version_gone":
      return "没有这一版，请重新打开页面";
    case "model_used_by_others":
      return "已经有别人的 Agent 或记忆在用这个模型，不能改成只给你自己试；可以改成「不再给新的人选」";
    case "job_model_private":
      return "这个模型正在给 Haiyo 自己的功能用，先给那个功能换一个模型，再改成只给你自己试";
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
