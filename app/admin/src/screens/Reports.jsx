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

/** How a look report is closed: not here (no Agent decision can close one), by hiding the reported look (src/cli.ts `look:hide`). */
export const LOOKS_HINT = "形象举报在这里只能查看材料。隐藏被举报的形象后，这条举报就会结案（目前在命令行用 look:hide）。";

/** An id as its first 8 characters, so that every column and the decisions fit a desktop's width; the whole id in its title and in 复制. */
const ShortId = ({ id }) => (
  <Typography.Text title={id} copyable={{ text: id }} style={{ whiteSpace: "nowrap" }}>
    {id.slice(0, 8)}
  </Typography.Text>
);

/**
 * Two facts, each in its own words: what was decided on the report then (处理结果), and how the Agent is now (Agent 现状) — after
 * 恢复 Agent a report decided 「已停用 Agent」 shows the Agent 「已恢复」.
 */
const OUTCOMES = { disabled: "已停用 Agent", dismissed: "已驳回" };
function agentNow(r) {
  if (r.agentGone) return <Tag>已删除</Tag>;
  if (r.disabled) return <Tag color="red">已停用</Tag>;
  return r.outcome === "disabled" ? "已恢复" : "正常";
}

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
    { title: "举报 ID", dataIndex: "id", render: (id) => <ShortId id={id} /> },
    { title: "Agent ID", dataIndex: "agentId", render: (id) => <ShortId id={id} /> },
    { title: "举报人 ID", dataIndex: "reporterId", render: (id) => <ShortId id={id} /> },
  ];
  if (queue === "handled") columns.push({ title: "处理结果", dataIndex: "outcome", render: (v) => OUTCOMES[v] ?? "" });
  const material = can("reports.material");
  const moderate = can("agents.moderate") && queue !== "looks";
  if (moderate) columns.push({
    title: "Agent 现状",
    key: "state",
    render: (_, r) => agentNow(r),
  });
  if (material || moderate) columns.push({
    title: "",
    key: "act",
    // Always in view at a desktop's width, however the other columns fare (a phone shows each row as a card: kit/DataTable.jsx).
    fixed: "right",
    render: (_, row) => {
      const decide = moderate && queue === "open";
      const restore = moderate && row.disabled && !row.agentGone;
      if (!material && !decide && !restore) return null;
      return (
        <Flex wrap gap={8} justify="center">
          {material ? <Button size="small" onClick={() => open("report.material", row)}>查看举报材料</Button> : null}
          {decide && !row.agentGone ? (
            <Button size="small" danger={!row.disabled} onClick={() => open("agent.disable", row)}>{row.disabled ? "记为已停用" : "停用这个 Agent"}</Button>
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
      {queue === "looks" ? <Typography.Paragraph type="secondary">{LOOKS_HINT}</Typography.Paragraph> : null}
      {query.isError ? <Alert type="error" showIcon title={query.error.line} /> : (
        <DataTable rowKey="id" size="small" columns={columns} dataSource={query.data?.pages.flatMap((p) => p.rows) ?? []} loading={query.isPending} pagination={false} locale={{ emptyText: empty }} />
      )}
      {query.hasNextPage && !query.isError ? <Button style={{ marginTop: 12 }} loading={query.isFetchingNextPage} onClick={() => query.fetchNextPage()}>加载更多</Button> : null}
    </>
  );
}
