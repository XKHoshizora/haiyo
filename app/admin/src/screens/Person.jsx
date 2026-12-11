import { useState } from "react";
import { Alert, Button, Descriptions, Result, Space, Spin, Tabs, Tag, Typography } from "antd";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useApi } from "../kit/api.js";
import { reasonLabel } from "../kit/copy.js";
import { DataTable } from "../kit/DataTable.jsx";
import { commandLabel, formatDay, formatTime, ledgerLabel, outcomeLabel } from "../kit/format.js";
import { navigate } from "../kit/router.js";
import { signed } from "../kit/points.js";
import { useCan } from "../kit/session.js";
import { AccountDialog, disableMailLabel, disableResult } from "./AccountDialog.jsx";
import { GrantDialog, LinkAccountDialog, ReverseDialog, TakeBackDialog } from "./PointsDialogs.jsx";

/**
 * The person page (§3 B's wireframe; app/service/src/admin/reads/routes.ts): the summary (opening it is recorded by the service with
 * the person's id), and three tabs — 点数流水 (by pages, newest first, with 撤销这笔 where the service says an entry may be reversed),
 * 用量 (the last 30 accounting days) and 操作记录 (only with `audit.read`). The money commands open their dialogs; a receipt refreshes
 * the summary and the tabs.
 */
export function PersonScreen({ id }) {
  const api = useApi();
  const can = useCan();
  const qc = useQueryClient();
  const [dialog, setDialog] = useState(null);
  const summary = useQuery({ queryKey: ["person", id, "summary"], queryFn: () => api.get(`/api/admin/people/${id}`) });
  const refresh = () => qc.invalidateQueries({ queryKey: ["person", id] });
  const close = () => setDialog(null);

  if (summary.isPending) return <Spin style={{ display: "block", marginTop: 64 }} />;
  if (summary.isError && !summary.data) {
    const missing = summary.error?.code === "not_found";
    return <Result status={missing ? "404" : "warning"} title={missing ? "没有这个人" : summary.error?.line} extra={<Button onClick={() => navigate("/people")}>返回找人</Button>} />;
  }
  const p = summary.data;
  // Only a grant is refused on a disabled account. The service still allows a correction (take-back or reversal).
  const canGrant = can("points.grant") && p.grantLeft !== null && !p.ownAccount && !p.disabled;
  const tabs = [
    { key: "ledger", label: "点数流水", children: <LedgerTab id={id} canReverse={can("points.reverse")} onReverse={(entry) => setDialog({ kind: "reverse", entry })} /> },
    { key: "usage", label: "用量", children: <UsageTab id={id} /> },
    ...(can("audit.read") ? [{ key: "audit", label: "操作记录", children: <AuditTab id={id} /> }] : []),
  ];

  return (
    <div>
      {summary.isError ? <Alert type="error" showIcon title={summary.error.line} action={<Button onClick={refresh}>刷新</Button>} /> : null}
      <Space style={{ margin: "16px 0" }} wrap>
        <Button type="link" onClick={() => navigate("/people")} style={{ paddingLeft: 0 }}>找人</Button>
        <Typography.Text type="secondary">›</Typography.Text>
        <Typography.Title level={4} style={{ margin: 0 }}>@{p.handle}</Typography.Title>
        {p.disabled ? <Tag color="red">已停用</Tag> : null}
        {p.ownAccount ? <Tag color="blue">我的个人账号</Tag> : null}
        {canGrant ? <Button type="primary" onClick={() => setDialog({ kind: "grant" })}>发放点数</Button> : null}
        {can("points.takeBack") ? <Button onClick={() => setDialog({ kind: "takeBack" })}>收回点数</Button> : null}
        {can("people.disable") ? (
          <Button danger={!p.disabled} onClick={() => setDialog({ kind: "account", restore: p.disabled })}>{p.disabled ? "恢复账号" : "停用账号"}</Button>
        ) : null}
      </Space>
      <Descriptions bordered size="small" column={{ xs: 1, md: 2 }} styles={{ content: { overflowWrap: "anywhere", minWidth: 0 } }}>
        <Descriptions.Item label="名字">{p.displayName}</Descriptions.Item>
        <Descriptions.Item label="邮箱">
          {p.email} {p.emailVerified ? <Tag color="green">已验证</Tag> : <Tag>未验证</Tag>}
        </Descriptions.Item>
        {p.disabled ? <Descriptions.Item label="停用通知邮件">{disableMailLabel(p.disableMail)}</Descriptions.Item> : null}
        <Descriptions.Item label="加入">{formatDay(p.joinedAt)}</Descriptions.Item>
        <Descriptions.Item label="邀请码">{p.invite ?? "无"}</Descriptions.Item>
        <Descriptions.Item label="等级">{p.tier}</Descriptions.Item>
        <Descriptions.Item label="Agents">{p.agents}</Descriptions.Item>
        <Descriptions.Item label="余额">
          {p.balance} 点（可动用 {p.unreserved} 点，{p.held} 点被正在进行的回复占用）
        </Descriptions.Item>
        <Descriptions.Item label="今天免费额度">
          已用 {p.free.used} / {p.free.allowance}
        </Descriptions.Item>
      </Descriptions>
      {can("points.grant") && !p.ownAccount ? (
        <Button type="link" size="small" style={{ paddingLeft: 0, marginTop: 8 }} onClick={() => setDialog({ kind: "link" })}>这是我自己的账号？关联为我的个人账号</Button>
      ) : null}
      <Tabs style={{ marginTop: 16 }} items={tabs} destroyOnHidden />

      {/* The decision stays the one that was opened while its receipt refreshes the page to the opposite state. */}
      {dialog?.kind === "account" ? <AccountDialog person={p} restore={dialog.restore} onReceipt={refresh} onClose={close} /> : null}
      {dialog?.kind === "grant" ? <GrantDialog person={p} onReceipt={refresh} onClose={close} /> : null}
      {dialog?.kind === "takeBack" ? <TakeBackDialog person={p} onReceipt={refresh} onClose={close} /> : null}
      {dialog?.kind === "reverse" ? <ReverseDialog person={p} entry={dialog.entry} onReceipt={refresh} onClose={close} /> : null}
      {dialog?.kind === "link" ? <LinkAccountDialog person={p} onClose={close} /> : null}
    </div>
  );
}

/** A tab read by pages (`next`: the cursor of the older page), newest first. */
function usePages(id, tab) {
  const api = useApi();
  return useInfiniteQuery({
    queryKey: ["person", id, tab],
    queryFn: ({ pageParam }) => api.get(`/api/admin/people/${id}/${tab}${pageParam ? `?before=${encodeURIComponent(pageParam)}` : ""}`),
    initialPageParam: null,
    getNextPageParam: (last) => last.next ?? undefined,
  });
}

function Paged({ query, columns, empty }) {
  if (query.isError) return <Alert type="error" showIcon title={query.error?.line} />;
  const rows = query.data?.pages.flatMap((page) => page.rows) ?? [];
  return (
    <>
      <DataTable rowKey="id" size="small" loading={query.isPending} columns={columns} dataSource={rows} pagination={false} locale={{ emptyText: empty }} />
      {query.hasNextPage ? (
        <Button style={{ marginTop: 12 }} loading={query.isFetchingNextPage} onClick={() => query.fetchNextPage()}>加载更早的</Button>
      ) : null}
    </>
  );
}

function LedgerTab({ id, canReverse, onReverse }) {
  const query = usePages(id, "ledger");
  const columns = [
    { title: "时间", dataIndex: "at", render: formatTime },
    { title: "点数", dataIndex: "points", render: (v) => <Typography.Text type={String(v).startsWith("-") ? "danger" : "success"}>{signed(v)}</Typography.Text> },
    { title: "类型", dataIndex: "reason", render: ledgerLabel },
    { title: "原因", dataIndex: "reasonCategory", render: (v) => (v ? reasonLabel(v) : "") },
    { title: "工单号", dataIndex: "caseRef", render: (v) => v ?? "" },
    { title: "操作人", dataIndex: "operator", render: (v) => v ?? "" },
    {
      title: "",
      key: "act",
      render: (_, row) =>
        row.reversedBy ? (
          <Tag>已撤销</Tag>
        ) : row.reverses ? (
          <Typography.Text type="secondary">撤销了第 {row.reverses} 笔</Typography.Text>
        ) : row.reversible && canReverse ? (
          <Button size="small" onClick={() => onReverse(row)}>撤销这笔</Button>
        ) : null,
    },
  ];
  return <Paged query={query} columns={columns} empty="还没有点数流水" />;
}

function UsageTab({ id }) {
  const api = useApi();
  const query = useQuery({ queryKey: ["person", id, "usage"], queryFn: () => api.get(`/api/admin/people/${id}/usage`) });
  if (query.isError) return <Alert type="error" showIcon title={query.error?.line} />;
  const columns = [
    { title: "日期", dataIndex: "day" },
    { title: "次数", dataIndex: "runs" },
    { title: "失败", dataIndex: "failed" },
    { title: "免费额度", dataIndex: "free" },
    { title: "余额", dataIndex: "balance" },
    { title: "站点承担", dataIndex: "forgiven" },
    { title: "记忆", dataIndex: "memory" },
  ];
  return (
    <>
      <Typography.Paragraph type="secondary">最近 30 天，按记账日；没有用量的日子不列出。单位：点。</Typography.Paragraph>
      <DataTable rowKey="day" size="small" loading={query.isPending} columns={columns} dataSource={query.data?.days ?? []} pagination={false} locale={{ emptyText: "最近 30 天没有用量" }} />
    </>
  );
}

function AuditTab({ id }) {
  const query = usePages(id, "audit");
  const columns = [
    { title: "时间", dataIndex: "at", render: formatTime },
    { title: "操作", dataIndex: "command", render: commandLabel },
    {
      title: "结果",
      dataIndex: "outcome",
      render: (outcome, row) => {
        if (outcome === "ok" && row.command === "person.disable") return disableResult(row.fields);
        if (outcome === "ok" && row.command === "person.restore") return row.fields.wasDisabled ? "已恢复" : "账号原本就未停用";
        return outcomeLabel(outcome);
      },
    },
    { title: "操作人", dataIndex: "operator", render: (v) => v ?? "维护命令" },
    { title: "原因", dataIndex: "reasonCategory", render: (v) => (v ? reasonLabel(v) : "") },
    { title: "工单号", dataIndex: "caseRef", render: (v) => v ?? "" },
  ];
  return <Paged query={query} columns={columns} empty="还没有操作记录" />;
}
