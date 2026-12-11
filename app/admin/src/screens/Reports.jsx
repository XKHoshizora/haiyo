import { useState } from "react";
import { Alert, Button, Flex, Space, Tabs, Tag, Typography } from "antd";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useApi } from "../kit/api.js";
import { DataTable } from "../kit/DataTable.jsx";
import { formatTime } from "../kit/format.js";
import { useCan } from "../kit/session.js";
import { ReportDialog } from "./ReportDialog.jsx";

/**
 * 举报 (§1.2, §2f, §3 B). The waiting Agent reports, the decisions (a way back to a disabled Agent even after leaving the
 * page), and the waiting look reports. A look report has a revision of its own; neither Agent decision could close one.
 * Only the current tab reads. Keep the dialog above the rows: the row just handled disappears as the receipt comes in.
 */
const QUEUES = [
  { key: "open", label: "待处理", empty: "没有待处理的举报" },
  { key: "handled", label: "已处理", empty: "还没有处理过的举报" },
  { key: "looks", label: "形象举报", empty: "没有待处理的形象举报" },
];

// The words the reporter chose among (app/web/src/pages/ReportModal.jsx). A look report has no reason field.
const REASONS = { spam: "垃圾信息或广告", harassment: "骚扰", privacy: "泄露隐私", other: "其他", look: "形象图片" };

export function ReportsScreen() {
  const qc = useQueryClient();
  const [dialog, setDialog] = useState(null);
  const open = (command, row) => setDialog({ command, row });
  const items = QUEUES.map(({ key, label, empty }) => ({ key, label, children: <Queue queue={key} empty={empty} open={open} /> }));
  return (
    <div>
      <Typography.Title level={4} style={{ margin: "16px 0" }}>举报</Typography.Title>
      <Tabs destroyOnHidden items={items} />
      {dialog ? <ReportDialog {...dialog} onReceipt={() => qc.invalidateQueries({ queryKey: ["reports"] })} onClose={() => setDialog(null)} /> : null}
    </div>
  );
}

function Queue({ queue, empty, open }) {
  const api = useApi();
  const can = useCan();
  const query = useInfiniteQuery({
    queryKey: ["reports", queue],
    queryFn: ({ pageParam }) => api.get(`/api/admin/reports?queue=${queue}${pageParam ? `&after=${encodeURIComponent(pageParam)}` : ""}`),
    initialPageParam: null,
    getNextPageParam: (last) => last.next ?? undefined,
  });
  const columns = [
    { title: "原因", dataIndex: "reason", render: (reason) => REASONS[reason] },
    { title: "举报时间", dataIndex: "createdAt", render: formatTime },
    { title: "举报 ID", dataIndex: "id" },
    { title: "Agent ID", dataIndex: "agentId" },
    { title: "举报人 ID", dataIndex: "reporterId" },
  ];
  if (queue === "handled") columns.push({ title: "处理结果", dataIndex: "outcome", render: (v) => v === "disabled" ? "按停用处理" : "已驳回" });
  const material = can("reports.material");
  const moderate = can("agents.moderate") && queue !== "looks";
  if (moderate) columns.push({
    title: "Agent 现状",
    key: "state",
    render: (_, r) => r.agentGone ? <Tag>已删除</Tag> : r.disabled ? <Tag color="red">已停用</Tag> : "未停用",
  });
  if (material || moderate) columns.push({
    title: "",
    key: "act",
    render: (_, row) => {
      const decide = moderate && queue === "open";
      const restore = moderate && row.disabled && !row.agentGone;
      if (!material && !decide && !restore) return null;
      return (
        <Flex wrap gap={8} justify="center">
          {material ? <Button size="small" onClick={() => open("report.material", row)}>查看举报材料</Button> : null}
          {decide && !row.agentGone ? (
            <Button size="small" danger onClick={() => open("agent.disable", row)}>{row.disabled ? "按停用处理" : "停用这个 Agent"}</Button>
          ) : null}
          {restore ? <Button size="small" onClick={() => open("agent.enable", row)}>恢复 Agent</Button> : null}
          {decide ? <Button size="small" onClick={() => open("report.dismiss", row)}>驳回举报</Button> : null}
        </Flex>
      );
    },
  });

  return (
    <>
      <Space wrap style={{ marginBottom: 12 }}>
        <Button size="small" aria-label="刷新" disabled={query.isFetching} onClick={() => query.refetch()}>刷新</Button>
        <Typography.Text type="secondary">{queue === "handled" ? "最近处理的在前" : "最早收到的在前"}</Typography.Text>
      </Space>
      {query.isError ? <Alert type="error" showIcon title={query.error.line} /> : (
        <DataTable rowKey="id" size="small" columns={columns} dataSource={query.data?.pages.flatMap((p) => p.rows) ?? []} loading={query.isPending} pagination={false} locale={{ emptyText: empty }} />
      )}
      {query.hasNextPage && !query.isError ? <Button style={{ marginTop: 12 }} loading={query.isFetchingNextPage} onClick={() => query.fetchNextPage()}>加载更多</Button> : null}
    </>
  );
}
