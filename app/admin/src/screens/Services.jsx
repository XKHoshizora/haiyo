import { useRef, useState } from "react";
import { Badge, Button, Form, Input, Result, Space, Spin, Table, Tag, Typography } from "antd";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { newOperationId, useApi } from "../kit/api.js";
import { CommandDialog } from "../kit/CommandDialog.jsx";
import { CLEAR_CONSEQUENCE, JUDGE_TEST_COST, KEY_TEST_UNFINISHED, SERVICES_LINE, SET_CONSEQUENCE, keySource, keyTestOutcome, keyUseLabel, operationShort } from "../kit/copy.js";
import { formatTime } from "../kit/format.js";

/**
 * 外部服务 (docs/design/2026-12-09-admin-external-services.md, with its revision 2): the site's keys for outside services, ONE ROW PER
 * KEY. `GET /api/admin/secrets` answers a row per use of a key (what for, the name, where it comes from now, the last four characters
 * and the time of a stored one — never a key), in the configuration's order; one key often serves several uses (the chat models, a
 * judgement channel and the picture engine on one gateway), so they are grouped by name and the 用途 cell lists each use on its own
 * line. A key is never shown by its variable name (the owner is not an engineer): when one use has several keys, they are told apart by
 * their order (判断模型（主）/（备用）, 聊天模型（1）/（2）); the name is only the row's tooltip.
 *
 * 更换 / 填写 (`secret.set`), 清除 (`secret.clear`) — both need a fresh proof — and 测试 (`secret.test`, no proof: it stores nothing)
 * act on the key, once. A test answers one outcome per use, shown on that use's line as a dot and a few words; it stays until the key is
 * changed or cleared, or the page is left, and a new test of the same key replaces it. The table's columns are fixed, so nothing moves
 * when a button spins or a result appears. The owner's alone (`site.secrets`).
 *
 * A typed key goes to the service once, in `secret.set`'s request: it is in no storage of the browser and not in the proof's binding
 * (kit/CommandDialog.jsx `secretFields`), and the dialog never shows it again.
 */

const SECRETS = ["secrets"];
/** A key as the service takes one (app/service/src/admin/commands/secrets.ts `value`): printable ASCII without spaces, 8 to 1000. */
const KEY_SHAPE = /^[\x21-\x7e]{8,1000}$/;
const SOURCE_COLORS = { table: "green", variable: "blue", none: "default", unreadable: "red" };
const OUTCOME_DOTS = { works: "success", refused: "error", unreachable: "warning", not_set: "default", cannot_test: "default" };
/** Fixed column widths (px): the layout never shifts with a spinner or a result. The table scrolls sideways when narrower (a phone). */
const WIDTHS = { uses: 320, source: 170, updatedAt: 150, act: 200 };
const TABLE_WIDTH = Object.values(WIDTHS).reduce((a, b) => a + b, 0);
/** 测试 keeps one width whether it spins or not. */
const TEST_BUTTON = { width: 72 };
/** The label of a use, so that each line's outcome starts at the same place. */
const USE_LABEL = { display: "inline-block", width: 136, flex: "none" };

/** The GET's rows as one row per key, in the order each key first appears: its uses (each with its label), and its state. */
export function byKey(secrets) {
  const keysOf = {};
  for (const s of secrets) {
    const names = (keysOf[s.purpose] ??= []);
    if (!names.includes(s.name)) names.push(s.name);
  }
  const keys = [];
  for (const s of secrets) {
    let key = keys.find((k) => k.name === s.name);
    if (!key) {
      key = { name: s.name, source: s.source, last4: s.last4, updatedAt: s.updatedAt, uses: [] };
      keys.push(key);
    }
    const names = keysOf[s.purpose];
    key.uses.push({ purpose: s.purpose, label: keyUseLabel(s.purpose, names.indexOf(s.name), names.length) });
  }
  return keys;
}

const usesText = (key) => key.uses.map((u) => u.label).join("、");

/** A use's test outcome: a dot and a few words, or nothing before a test. */
function Outcome({ test, purpose }) {
  if (!test || (!test.checks && !test.line)) return null;
  if (test.line) {
    return (
      <span title={test.line}>
        <Badge status="error" text={KEY_TEST_UNFINISHED} />
      </span>
    );
  }
  const check = test.checks.find((c) => c.purpose === purpose);
  return check ? <Badge status={OUTCOME_DOTS[check.outcome] ?? "default"} text={keyTestOutcome(check.outcome)} /> : null;
}

export function ServicesScreen() {
  const api = useApi();
  const qc = useQueryClient();
  const list = useQuery({ queryKey: SECRETS, queryFn: () => api.get("/api/admin/secrets") });
  // Which dialog is open: {kind: "set" | "clear", key}.
  const [dialog, setDialog] = useState(null);
  // The last test of each key, by its name: {running, checks?, line?} — a running test keeps the last outcome shown until its own arrives.
  const [tests, setTests] = useState({});
  // How many times each key has changed on this page: a test begun before a change does not show its outcome after it.
  const changes = useRef({});
  const close = () => setDialog(null);

  if (list.isPending) return <Spin style={{ display: "block", marginTop: 64 }} />;
  if (list.isError) return <Result status="warning" title={list.error?.line} extra={<Button onClick={() => list.refetch()}>重试</Button>} />;

  const keys = byKey(list.data.secrets);
  const servesJudge = keys.some((k) => k.uses.some((u) => u.purpose === "judge"));
  // A key changed: the list is read again, and an earlier test of it no longer says anything.
  const changed = (name) => {
    changes.current[name] = (changes.current[name] ?? 0) + 1;
    setTests(({ [name]: _gone, ...rest }) => rest);
    return qc.invalidateQueries({ queryKey: SECRETS });
  };

  async function runTest(name) {
    const at = changes.current[name] ?? 0;
    setTests((t) => ({ ...t, [name]: { ...t[name], running: true } }));
    let outcome;
    try {
      const r = await api.command("secret.test", { operationId: newOperationId(), input: { name }, reasonCategory: "test" });
      outcome = { running: false, checks: r.receipt.result.checks ?? [] };
    } catch (err) {
      outcome = { running: false, line: err?.line ?? String(err) };
    }
    if ((changes.current[name] ?? 0) !== at) return;
    setTests((t) => ({ ...t, [name]: outcome }));
  }

  const columns = [
    {
      title: "用途",
      key: "uses",
      width: WIDTHS.uses,
      render: (_, key) => (
        <div>
          {key.uses.map((u) => (
            <div key={u.purpose} data-use={u.purpose} style={{ display: "flex", alignItems: "baseline", gap: 8, whiteSpace: "nowrap" }}>
              <span style={USE_LABEL}>{u.label}</span>
              <Outcome test={tests[key.name]} purpose={u.purpose} />
            </div>
          ))}
        </div>
      ),
    },
    {
      title: "密钥",
      key: "source",
      width: WIDTHS.source,
      render: (_, key) => (
        <Space size={4}>
          <Tag color={SOURCE_COLORS[key.source]}>{keySource(key.source)}</Tag>
          {key.last4 ? <Typography.Text style={{ fontFamily: "monospace" }}>····{key.last4}</Typography.Text> : null}
        </Space>
      ),
    },
    { title: "上次更换", dataIndex: "updatedAt", width: WIDTHS.updatedAt, render: (at) => (at ? formatTime(at) : "—") },
    {
      title: "",
      key: "act",
      width: WIDTHS.act,
      render: (_, key) => {
        const hasKey = key.source === "table" || key.source === "variable";
        return (
          <Space size={8}>
            <Button size="small" onClick={() => setDialog({ kind: "set", key })}>{hasKey ? "更换" : "填写"}</Button>
            {hasKey ? (
              <Button size="small" style={TEST_BUTTON} loading={tests[key.name]?.running === true} onClick={() => runTest(key.name)}>测试</Button>
            ) : null}
            {/* Something stored in the back office (a key, or one that no longer opens): clearing it lets the deployment variable answer. */}
            {key.source === "table" || key.source === "unreadable" ? (
              <Button size="small" onClick={() => setDialog({ kind: "clear", key })}>清除</Button>
            ) : null}
          </Space>
        );
      },
    },
  ];

  return (
    <div>
      <Space style={{ margin: "16px 0 8px" }} align="center" wrap>
        <Typography.Title level={4} style={{ margin: 0 }}>外部服务</Typography.Title>
      </Space>
      <Typography.Paragraph type="secondary" style={{ marginBottom: servesJudge ? 4 : undefined }}>{SERVICES_LINE}</Typography.Paragraph>
      {servesJudge ? (
        <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
          {JUDGE_TEST_COST}
        </Typography.Paragraph>
      ) : null}
      <Table
        rowKey="name"
        tableLayout="fixed"
        scroll={{ x: TABLE_WIDTH }}
        columns={columns}
        dataSource={keys}
        pagination={false}
        // The variable's name, for whoever set up the deployment: a tooltip, never the visible label.
        onRow={(key) => ({ title: key.name })}
        locale={{ emptyText: "本站的配置里还没有用到外部服务" }}
      />

      {dialog?.kind === "set" ? <SetKeyDialog keyRow={dialog.key} onReceipt={() => changed(dialog.key.name)} onClose={close} /> : null}
      {dialog?.kind === "clear" ? <ClearKeyDialog keyRow={dialog.key} onReceipt={() => changed(dialog.key.name)} onClose={close} /> : null}
    </div>
  );
}

/** 更换 / 填写: one hidden field for the key, sent once in `secret.set` and never kept (`secretFields`). Its title names the key's uses. */
function SetKeyDialog({ keyRow, onReceipt, onClose }) {
  const verb = keyRow.source === "table" || keyRow.source === "variable" ? "更换" : "填写";
  return (
    <CommandDialog
      command="secret.set"
      danger="site-key"
      target={keyRow.name}
      title={`${verb}密钥：${usesText(keyRow)}`}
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
        return KEY_SHAPE.test(value) ? { name: keyRow.name, value } : null;
      }}
      consequence={SET_CONSEQUENCE}
      submitText={() => "保存"}
      receiptLine={(r) => `已换上新密钥${r.receipt.result.last4 ? ` ····${r.receipt.result.last4}` : ""} · ${operationShort(r.receipt.operationId)}`}
      onReceipt={onReceipt}
      onClose={onClose}
    />
  );
}

/** 清除: says what happens, then `secret.clear`; the receipt says what answers now. */
function ClearKeyDialog({ keyRow, onReceipt, onClose }) {
  return (
    <CommandDialog
      command="secret.clear"
      danger="site-key"
      target={keyRow.name}
      title={`清除密钥：${usesText(keyRow)}`}
      fixedReason="other"
      toInput={() => ({ name: keyRow.name })}
      consequence={CLEAR_CONSEQUENCE}
      submitText={() => "清除"}
      receiptLine={(r) => `${r.receipt.result.source === "variable" ? "已清除，现在改用部署变量里的密钥" : "已清除，现在没有可用的密钥"} · ${operationShort(r.receipt.operationId)}`}
      onReceipt={onReceipt}
      onClose={onClose}
    />
  );
}
