import { Alert, Button, Modal, Spin } from "antd";
import { useQuery } from "@tanstack/react-query";
import { useApi } from "../kit/api.js";
import { useSession } from "../kit/session.js";
import { forgetKept } from "../kit/CommandDialog.jsx";
import { operationShort } from "../kit/copy.js";
import { DecisionDialog } from "../kit/DecisionDialog.jsx";

/** The sender knows when the provider accepted the mail, never whether the person received it. */
const MAIL = { queued: "等待发送", sent: "已发出", failed: "发送失败", expired: "已过期，未发出", capped: "超过发送上限，未发出", outbox: "仅保存在发件箱，未发出" };
export const disableMailLabel = (value) => MAIL[value] ?? "没有这次停用的邮件记录";

const work = ({ running, queued, errands }) => `${running} 个正在进行的回复、${queued} 个排队的回复、${errands} 个进行中的托办`;

/** The counts under the command's locks, shared by the receipt and 操作记录 (the latter keeps them in fields). */
export const disableResult = (fields) => `${fields.alreadyDisabled ? "账号原已停用，" : ""}已结束 ${work(fields)}、${fields.sessions} 个登录会话`;

/**
 * §3 "What 停用账号 stops". Ask afresh each time the dialog opens, never on opening the person page. Until the numbers are
 * known there is no form to submit, even by pressing Enter. A restore has nothing to count. Keep this read outside the
 * person's tabs: refreshing those on the receipt must not replace that receipt with another preview.
 */
export function AccountDialog({ person, restore, onReceipt, onClose }) {
  const api = useApi();
  const { operatorId } = useSession();
  const preview = useQuery({
    queryKey: ["disable-preview", person.id],
    queryFn: async () => {
      const found = await api.get(`/api/admin/people/${person.id}/disable-preview`);
      // Disabled already: a disable of this dialog still kept unanswered (a lost answer) has nothing left to check, and must never be
      // replayed as the receipt of a later 停用账号 (after a restore).
      if (found.disabled && found.personId === person.id) forgetKept(operatorId, "person.disable", person.id);
      return found;
    },
    enabled: !restore,
    gcTime: 0,
  });
  const title = `${restore ? "恢复" : "停用"} @${person.handle} 的账号`;
  if (!restore && (preview.isFetching || preview.isError || preview.data?.disabled || preview.data?.personId !== person.id)) {
    return (
      <Modal open title={title} onCancel={onClose} footer={<Button onClick={onClose}>取消</Button>}>
        {preview.isFetching ? <Spin /> : preview.isError || !preview.data?.disabled ? (
          <Alert type="error" showIcon title={preview.error?.line ?? "读不到要结束的回复和托办数量"} action={<Button onClick={() => preview.refetch()}>重试</Button>} />
        ) : (
          <Alert type="warning" showIcon title="这个账号已停用，请刷新个人页。" action={<Button onClick={() => { onClose(); onReceipt(); }}>刷新</Button>} />
        )}
      </Modal>
    );
  }

  return (
    <DecisionDialog
      command={restore ? "person.restore" : "person.disable"}
      danger={restore ? "normal" : "stops-someone"}
      target={person.id}
      title={title}
      toInput={() => ({ personId: person.id })}
      preview={restore ? null : () => `会立刻结束：${work(preview.data)}；恢复账号后它们不会自动继续。`}
      consequence={restore
        ? `恢复后，@${person.handle} 需要重新登录。已结束的回复和托办不会自动继续，单独停用的 Agent 不会恢复。系统会尝试发送恢复通知邮件。`
        : `会让 @${person.handle} 退出登录，其他人将无法联系这个账号和名下的 Agent。已有的聊天记录会保留。系统会尝试发送停用通知邮件。`}
      submitText={() => restore ? "确认恢复" : "确认停用"}
      receiptLine={({ receipt: { result, operationId } }) => {
        const line = restore
          ? result.wasDisabled ? `已恢复 @${person.handle} 的账号` : `@${person.handle} 的账号原本就未停用`
          : `${result.alreadyDisabled ? `@${person.handle} 的账号原已停用` : `已停用 @${person.handle} 的账号`} · ${disableResult({ ...result.ended, sessions: result.sessions })}`;
        return `${line} · ${operationShort(operationId)}`;
      }}
      onReceipt={onReceipt}
      onClose={onClose}
    />
  );
}
