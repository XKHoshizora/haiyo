import { useRef, useState } from "react";
import { Alert, Button, Descriptions, Modal, Result, Space, Spin, Tabs, Tag, Typography } from "antd";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useApi } from "../kit/api.js";
import { reasonLabel } from "../kit/copy.js";
import { DataTable } from "../kit/DataTable.jsx";
import { commandLabel, formatDay, formatTime, ledgerLabel, outcomeLabel, promiseLabel } from "../kit/format.js";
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
  // The first read is the opening the service records; what the page then reads again by itself (after a command) says it is no new one.
  const opened = useRef(null);
  const summary = useQuery({
    queryKey: ["person", id, "summary"],
    queryFn: async () => {
      const p = await api.get(`/api/admin/people/${id}`, { background: opened.current === id });
      opened.current = id;
      return p;
    },
  });
  const refresh = () => qc.invalidateQueries({ queryKey: ["person", id] });
  const close = () => setDialog(null);

  if (summary.isPending) return <Spin style={{ display: "block", marginTop: 64 }} />;
  if (summary.isError && !summary.data) {
    const missing = summary.error?.code === "not_found";
    return <Result status={missing ? "404" : "warning"} title={missing ? "没有这个人" : summary.error?.line} extra={<Button onClick={() => navigate("/people")}>返回找人</Button>} />;
  }
  const p = summary.data;
  // Only a grant is refused on a disabled account. The service still allows a correction (take-back or reversal).
  const mayGrant = can("points.grant") && p.grantLeft !== null && !p.ownAccount && !p.disabled && !p.deletion;
  // No daily number was ever set for the role: every grant would be refused, so the page says what sets it instead of offering one.
  const canGrant = mayGrant && !p.grantBlocked;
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
        {/* The person's own request to delete the account (their 14 days): shown, never changed here. */}
        {p.deletion ? <Tag color="orange">注销中</Tag> : null}
        {p.ownAccount ? <Tag color="blue">我的个人账号</Tag> : null}
        {canGrant ? <Button type="primary" onClick={() => setDialog({ kind: "grant" })}>发放点数</Button> : null}
        {can("points.takeBack") ? <Button onClick={() => setDialog({ kind: "takeBack" })}>收回点数</Button> : null}
        {can("people.disable") ? (
          <Button danger={!p.disabled} onClick={() => setDialog({ kind: "account", restore: p.disabled })}>{p.disabled ? "恢复账号" : "停用账号"}</Button>
        ) : null}
      </Space>
      {mayGrant && p.grantBlocked ? <Typography.Paragraph type="secondary" style={{ overflowWrap: "anywhere" }}>{p.grantBlocked}</Typography.Paragraph> : null}
      <Descriptions bordered size="small" column={{ xs: 1, md: 2 }} styles={{ content: { overflowWrap: "anywhere", minWidth: 0 } }}>
        <Descriptions.Item label="名字">{p.displayName}</Descriptions.Item>
        <Descriptions.Item label="邮箱">
          {p.email} {p.emailVerified ? <Tag color="green">已验证</Tag> : <Tag>未验证</Tag>}
        </Descriptions.Item>
        {p.disabled ? <Descriptions.Item label="停用通知邮件">{disableMailLabel(p.disableMail)}</Descriptions.Item> : null}
        {p.deletion ? (
          <Descriptions.Item label="注销">
            {formatDay(p.deletion.requestedAt)} 申请，{formatDay(p.deletion.finalAt)} 彻底删除。本人在这之前登录会取消；这里不能更改。
          </Descriptions.Item>
        ) : null}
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
      {query.data?.days.length ? <ReplyLines id={id} /> : null}
    </>
  );
}

/** Keep the daily totals as they are. Several replies can settle in the same minute, so the line also says which run it is. */
function ReplyLines({ id }) {
  const query = usePages(id, "usage/runs");
  const [run, setRun] = useState(null);
  const columns = [
    { title: "结算时间", dataIndex: "at", render: formatTime },
    { title: "回复编号", dataIndex: "id" },
    { title: "", key: "open", render: (_, row) => <Button size="small" onClick={() => setRun(row.id)}>查看记录</Button> },
  ];
  return (
    <>
      <Typography.Title level={5} style={{ marginTop: 24 }}>模型回复</Typography.Title>
      <Paged query={query} columns={columns} empty="最近 30 天没有模型回复" />
      {run ? <ReplyRecord person={id} run={run} onClose={() => setRun(null)} /> : null}
    </>
  );
}

const WINDOW = { site: "站点设置", saved: "保存的设置", catalogue: "模型目录", default: "默认值" };
const LEVEL = { none: "关闭", low: "低", medium: "中", high: "高", xhigh: "很高", max: "最高" };
const DRAWING = {
  unavailable: "未提供画图工具",
  removed_for_room: "空间不足，已移除画图工具",
  offered: "已提供画图工具",
  omitted_by_gateway: "网关没有发送画图工具",
  invoked: "已调用画图工具",
  unknown: "不确定是否提供了画图工具",
};
const FINAL = { spend: "达到费用上限", rounds: "达到轮数上限", repeat: "重复调用工具", malformed: "工具请求格式有误", room: "剩余空间不足" };

/** The record can arrive after the reply or go away while the page is open. Read it on demand each time. */
function ReplyRecord({ person, run, onClose }) {
  const api = useApi();
  const query = useQuery({ queryKey: ["person", person, "reply", run], queryFn: () => api.get(`/api/admin/runs/${run}/diagnostics`), gcTime: 0 });
  const record = query.data?.diagnostics;
  return (
    <Modal open title="这次回复看到了什么" onCancel={onClose} footer={null}>
      {query.isPending ? (
        <Spin />
      ) : query.isError ? (
        <Alert type="error" showIcon title={query.error.line} />
      ) : record ? (
        <RecordTable record={record} />
      ) : (
        <Alert type="info" showIcon title="没有这次回复的记录" />
      )}
    </Modal>
  );
}

const GIST = { made: "已整理", no_allowance: "记忆额度不足", busy: "忙碌", failed: "整理失败", timeout: "整理超时" };

function RecordTable({ record: r }) {
  const yes = (value) => value ? "是" : "否";
  const number = (value) => value.toLocaleString("zh-CN");
  // A null reason alone is quite ordinary on a reply that ran. The entry count tells us whether the
  // first call opened at all, even when there was no history to show and that count is zero.
  const opened = r.shown_entries !== null;
  const promise = promiseLabel(r);
  // Silence is not a zero: a vendor that reports nothing may still have read from a cache.
  const cached = (value) => !opened ? "未发出" : value === null ? "供应商没有报告" : number(value);
  const rows = [
    ["上下文总容量", number(r.window_tokens)],
    ["容量依据", WINDOW[r.window_basis]],
    ...(r.version >= 2 ? [["缩小上下文后重试", yes(r.window_retry)]] : []),
    ...(r.version >= 3 ? [["保留了最近的对话", yes(r.floor_kept)]] : []),
    ["输出上限", number(r.output_cap)],
    ["为思考增加的额度", number(r.thinking_allowance)],
    ["设定的思考强度", LEVEL[r.reasoning_asked]],
    // (A record from before version nine has no `reasoning_left_out`: what it says was sent stands.)
    ["实际思考强度", !opened ? "未发出" : r.reasoning_left_out === true ? "模型默认（不接受设定的强度）" : LEVEL[r.reasoning_sent]],
    ["系统提示预计占用", number(r.system_tokens)],
    ["对话可用空间", number(r.history_budget)],
    ["为工具预留的空间", number(r.tool_reservation)],
    ["首次展示的对话条数", !opened ? "未发出" : number(r.shown_entries)],
    // (Counted no further than a thousand beyond what was read, agents/context.ts `COUNTED_LEFT_OUT`: from there on it says at least.)
    ["待总结的消息数", r.summary_backlog >= 1000 ? `至少 ${number(r.summary_backlog)}` : number(r.summary_backlog)],
    ...(r.version >= 4 ? [["整理前面的对话", GIST[r.gist_outcome] ?? "未尝试"]] : []),
    ["带上了之前的总结", yes(r.summary_carried)],
    ["首次提供的工具数", !opened ? "未发出" : number(r.tools_offered)],
    ["因空间不足移除了全部工具", yes(r.tools_removed_for_room)],
    ["画图", !opened ? "未发出" : DRAWING[r.drawing]],
    ["调用工具的轮数", !opened ? "未发出" : number(r.tool_rounds)],
    ...(promise === null ? [] : [["承诺后未调用工具", promise]]),
    ["强制结束工具调用的原因", !opened ? "未发出" : r.forced_final === null ? "没有强制结束" : FINAL[r.forced_final]],
    ["被拒绝后改为不用工具重试", !opened ? "未发出" : yes(r.plain_fallback)],
    ...(r.version >= 9 ? [["从缓存读取的输入", cached(r.cache_read_tokens)], ["写入缓存的输入", cached(r.cache_write_tokens)]] : []),
  ];
  return (
    <>
      <Typography.Paragraph type="secondary">容量和额度按 token 计算。系统提示、对话和工具占用的空间为估算值。</Typography.Paragraph>
      <Descriptions bordered column={1} size="small" items={rows.map(([label, children]) => ({ key: label, label, children }))} />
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
