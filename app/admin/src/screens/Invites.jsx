import { useState } from "react";
import { Button, Form, Input, InputNumber, Result, Space, Tag, Typography } from "antd";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useApi } from "../kit/api.js";
import { CommandDialog } from "../kit/CommandDialog.jsx";
import { DataTable } from "../kit/DataTable.jsx";
import { operationShort } from "../kit/copy.js";
import { formatTime } from "../kit/format.js";

/**
 * 邀请码 (§1.2 "Invites", §3 A): ordinary invites through `invite.create` and `invite.revoke` (app/service/src/admin/commands/invites.ts).
 * An invite is named by the first characters of its code's hash (its 编号); a created code is shown ONCE, beside the receipt, with the link
 * that carries it (what one sends: opening it leaves no code to type), and never
 * again — a code whose answer was lost shows its 编号 and offers 「作废并重新生成」 (§2g).
 *
 * The list is the service's (`GET /api/admin/invites`: the 50 newest, whoever made them, read again after each command here); an older one
 * is voided by typing its 编号 (`invite:list` on the CLI shows them all).
 */

const INVITES = ["invites"];
const MAX_USES = 1000; // app/service/src/auth/invites.ts MAX_INVITE_USES
const MAX_TTL_HOURS = 90 * 24; // app/service/src/admin/commands/invites.ts MAX_INVITE_TTL_HOURS
const PREFIX = /^[0-9a-f]{6,64}$/; // app/service/src/auth/invites.ts INVITE_PREFIX

const REVOKE_CONSEQUENCE = "作废后这个码不能再用于注册，已注册的账号不受影响。";

/** What an invite can still do, in the order the service asks it (`inviteUsable`). */
const USABLE = "可用";
const stateOf = (i) => (i.revoked ? "已作废" : i.uses >= i.maxUses ? "已用完" : Date.parse(i.expiresAt) <= Date.now() ? "已过期" : USABLE);

export function InvitesScreen() {
  const api = useApi();
  const client = useQueryClient();
  const list = useQuery({ queryKey: INVITES, queryFn: () => api.get("/api/admin/invites") });
  const reread = () => client.invalidateQueries({ queryKey: INVITES });
  // Which dialog is open: {kind: "create"} | {kind: "revoke", prefix?, regenerate?}.
  const [dialog, setDialog] = useState(null);
  const close = () => setDialog(null);

  const columns = [
    { title: "编号", dataIndex: "hashPrefix", render: (p) => <Typography.Text code>{p}</Typography.Text> },
    { title: "状态", key: "state", render: (_, row) => <Tag color={stateOf(row) === USABLE ? "green" : undefined}>{stateOf(row)}</Tag> },
    { title: "已用次数", dataIndex: "uses", render: (uses, row) => `${uses} / ${row.maxUses}` },
    { title: "有效期至", dataIndex: "expiresAt", render: formatTime },
    { title: "生成时间", dataIndex: "createdAt", render: formatTime },
    { title: "生成人", dataIndex: "by" },
    { title: "", key: "act", render: (_, row) => (stateOf(row) === USABLE ? <Button size="small" onClick={() => setDialog({ kind: "revoke", prefix: row.hashPrefix })}>作废</Button> : null) },
  ];

  return (
    <div>
      <Space style={{ margin: "16px 0" }} align="center" wrap>
        <Typography.Title level={4} style={{ margin: 0 }}>邀请码</Typography.Title>
        <Button type="primary" onClick={() => setDialog({ kind: "create" })}>生成邀请码</Button>
        <Button onClick={() => setDialog({ kind: "revoke" })}>按编号作废</Button>
      </Space>
      <Typography.Paragraph type="secondary">这里是最近生成的 50 个邀请码。码只在生成时显示一次，这里只有它的编号。更早的邀请码可以用「按编号作废」作废。</Typography.Paragraph>
      {list.isError ? (
        <Result status="warning" title={list.error.line} extra={<Button onClick={() => list.refetch()}>重试</Button>} />
      ) : (
        <DataTable rowKey="hashPrefix" columns={columns} dataSource={list.data?.invites} loading={list.isPending} pagination={false} locale={{ emptyText: list.isPending ? " " : "还没有邀请码" }} />
      )}

      {dialog?.kind === "create" ? (
        <CommandDialog
          command="invite.create"
          title="生成邀请码"
          initialValues={{ uses: 1, ttlHours: 72 }}
          fields={
            <Space wrap>
              <Form.Item label="可以注册几次" name="uses" rules={[{ required: true, type: "integer", min: 1, max: MAX_USES, message: `请输入 1 到 ${MAX_USES} 的整数` }]}>
                <InputNumber min={1} max={MAX_USES} precision={0} />
              </Form.Item>
              <Form.Item label="有效几小时" name="ttlHours" extra={`最长 ${MAX_TTL_HOURS} 小时（90 天）`} rules={[{ required: true, type: "integer", min: 1, max: MAX_TTL_HOURS, message: `请输入 1 到 ${MAX_TTL_HOURS} 的整数` }]}>
                <InputNumber min={1} max={MAX_TTL_HOURS} precision={0} />
              </Form.Item>
            </Space>
          }
          toInput={(v) => (Number.isInteger(v.uses) && Number.isInteger(v.ttlHours) ? { uses: v.uses, ttlHours: v.ttlHours } : null)}
          consequence="生成后链接和邀请码只显示这一次，请马上复制交给对方。"
          submitText={() => "生成邀请码"}
          receiptLine={(r) => `已生成邀请码 ${r.receipt.result.hashPrefix} · 可以注册 ${r.receipt.result.maxUses} 次 · ${formatTime(r.receipt.result.expiresAt)} 前有效 · ${operationShort(r.receipt.operationId)}`}
          receiptExtra={(r) =>
            r.once?.code ? (
              <Space orientation="vertical">
                <span data-testid="invite-link">
                  <Typography.Text strong copyable={{ text: r.once.link }} style={{ fontFamily: "monospace", overflowWrap: "anywhere" }}>
                    {r.once.link}
                  </Typography.Text>
                </span>
                <Typography.Text type="secondary">把链接发给对方，打开就能注册，不用再填邀请码。链接和邀请码只显示这一次，关闭后就看不到了。</Typography.Text>
                <span data-testid="invite-code">
                  <Typography.Text type="secondary">邀请码 </Typography.Text>
                  <Typography.Text copyable={{ text: r.once.code }} style={{ fontFamily: "monospace" }}>
                    {r.once.code}
                  </Typography.Text>
                </span>
              </Space>
            ) : (
              <Space orientation="vertical">
                <Typography.Text type="warning">邀请码已经生成，但码只在第一次回答里出现，这次没能收到。请作废它并重新生成。</Typography.Text>
                <Button danger onClick={() => setDialog({ kind: "revoke", prefix: r.receipt.result.hashPrefix, regenerate: true })}>作废并重新生成</Button>
              </Space>
            )
          }
          onReceipt={reread}
          onClose={close}
        />
      ) : null}

      {dialog?.kind === "revoke" ? (
        <CommandDialog
          command="invite.revoke"
          target={dialog.prefix ?? null}
          title={dialog.regenerate ? "作废并重新生成" : "作废邀请码"}
          initialValues={{ prefix: dialog.prefix ?? "" }}
          fields={
            <Form.Item label="编号" name="prefix" extra="邀请码哈希的前几位，至少 6 位，只有 0-9 和 a-f" rules={[{ required: true, pattern: PREFIX, message: "编号至少 6 位，只能有 0-9 和 a-f" }]}>
              <Input autoComplete="off" readOnly={dialog.prefix !== undefined} />
            </Form.Item>
          }
          toInput={(v) => {
            const prefix = String(v.prefix ?? "").trim().toLowerCase();
            return PREFIX.test(prefix) ? { prefix } : null;
          }}
          consequence={REVOKE_CONSEQUENCE}
          submitText={() => "作废"}
          receiptLine={(r) =>
            r.receipt.result.alreadyRevoked
              ? `邀请码 ${r.receipt.result.hashPrefix} 之前已经作废了 · ${operationShort(r.receipt.operationId)}`
              : `已作废邀请码 ${r.receipt.result.hashPrefix} · ${operationShort(r.receipt.operationId)}`
          }
          receiptExtra={dialog.regenerate ? () => <Button type="primary" onClick={() => setDialog({ kind: "create" })}>重新生成</Button> : null}
          onReceipt={reread}
          onClose={close}
        />
      ) : null}
    </div>
  );
}
