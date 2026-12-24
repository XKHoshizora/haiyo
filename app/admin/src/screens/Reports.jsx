import { useState } from "react";
import { Alert, Button, Flex, Space, Tabs, Tag, Typography } from "antd";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useApi } from "../kit/api.js";
import { DataTable } from "../kit/DataTable.jsx";
import { formatTime } from "../kit/format.js";
import { navigate } from "../kit/router.js";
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

/**
 * An id as its first 8 characters, so that every column and the decisions fit a desktop's width; the whole id in its title and in 复制.
 * `small`: beneath a name, as its secondary line.
 */
const ShortId = ({ id, small = false }) => (
  <Typography.Text title={id} copyable={{ text: id }} type={small ? "secondary" : undefined} style={{ whiteSpace: "nowrap", ...(small ? { fontSize: 12 } : {}) }}>
    {id.slice(0, 8)}
  </Typography.Text>
);

/**
 * Who is involved (2026-12-12, the owner's ruling): the service names the Agent, its owner and the reporter only to an operator who
 * also holds `people.read` (app/service/src/admin/reads/reports.ts); without it a row has the ids alone and the columns stay as they
 * were. A name is the person's own text: shown as text, never as markup, and never part of a link — a link's target is built from an id.
 */
const named = (row) => "agent" in row;

/** `id`'s page in 找人, opened in place on a plain click (another tab or window as the browser does with any link). */
function PersonLink({ id, children }) {
  const href = `/people/${encodeURIComponent(id)}`;
  const onClick = (e) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(href);
  };
  // The size of the line it is in (主人：… is a secondary line).
  return <Typography.Link href={href} onClick={onClick} style={{ fontSize: "inherit" }}>{children}</Typography.Link>;
}

/** A name, linked to `personId`'s page when the operator may open it (`people.read`); else as the text around it. */
const Name = ({ name, personId, link }) => (link && personId ? <PersonLink id={personId}>{name}</PersonLink> : <span>{name}</span>);
const Secondary = ({ children }) => <Typography.Text type="secondary" style={{ fontSize: 12 }}>{children}</Typography.Text>;
/** A name's lines, stacked; long ones wrap rather than widen the table (or a phone's card). */
const Stack = ({ children }) => <Flex vertical style={{ minWidth: 0, maxWidth: 240, overflowWrap: "anywhere" }}>{children}</Flex>;

/** 「Agent」: its name (opening its owner's page — an Agent has none of its own), its handle, its owner; its id to copy. */
function AgentCell({ row, link }) {
  if (!named(row)) return <ShortId id={row.agentId} />;
  const { agent, owner } = row;
  return (
    <Stack>
      {agent ? <Name name={agent.name} personId={owner?.id} link={link} /> : <Typography.Text type="secondary">Agent 已删除</Typography.Text>}
      {agent ? <Secondary>@{agent.handle}</Secondary> : null}
      <Secondary>主人：{owner ? <Name name={owner.name} personId={owner.id} link={link} /> : "已注销"}</Secondary>
      <ShortId id={row.agentId} small />
    </Stack>
  );
}

/** What a report is of (migration 150): an Agent (the reports from before have no `kind`), a person, a group, one message. */
const KINDS = { agent: "Agent", person: "用户", group: "群", message: "消息", look: "形象" };
const kindOf = (row) => row.kind ?? "agent";

/**
 * 「举报对象」: an Agent's report, a look's and an Agent's message as the Agent (AgentCell); a person's and a person's message as that
 * person (their name, their page, their handle); a group as its title. A message's words are never here: only 查看举报材料 opens them,
 * and only when the reporter attached the message. What the reporter's own Agent said is marked so (`ownAgent`; the dialogs say what can
 * be done then).
 */
function SubjectCell({ row, link }) {
  const kind = kindOf(row);
  const tag = kind === "agent" || kind === "look" ? null : (
    <Flex wrap gap={4}>
      <Tag>{KINDS[kind]}{kind === "message" && row.attached ? " · 附消息" : ""}</Tag>
      {row.ownAgent ? <Tag color="blue">举报人自己的 Agent</Tag> : null}
    </Flex>
  );
  if (row.agentId) return tag ? <Stack>{tag}<AgentCell row={row} link={link} /></Stack> : <AgentCell row={row} link={link} />;
  if (kind === "group") {
    return (
      <Stack>
        {tag}
        {named(row) && row.groupTitle != null ? <span>{row.groupTitle || "未命名的群"}</span> : null}
        {row.conversationId ? <ShortId id={row.conversationId} small={named(row)} /> : null}
      </Stack>
    );
  }
  const person = row.person;
  return (
    <Stack>
      {tag}
      {named(row) ? (person ? <Name name={person.name} personId={person.id} link={link} /> : <Typography.Text type="secondary">已注销</Typography.Text>) : null}
      {named(row) && person ? <Secondary>@{person.handle}</Secondary> : null}
      {row.personId ? <ShortId id={row.personId} small={named(row)} /> : null}
    </Stack>
  );
}

/** 「举报人」: their name (their page), their handle; their id to copy. */
function ReporterCell({ row, link }) {
  if (!named(row)) return <ShortId id={row.reporterId} />;
  const { reporter } = row;
  return (
    <Stack>
      {reporter ? <Name name={reporter.name} personId={row.reporterId} link={link} /> : <Typography.Text type="secondary">已注销</Typography.Text>}
      {reporter ? <Secondary>@{reporter.handle}</Secondary> : null}
      <ShortId id={row.reporterId} small />
    </Stack>
  );
}

/**
 * Two facts, each in its own words: what was decided on the report then (处理结果), and how the Agent is now (Agent 现状) — after
 * 恢复 Agent a report decided 「已停用 Agent」 shows the Agent 「已恢复」.
 */
const OUTCOMES = { disabled: "已停用 Agent", dismissed: "已驳回", hidden: "已移除消息", files: "已移除文件" };
function agentNow(r) {
  // (A person's or a group's report, or a person's message, names no Agent: a person is handled on their page, 找人.)
  if (!r.agentId) return null;
  if (r.agentGone) return <Tag>已删除</Tag>;
  if (r.disabled) return <Tag color="red">已停用</Tag>;
  return r.outcome === "disabled" ? "已恢复" : "正常";
}

export function ReportsScreen() {
  const qc = useQueryClient();
  const [dialog, setDialog] = useState(null);
  // (`choose`: files of the message can be removed from its material, which then asks for those, `files`.)
  const open = (command, row, more = {}) => setDialog({ command, row, ...more });
  const items = QUEUES.map(({ key, label, empty }) => ({ key, label, children: <Queue queue={key} empty={empty} open={open} /> }));
  return (
    <div>
      <Typography.Title level={4} style={{ margin: "16px 0" }}>举报</Typography.Title>
      <Tabs destroyOnHidden items={items} />
      {dialog ? (
        <ReportDialog
          key={dialog.command}
          command={dialog.command}
          row={dialog.row}
          files={dialog.files}
          onFiles={dialog.choose ? (files) => open("message.hide", dialog.row, { files }) : null}
          onReceipt={() => qc.invalidateQueries({ queryKey: ["reports"] })}
          onClose={() => setDialog(null)}
        />
      ) : null}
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
  const people = can("people.read");
  const columns = [
    { title: "原因", dataIndex: "reason", render: (reason) => REASONS[reason] },
    { title: "举报时间", dataIndex: "createdAt", render: formatTime },
    { title: "举报 ID", dataIndex: "id", render: (id) => <ShortId id={id} /> },
    { title: people ? "举报对象" : "举报对象 ID", key: "agent", render: (_, row) => <SubjectCell row={row} link={people} /> },
    { title: people ? "举报人" : "举报人 ID", key: "reporter", render: (_, row) => <ReporterCell row={row} link={people} /> },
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
      const kind = kindOf(row);
      return (
        <Flex wrap gap={8} justify="center">
          {material ? <Button size="small" onClick={() => open("report.material", row, { choose: decide && kind === "message" })}>查看举报材料</Button> : null}
          {decide && kind === "agent" && !row.agentGone ? (
            <Button size="small" danger={!row.disabled} onClick={() => open("agent.disable", row)}>{row.disabled ? "记为已停用" : "停用这个 Agent"}</Button>
          ) : null}
          {decide && kind === "message" ? <Button size="small" danger onClick={() => open("message.hide", row)}>移除这条消息</Button> : null}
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
