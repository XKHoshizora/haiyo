import { useState } from "react";
import { Alert, Button, Form, Input, Result, Space, Spin, Table, Tag, Typography } from "antd";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { newOperationId, useApi } from "../kit/api.js";
import { CommandDialog } from "../kit/CommandDialog.jsx";
import { CLEAR_CONSEQUENCE, JUDGE_TEST_COST, SERVICES_LINE, SET_CONSEQUENCE, keyPurpose, keySource, keyTestOutcome, operationShort } from "../kit/copy.js";
import { WIDE, formatTime } from "../kit/format.js";

/**
 * 外部服务 (docs/design/2026-12-09-admin-external-services.md, with its revision 2): the site's keys for outside services, one row per
 * use the configuration makes of a key (`GET /api/admin/secrets`: what for, the name, where it comes from now, the last four characters
 * and the time of a stored one — never a key). 更换 / 填写 (`secret.set`), 清除 (`secret.clear`) — both need a fresh proof — and 测试
 * (`secret.test`, no proof: it stores nothing). The owner's alone (`site.secrets`).
 *
 * A typed key goes to the service once, in `secret.set`'s request: it is in no storage of the browser and not in the proof's binding
 * (kit/CommandDialog.jsx `secretFields`), and the dialog never shows it again.
 */

const SECRETS = ["secrets"];
/** A key as the service takes one (app/service/src/admin/commands/secrets.ts `value`): printable ASCII without spaces, 8 to 1000. */
const KEY_SHAPE = /^[\x21-\x7e]{8,1000}$/;
const SOURCE_COLORS = { table: "green", variable: "blue", none: "default", unreadable: "red" };
const TEST_ALERT = { works: "success", refused: "error", unreachable: "warning", cannot_test: "info", not_set: "info" };

const rowKey = (row) => `${row.purpose}.${row.name}`;

/** Each row's words: what it is for, with the key's name beside it when two rows of the same use must be told apart. */
function labelsOf(rows) {
  const named = (row) => rows.filter((r) => r.purpose === row.purpose).length > 1;
  return {
    named,
    label: (row) => (named(row) ? `${keyPurpose(row.purpose)}（${row.name}）` : keyPurpose(row.purpose)),
    /** The other uses of the same key (one name, two purposes): changed or cleared together. */
    alsoFor: (row) => rows.filter((r) => r.name === row.name && r.purpose !== row.purpose),
  };
}

export function ServicesScreen() {
  const api = useApi();
  const qc = useQueryClient();
  const list = useQuery({ queryKey: SECRETS, queryFn: () => api.get("/api/admin/secrets") });
  // Which dialog is open: {kind: "set" | "clear", row}.
  const [dialog, setDialog] = useState(null);
  // What the last test of each key found, by its name: {running} | {checks} | {line}.
  const [tests, setTests] = useState({});
  const close = () => setDialog(null);

  if (list.isPending) return <Spin style={{ display: "block", marginTop: 64 }} />;
  if (list.isError) return <Result status="warning" title={list.error?.line} extra={<Button onClick={() => list.refetch()}>重试</Button>} />;

  const rows = list.data.secrets;
  const { named, label, alsoFor } = labelsOf(rows);
  const setTest = (name, state) => setTests((t) => ({ ...t, [name]: state }));
  // A key changed: the list is read again, and an earlier test of it no longer says anything.
  const changed = (name) => {
    setTests(({ [name]: _gone, ...rest }) => rest);
    return qc.invalidateQueries({ queryKey: SECRETS });
  };

  async function runTest(name) {
    setTest(name, { running: true });
    try {
      const r = await api.command("secret.test", { operationId: newOperationId(), input: { name }, reasonCategory: "test" });
      setTest(name, { checks: r.receipt.result.checks ?? [] });
    } catch (err) {
      setTest(name, { line: err?.line ?? String(err) });
    }
  }

  const columns = [
    {
      title: "用途",
      key: "purpose",
      render: (_, row) => (
        <Space orientation="vertical" size={0}>
          <span>{keyPurpose(row.purpose)}</span>
          {named(row) ? (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {row.name}
            </Typography.Text>
          ) : null}
        </Space>
      ),
    },
    {
      title: "密钥",
      key: "source",
      render: (_, row) => (
        <Space size={4}>
          <Tag color={SOURCE_COLORS[row.source]}>{keySource(row.source)}</Tag>
          {row.last4 ? <Typography.Text style={{ fontFamily: "monospace" }}>····{row.last4}</Typography.Text> : null}
        </Space>
      ),
    },
    { title: "上次更换", dataIndex: "updatedAt", render: (at) => (at ? formatTime(at) : "—") },
    {
      title: "",
      key: "act",
      render: (_, row) => {
        const hasKey = row.source === "table" || row.source === "variable";
        return (
          <Space size={8}>
            <Button size="small" onClick={() => setDialog({ kind: "set", row })}>{hasKey ? "更换" : "填写"}</Button>
            {hasKey ? (
              <Button size="small" loading={tests[row.name]?.running === true} onClick={() => runTest(row.name)}>测试</Button>
            ) : null}
            {/* Something stored in the back office (a key, or one that no longer opens): clearing it lets the deployment variable answer. */}
            {row.source === "table" || row.source === "unreadable" ? (
              <Button size="small" onClick={() => setDialog({ kind: "clear", row })}>清除</Button>
            ) : null}
          </Space>
        );
      },
    },
  ];

  // The tests' outcomes, under the table, in the list's order: one line per use of the tested key.
  const tested = [...new Set(rows.map((r) => r.name))].filter((name) => tests[name] && !tests[name].running);
  const outcomes = tested.flatMap((name) => {
    const t = tests[name];
    if (t.line) return [{ key: name, type: "error", text: `测试${label(rows.find((r) => r.name === name))}没有完成：${t.line}` }];
    return t.checks.map((c) => {
      const row = rows.find((r) => r.name === name && r.purpose === c.purpose) ?? { purpose: c.purpose, name };
      const cost = c.purpose === "judge" && c.outcome !== "not_set" ? JUDGE_TEST_COST : "";
      return { key: `${name}.${c.purpose}`, type: TEST_ALERT[c.outcome] ?? "info", text: `测试${label(row)}：${keyTestOutcome(c.outcome)}`, cost };
    });
  });

  return (
    <div>
      <Space style={{ margin: "16px 0 8px" }} align="center" wrap>
        <Typography.Title level={4} style={{ margin: 0 }}>外部服务</Typography.Title>
      </Space>
      <Typography.Paragraph type="secondary">{SERVICES_LINE}</Typography.Paragraph>
      <Table rowKey={rowKey} scroll={WIDE} columns={columns} dataSource={rows} pagination={false} locale={{ emptyText: "本站的配置里还没有用到外部服务" }} />
      {outcomes.length > 0 ? (
        <div data-testid="test-outcomes" style={{ marginTop: 16 }}>
          <Space orientation="vertical" style={{ width: "100%" }}>
            {outcomes.map((o) => (
              <Alert key={o.key} type={o.type} showIcon title={o.text} description={o.cost || undefined} />
            ))}
          </Space>
        </div>
      ) : null}

      {dialog?.kind === "set" ? <SetKeyDialog row={dialog.row} label={label(dialog.row)} others={alsoFor(dialog.row).map(label)} onReceipt={() => changed(dialog.row.name)} onClose={close} /> : null}
      {dialog?.kind === "clear" ? <ClearKeyDialog row={dialog.row} label={label(dialog.row)} others={alsoFor(dialog.row).map(label)} onReceipt={() => changed(dialog.row.name)} onClose={close} /> : null}
    </div>
  );
}

/** 「这个密钥也用于…」: one key under two uses is changed or cleared for both. */
const sharedLine = (others, verb) => (others.length > 0 ? `这个密钥也用于${others.join("、")}，会一起${verb}。` : "");

/** 更换 / 填写: one hidden field for the key, sent once in `secret.set` and never kept (`secretFields`). */
function SetKeyDialog({ row, label, others, onReceipt, onClose }) {
  const verb = row.source === "table" || row.source === "variable" ? "更换" : "填写";
  return (
    <CommandDialog
      command="secret.set"
      danger="site-key"
      target={row.name}
      title={`${verb}${label}的密钥`}
      fixedReason="other"
      secretFields={["value"]}
      initialValues={{ value: "" }}
      fields={
        <Form.Item
          label="密钥"
          name="value"
          rules={[
            { required: true, whitespace: true, message: "请填写密钥" },
            { validator: (_, v) => (KEY_SHAPE.test(String(v ?? "").trim()) || String(v ?? "").trim() === "" ? Promise.resolve() : Promise.reject(new Error("密钥应为 8 到 1000 个英文字母、数字或符号，中间不能有空格"))) },
          ]}
        >
          <Input.Password autoComplete="off" spellCheck={false} />
        </Form.Item>
      }
      toInput={(v) => {
        const value = String(v.value ?? "").trim();
        return KEY_SHAPE.test(value) ? { name: row.name, value } : null;
      }}
      consequence={`${SET_CONSEQUENCE}${sharedLine(others, verb)}`}
      submitText={() => "保存"}
      receiptLine={(r) => `已换上新密钥${r.receipt.result.last4 ? ` ····${r.receipt.result.last4}` : ""} · ${operationShort(r.receipt.operationId)}`}
      onReceipt={onReceipt}
      onClose={onClose}
    />
  );
}

/** 清除: says what happens, then `secret.clear`; the receipt says what answers now. */
function ClearKeyDialog({ row, label, others, onReceipt, onClose }) {
  return (
    <CommandDialog
      command="secret.clear"
      danger="site-key"
      target={row.name}
      title={`清除${label}的密钥`}
      fixedReason="other"
      toInput={() => ({ name: row.name })}
      consequence={`${CLEAR_CONSEQUENCE}${sharedLine(others, "清除")}`}
      submitText={() => "清除"}
      receiptLine={(r) => `${r.receipt.result.source === "variable" ? "已清除，现在改用部署变量里的密钥" : "已清除，现在没有可用的密钥"} · ${operationShort(r.receipt.operationId)}`}
      onReceipt={onReceipt}
      onClose={onClose}
    />
  );
}
