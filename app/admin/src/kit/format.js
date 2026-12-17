/** Dates as an operator reads them, in this browser's time: `2026-12-05 10:02`. */
const two = (n) => String(n).padStart(2, "0");

export function formatTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

export function formatDay(iso) {
  return formatTime(iso).slice(0, 10);
}

/** How long ago, as a person says it: 刚刚, 5 分钟前, 3 小时前, and past a day the time itself. */
export function formatAgo(iso, now = Date.now()) {
  const at = new Date(iso).getTime();
  if (Number.isNaN(at)) return "";
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} 小时前`;
  return formatTime(iso);
}

/** The back office's command names, as the 操作记录 tab shows them. */
const COMMAND_LABELS = {
  "invite.create": "生成邀请码",
  "invite.revoke": "作废邀请码",
  "account.grant": "发放点数",
  "account.takeBack": "收回点数",
  "account.reverse": "撤销这笔",
  "operator.linkAccount": "关联个人账号",
  "operator.confirmLink": "确认关联",
  "person.lookup": "找人",
  "person.view": "打开个人页",
  "person.disable": "停用账号",
  "person.restore": "恢复账号",
  "connection.save": "接上供应商或加模型",
  "connection.key": "换供应商的密钥",
  "connection.moveIn": "搬进后台",
  "connection.retire": "撤下供应商",
  "site.publish": "改模型的设置",
  "site.restore": "恢复到之前的一版",
};
export const commandLabel = (name) => COMMAND_LABELS[name] ?? name;

const OUTCOME_LABELS = { ok: "完成", replayed: "重复提交（未再执行）", forbidden: "无权限", proof_required: "先要确认身份（未执行）" };
export const outcomeLabel = (code) => OUTCOME_LABELS[code] ?? `被拒绝（${code}）`;

/** A ledger entry's kind (app/service/src/admin/reads/people.ts LedgerRow.reason). */
const LEDGER_LABELS = { grant: "发放", adjust: "收回", usage: "用量", reverse: "撤销" };
export const ledgerLabel = (reason) => LEDGER_LABELS[reason] ?? reason;

// The original question could continue the very same reply. Its records must still
// describe that call, even now that a yes starts a separate turn with its own record.
export function promiseLabel(record) {
  if (record.version < 7) return null;
  const p = record.promise;
  if (!p.asked) return "未判断";
  if (record.version === 7) return !p.continued ? "已判断，未继续" : p.acted ? "已判断，继续后调用了工具" : "已判断，继续后未调用工具";
  return !p.followed_up ? "已判断，未跟进" : p.acted ? "已判断，跟进时调用了工具" : "已判断，跟进时未调用工具";
}
