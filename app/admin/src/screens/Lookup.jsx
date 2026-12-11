import { useState } from "react";
import { Alert, Button, Form, Input, Select, Tag, Typography } from "antd";
import { useApi } from "../kit/api.js";
import { DataTable } from "../kit/DataTable.jsx";
import { navigate } from "../kit/router.js";

/**
 * 找人 (§1.2 "People and accounts", §2h): an exact lookup by ONE of e-mail, handle or id (`GET /api/admin/people`), people only. What
 * was typed stays in this screen's memory: never in the address bar, never in storage (§2b). The service records the lookup with its
 * result count alone.
 */

const BY = [
  { value: "email", label: "邮箱" },
  { value: "handle", label: "用户名" },
  { value: "id", label: "ID" },
];
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export function LookupScreen() {
  const api = useApi();
  const [found, setFound] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  const onFinish = async ({ by, value }) => {
    setError(null);
    setFound(null);
    const v = value.trim();
    if (by === "id" && !UUID.test(v)) {
      setError("ID 的格式不对，请检查后再试");
      return;
    }
    setBusy(true);
    try {
      const r = await api.get(`/api/admin/people?${new URLSearchParams({ [by]: by === "handle" ? v.replace(/^@/, "") : v })}`);
      setFound(r.people);
    } catch (err) {
      setError(err?.line ?? String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <Typography.Title level={4} style={{ margin: "16px 0" }}>找人</Typography.Title>
      {/* (An inline form wraps on a phone: `rowGap` keeps its rows apart as `margin` keeps its items apart side by side.) */}
      <Form layout="inline" onFinish={onFinish} initialValues={{ by: "email" }} disabled={busy} style={{ rowGap: 8 }}>
        <Form.Item name="by">
          <Select options={BY} style={{ width: 100 }} aria-label="按什么找" />
        </Form.Item>
        <Form.Item name="value" rules={[{ required: true, whitespace: true, message: "请输入要找的内容" }]}>
          <Input placeholder="完整的邮箱、用户名或 ID" style={{ width: 320 }} autoComplete="off" />
        </Form.Item>
        <Form.Item>
          <Button type="primary" htmlType="submit" loading={busy}>查找</Button>
        </Form.Item>
      </Form>
      <Typography.Paragraph type="secondary" style={{ marginTop: 8 }}>只按完整内容精确查找，不支持模糊搜索。每次查找都会记录（只记录找到几个人）。</Typography.Paragraph>
      {error ? <Alert type="error" showIcon title={error} /> : null}
      {found !== null ? (
        found.length === 0 ? (
          <Alert type="info" showIcon title="没有找到这个人（Agent 不在这里找）" />
        ) : (
          <DataTable
            rowKey="id"
            size="small"
            bordered
            dataSource={found}
            pagination={false}
            columns={[
              { title: "用户名", dataIndex: "handle", render: (h, p) => <Typography.Text strong>@{h} {p.disabled ? <Tag color="red">已停用</Tag> : null}</Typography.Text> },
              { title: "ID", dataIndex: "id", render: (id) => <Typography.Text type="secondary">{id}</Typography.Text> },
              { title: "", key: "open", render: (_, p) => <Button type="link" onClick={() => navigate(`/people/${p.id}`)}>打开</Button> },
            ]}
          />
        )
      ) : null}
    </div>
  );
}
