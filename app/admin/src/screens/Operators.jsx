import { useState } from "react";
import { Button, Form, Input, Result, Space, Tag, Typography } from "antd";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useApi } from "../kit/api.js";
import { CommandDialog } from "../kit/CommandDialog.jsx";
import { DataTable } from "../kit/DataTable.jsx";
import { OPERATOR_ACTIONS, OPERATOR_ROLE, OPERATOR_STATES, operationShort } from "../kit/copy.js";
import { formatTime } from "../kit/format.js";

const OPERATORS = ["operators"];
const actions = { active: ["disable", "reset"], pending: ["resend", "disable"], disabled: ["restore"] };
const address = (value) => (value ?? "").trim().toLowerCase();

export function OperatorsScreen() {
  const api = useApi();
  const client = useQueryClient();
  const list = useQuery({ queryKey: OPERATORS, queryFn: () => api.get("/api/admin/operators") });
  const [dialog, setDialog] = useState(null);

  const columns = [
    { title: "姓名", dataIndex: "name", render: (name, row) => <Space><span>{name}</span>{row.me ? <Tag color="blue">我</Tag> : null}</Space> },
    { title: "登录邮箱", dataIndex: "email" },
    { title: "状态", dataIndex: "state", render: state => <Tag color={{ active: "green", pending: "gold", disabled: "default" }[state]}>{OPERATOR_STATES[state]}</Tag> },
    { title: "添加时间", dataIndex: "addedAt", render: formatTime },
    {
      title: "", key: "actions",
      render: (_, row) => row.me ? null : (
        <Space wrap>
          {actions[row.state].map(kind => (
            <Button key={kind} size="small" danger={kind === "disable" || kind === "reset"} onClick={() => setDialog({ kind, row })}>
              {OPERATOR_ACTIONS[kind].label}
            </Button>
          ))}
        </Space>
      ),
    },
  ];

  return (
    <div>
      <Space style={{ margin: "16px 0" }} wrap>
        <Typography.Title level={4} style={{ margin: 0 }}>管理员</Typography.Title>
        <Button type="primary" onClick={() => setDialog({ kind: "add" })}>添加管理员</Button>
      </Space>
      <Typography.Paragraph type="secondary">{OPERATOR_ROLE}</Typography.Paragraph>
      {list.isError ? (
        <Result status="warning" title={list.error.line} extra={<Button onClick={() => list.refetch()}>重试</Button>} />
      ) : (
        <DataTable rowKey="id" columns={columns} dataSource={list.data?.operators} loading={list.isPending} pagination={false} />
      )}
      {dialog ? (
        <OperatorDialog {...dialog} onClose={() => setDialog(null)} onReceipt={() => client.invalidateQueries({ queryKey: OPERATORS })} />
      ) : null}
    </div>
  );
}

function OperatorDialog({ kind, row, onClose, onReceipt }) {
  const adding = kind === "add";
  const { label, consequence, done } = OPERATOR_ACTIONS[kind];
  return (
    <CommandDialog
      command={`operator.${kind === "resend" ? "reset" : kind}`}
      target={row?.id}
      danger={kind === "disable" || kind === "reset" ? "stops-someone" : "normal"}
      title={label}
      fixedReason="other"
      fields={adding ? (
        <>
          <Form.Item label="登录邮箱" name="email" rules={[{ required: true, type: "email", max: 254, transform: address, message: "请输入有效的登录邮箱" }]}>
            <Input autoComplete="off" inputMode="email" />
          </Form.Item>
          <Form.Item label="姓名" name="name" rules={[{ required: true, whitespace: true, max: 64, message: "请输入姓名，最多 64 个字符" }]}>
            <Input autoComplete="off" maxLength={64} />
          </Form.Item>
        </>
      ) : null}
      toInput={v => adding ? { email: address(v.email), name: v.name.trim() } : kind === "resend" ? { operatorId: row.id, pending: true } : { operatorId: row.id }}
      preview={v => (
        <Space orientation="vertical" size={4} style={{ overflowWrap: "anywhere", maxWidth: "100%" }}>
          {adding ? <span>请核对收件邮箱</span> : <span>{row.name}</span>}
          <Typography.Text strong>{adding ? address(v.email) : row.email}</Typography.Text>
        </Space>
      )}
      consequence={consequence}
      submitText={() => label}
      receiptLine={({ receipt }) => `${receipt.result.unchanged ? "状态没有变化" : done} · ${operationShort(receipt.operationId)}`}
      onClose={onClose}
      onReceipt={onReceipt}
    />
  );
}
