import { useRef, useState } from "react";
import { Badge, Button, Form, Input, Result, Space, Spin, Tag, Typography } from "antd";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { newOperationId, useApi } from "../kit/api.js";
import { CommandDialog } from "../kit/CommandDialog.jsx";
import { DataTable } from "../kit/DataTable.jsx";
import {
  APPLE_NOTHING_YET,
  JUDGE_TEST_COST,
  KEY_TEST_UNFINISHED,
  PUSH_KEY_ID_EXTRA,
  PUSH_KEY_ID_HINT,
  PUSH_KEY_ID_LABEL,
  PUSH_P8_CHOOSE,
  PUSH_P8_EXTRA,
  PUSH_P8_HINT,
  PUSH_P8_LABEL,
  PUSH_ROTATION,
  SERVICES_LINE,
  SET_CONSEQUENCE,
  appleSaid,
  clearConsequence,
  keySource,
  keyTestOutcome,
  keyUseLabel,
  onlyThisUse,
  operationShort,
  sharedWithLine,
} from "../kit/copy.js";
import { formatAgo, formatTime } from "../kit/format.js";

/**
 * 外部服务 (docs/design/2026-12-09-admin-external-services.md, revision 3): the site's keys for outside services, ONE ROW PER USE (a
 * "slot": each chat-model key the configuration names, the judgement model's main and spare channels, the picture engine, the picture
 * editor, web search, the mail). `GET /api/admin/secrets` answers each use's slot — an opaque id to the page —, its purpose and its position among
 * that purpose's (`ordinal`), where its key comes from now, the last four characters and the time of a stored one, and the other uses
 * that read the same deployment key while this one does (`sharedWith`) — never a key, never a variable's name.
 *
 * The rows are in the page's own order (聊天模型, 判断模型（主）/（备用）, 画图, 照图改图, 联网搜索, 发邮件), whatever order the service answers.
 * 更换 / 填写 (`secret.set`), 清除 (`secret.clear`) — both need a fresh proof — and 测试 (`secret.test`, no proof: it stores nothing) act
 * on that row's use alone: one click, one spinner, one result, in that row; rows that share a deployment key are told so in small words
 * (「和 … 共用」), an explanation only. A test's outcome is a dot and a few words in the row's 测试结果; it stays until that use's key is
 * changed or cleared, or the page is left. The columns are fixed, so nothing moves when a button spins or a result appears. The owner's
 * alone (`site.secrets`).
 *
 * A typed key goes to the service once, in `secret.set`'s request: it is in no storage of the browser and not in the proof's binding
 * (kit/CommandDialog.jsx `secretFields`), and the dialog never shows it again.
 *
 * Push (手机推送（iOS 通知）, revision 5): its key is the `.p8` WITH its key id — 更换 asks for both (the `.p8` pasted, or chosen as a
 * file and read here in the browser), sends them as one `value`, and clears both inputs after the answer, a receipt or a refusal. Its row
 * says, above its test's outcome, what Apple last said per environment (`apple`: the proof a key works is a push delivered with it) —
 * read again every `PUSH_REREAD_MS` while the row is on the page — and the page says in one line how to change the key without a gap.
 */

const SECRETS = ["secrets"];
/** The page's order of purposes. */
const PURPOSE_ORDER = ["chat_models", "judge", "image", "image_edit", "web_search", "mail", "push"];
/** A key as the service takes one (app/service/src/admin/commands/secrets.ts `value`): printable ASCII without spaces, 8 to 1000. */
const KEY_SHAPE = /^[\x21-\x7e]{8,1000}$/;
/** While the push row is on the page, its row is read again this often: a push delivered later shows without a reload. */
const PUSH_REREAD_MS = 15_000;
const SOURCE_COLORS = { table: "green", variable: "blue", none: "default", unreadable: "red" };
const OUTCOME_DOTS = { works: "success", refused: "error", unreachable: "warning", not_set: "default", cannot_test: "default", not_refused: "processing" };
/** Fixed column widths (px): the layout never shifts with a spinner or a result. The table scrolls inside itself when narrower. */
const WIDTHS = { use: 150, source: 200, updatedAt: 150, outcome: 180, act: 210 };
const TABLE_WIDTH = Object.values(WIDTHS).reduce((a, b) => a + b, 0);
/** 测试 keeps one width whether it spins or not. */
const TEST_BUTTON = { width: 72 };

const rank = (purpose) => {
  const i = PURPOSE_ORDER.indexOf(purpose);
  return i < 0 ? PURPOSE_ORDER.length : i;
};

/** The GET's rows in the page's order, each with its label and the labels of the uses it shares a deployment key with. */
export function rowsOf(secrets) {
  const rows = [...secrets].sort((a, b) => rank(a.purpose) - rank(b.purpose) || a.ordinal - b.ordinal);
  const count = (purpose) => rows.filter((r) => r.purpose === purpose).length;
  const labelled = rows.map((r) => ({ ...r, label: keyUseLabel(r.purpose, r.ordinal - 1, count(r.purpose)) }));
  return labelled.map((r) => ({ ...r, sharedLabels: labelled.filter((o) => (r.sharedWith ?? []).includes(o.slot)).map((o) => o.label) }));
}

/** A row's test outcome: a dot and a few words, or nothing before a test (null: a phone's card leaves the line out). */
function outcome(test) {
  if (!test || (!test.outcome && !test.line)) return null;
  if (test.line) {
    return (
      <span title={test.line}>
        <Badge status="error" text={KEY_TEST_UNFINISHED} />
      </span>
    );
  }
  return <Badge status={OUTCOME_DOTS[test.outcome] ?? "default"} text={keyTestOutcome(test.outcome)} />;
}

/** Push's row: what Apple last said of the key in effect, one small line per environment (or that nothing was sent with it yet). */
function AppleSaid({ apple }) {
  const said = apple ?? [];
  const line = (text, danger = false) => (
    <Typography.Text type={danger ? "danger" : "secondary"} style={{ fontSize: 12 }}>
      {text}
    </Typography.Text>
  );
  return (
    <div data-apple style={{ marginBottom: 4 }}>
      {said.length === 0
        ? line(APPLE_NOTHING_YET)
        : said.map((s) => (
            <div key={s.env}>{line(appleSaid(s, s.at ? formatAgo(s.at) : ""), s.answer === "refused")}</div>
          ))}
    </div>
  );
}

export function ServicesScreen() {
  const api = useApi();
  const qc = useQueryClient();
  // With a push row, read again every `PUSH_REREAD_MS` while the page is shown (not in a hidden tab): what Apple said comes by itself.
  const list = useQuery({
    queryKey: SECRETS,
    queryFn: () => api.get("/api/admin/secrets"),
    refetchInterval: (query) => (query.state.data?.secrets?.some((s) => s.purpose === "push") ? PUSH_REREAD_MS : false),
  });
  // Which dialog is open: {kind: "set" | "clear", row}.
  const [dialog, setDialog] = useState(null);
  // The last test of each use, by its slot: {running, outcome?, line?} — a running test keeps the last outcome shown until its own arrives.
  const [tests, setTests] = useState({});
  // How many times each use's key has changed on this page: a test begun before a change does not show its outcome after it.
  const changes = useRef({});
  const close = () => setDialog(null);

  if (list.isPending) return <Spin style={{ display: "block", marginTop: 64 }} />;
  if (list.isError) return <Result status="warning" title={list.error?.line} extra={<Button onClick={() => list.refetch()}>重试</Button>} />;

  const rows = rowsOf(list.data.secrets);
  const hasJudge = rows.some((r) => r.purpose === "judge");
  const push = rows.find((r) => r.purpose === "push");
  // A use's key changed: the list is read again (what it shares changes for the others too), and its earlier test says nothing now.
  const changed = (slot) => {
    changes.current[slot] = (changes.current[slot] ?? 0) + 1;
    setTests(({ [slot]: _gone, ...rest }) => rest);
    return qc.invalidateQueries({ queryKey: SECRETS });
  };

  async function runTest(slot) {
    const at = changes.current[slot] ?? 0;
    setTests((t) => ({ ...t, [slot]: { ...t[slot], running: true } }));
    let outcome;
    try {
      const r = await api.command("secret.test", { operationId: newOperationId(), input: { slot }, reasonCategory: "test" });
      outcome = { running: false, outcome: r.receipt.result.outcome };
    } catch (err) {
      outcome = { running: false, line: err?.line ?? String(err) };
    }
    if ((changes.current[slot] ?? 0) !== at) return;
    setTests((t) => ({ ...t, [slot]: outcome }));
  }

  const columns = [
    { title: "用途", key: "use", width: WIDTHS.use, render: (_, row) => row.label },
    {
      title: "密钥",
      key: "source",
      width: WIDTHS.source,
      render: (_, row) => (
        <div>
          <Space size={4}>
            <Tag color={SOURCE_COLORS[row.source]}>{keySource(row.source)}</Tag>
            {row.last4 ? <Typography.Text style={{ fontFamily: "monospace" }}>····{row.last4}</Typography.Text> : null}
          </Space>
          {row.sharedLabels.length > 0 ? (
            <div data-shared>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {sharedWithLine(row.sharedLabels)}
              </Typography.Text>
            </div>
          ) : null}
        </div>
      ),
    },
    { title: "上次更换", dataIndex: "updatedAt", width: WIDTHS.updatedAt, render: (at) => (at ? formatTime(at) : "—") },
    {
      title: "测试结果",
      key: "outcome",
      width: WIDTHS.outcome,
      render: (_, row) =>
        row.purpose === "push" ? (
          <>
            <AppleSaid apple={row.apple} />
            {outcome(tests[row.slot])}
          </>
        ) : (
          outcome(tests[row.slot])
        ),
    },
    {
      title: "",
      key: "act",
      width: WIDTHS.act,
      render: (_, row) => {
        const hasKey = row.source === "table" || row.source === "variable";
        return (
          <Space size={8}>
            <Button size="small" onClick={() => setDialog({ kind: "set", row })}>{hasKey ? "更换" : "填写"}</Button>
            {hasKey ? (
              <Button size="small" style={TEST_BUTTON} loading={tests[row.slot]?.running === true} onClick={() => runTest(row.slot)}>测试</Button>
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

  return (
    <div>
      <Space style={{ margin: "16px 0 8px" }} align="center" wrap>
        <Typography.Title level={4} style={{ margin: 0 }}>外部服务</Typography.Title>
      </Space>
      <Typography.Paragraph type="secondary" style={{ marginBottom: hasJudge ? 4 : undefined }}>{SERVICES_LINE}</Typography.Paragraph>
      {hasJudge ? (
        <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
          {JUDGE_TEST_COST}
        </Typography.Paragraph>
      ) : null}
      <DataTable
        rowKey="slot"
        tableLayout="fixed"
        scroll={{ x: TABLE_WIDTH }}
        columns={columns}
        dataSource={rows}
        pagination={false}
        locale={{ emptyText: "本站的配置里还没有用到外部服务" }}
      />
      {push ? (
        <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 8 }} data-rotation>
          {`${push.label}：${PUSH_ROTATION}`}
        </Typography.Paragraph>
      ) : null}

      {dialog?.kind === "set" && dialog.row.purpose === "push" ? <SetPushKeyDialog row={dialog.row} onReceipt={() => changed(dialog.row.slot)} onClose={close} /> : null}
      {dialog?.kind === "set" && dialog.row.purpose !== "push" ? <SetKeyDialog row={dialog.row} onReceipt={() => changed(dialog.row.slot)} onClose={close} /> : null}
      {dialog?.kind === "clear" ? <ClearKeyDialog row={dialog.row} onReceipt={() => changed(dialog.row.slot)} onClose={close} /> : null}
    </div>
  );
}

/** 更换 / 填写: one hidden field for this use's key, sent once in `secret.set` and never kept (`secretFields`). */
function SetKeyDialog({ row, onReceipt, onClose }) {
  const verb = row.source === "table" || row.source === "variable" ? "更换" : "填写";
  return (
    <CommandDialog
      command="secret.set"
      danger="site-key"
      target={row.slot}
      title={`${verb}密钥：${row.label}`}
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
        return KEY_SHAPE.test(value) ? { slot: row.slot, value } : null;
      }}
      // A use that reads a deployment key other uses read too: this changes it alone.
      preview={row.sharedLabels.length > 0 ? () => <Typography.Text>{onlyThisUse(row.label)}</Typography.Text> : null}
      consequence={SET_CONSEQUENCE}
      submitText={() => "保存"}
      receiptLine={(r) => `已换上新密钥${r.receipt.result.last4 ? ` ····${r.receipt.result.last4}` : ""} · ${operationShort(r.receipt.operationId)}`}
      onReceipt={onReceipt}
      onClose={onClose}
    />
  );
}

/**
 * The `.p8`'s input (a form control: `value`, `onChange`, `id` from its Form.Item): pasted, or chosen as a file and read here, in the
 * browser — the file goes nowhere but into this field, and the chooser forgets it at once (so the same file can be chosen again).
 * A file chosen empties the field the moment its read starts (no earlier key can be saved under a new id meanwhile); only the latest
 * choice or paste fills it — a read that ends after a later one is dropped — and a read that fails leaves it empty.
 */
function P8Input({ id, value, onChange }) {
  const file = useRef(null);
  // Each choice or paste takes the next number; a read fills the field only while its number is still the last.
  const latest = useRef(0);
  async function chosen(e) {
    const f = e.target.files?.[0];
    e.target.value = "";
    if (!f) return;
    const mine = ++latest.current;
    onChange?.("");
    let text;
    try {
      text = await f.text();
    } catch {
      return;
    }
    if (latest.current === mine) onChange?.(text);
  }
  const typed = (e) => {
    latest.current += 1;
    onChange?.(e.target.value);
  };
  return (
    <div>
      <Input.TextArea id={id} value={value} onChange={typed} rows={4} autoComplete="off" spellCheck={false} style={{ fontFamily: "monospace", fontSize: 12 }} />
      <input ref={file} type="file" accept=".p8" onChange={chosen} style={{ display: "none" }} data-testid="p8-file" />
      <Button size="small" style={{ marginTop: 8 }} onClick={() => file.current?.click()}>{PUSH_P8_CHOOSE}</Button>
    </div>
  );
}

/**
 * The pair push's `value` carries (app/service/src/push/credential.ts): the id and the key's text as given, or null while one is empty.
 * Nothing else is checked here: whether they are a key id and a key is the service's to say (it names the one that is wrong).
 */
function pushValueOf(v) {
  const keyId = String(v.keyId ?? "").trim();
  const p8 = String(v.p8 ?? "");
  return keyId !== "" && p8.trim() !== "" ? JSON.stringify({ keyId, p8 }) : null;
}

/**
 * Push's 更换 / 填写 (revision 5 §2): the key's id and its `.p8` in one dialog, combined into the one secret field `value` — so neither is
 * kept in the browser's storage nor bound into the proof (`secretFields`) — and both inputs cleared after the answer (`clearFields`: a
 * receipt or a refusal; kept only while the answer is uncertain). Each must not be empty; the service checks the pair as start-up checks
 * it and names the one that is wrong.
 */
function SetPushKeyDialog({ row, onReceipt, onClose }) {
  const verb = row.source === "table" || row.source === "variable" ? "更换" : "填写";
  return (
    <CommandDialog
      command="secret.set"
      danger="site-key"
      target={row.slot}
      title={`${verb}密钥：${row.label}`}
      fixedReason="other"
      secretFields={["value"]}
      clearFields={["keyId", "p8"]}
      initialValues={{ keyId: "", p8: "" }}
      fields={
        <>
          <Form.Item label={PUSH_KEY_ID_LABEL} name="keyId" extra={PUSH_KEY_ID_EXTRA} rules={[{ required: true, whitespace: true, message: PUSH_KEY_ID_HINT }]}>
            <Input autoComplete="off" spellCheck={false} maxLength={20} style={{ fontFamily: "monospace" }} />
          </Form.Item>
          <Form.Item label={PUSH_P8_LABEL} name="p8" extra={PUSH_P8_EXTRA} rules={[{ required: true, whitespace: true, message: PUSH_P8_HINT }]}>
            <P8Input />
          </Form.Item>
        </>
      }
      toInput={(v) => {
        const value = pushValueOf(v);
        return value === null ? null : { slot: row.slot, value };
      }}
      consequence={SET_CONSEQUENCE}
      submitText={() => "保存"}
      receiptLine={(r) => `已换上新密钥${r.receipt.result.last4 ? ` ····${r.receipt.result.last4}` : ""} · ${operationShort(r.receipt.operationId)}`}
      onReceipt={onReceipt}
      onClose={onClose}
    />
  );
}

/** 清除: says what happens to this use, then `secret.clear`; the receipt says what answers now. */
function ClearKeyDialog({ row, onReceipt, onClose }) {
  return (
    <CommandDialog
      command="secret.clear"
      danger="site-key"
      target={row.slot}
      title={`清除密钥：${row.label}`}
      fixedReason="other"
      toInput={() => ({ slot: row.slot })}
      consequence={clearConsequence(row.label)}
      submitText={() => "清除"}
      receiptLine={(r) => `${r.receipt.result.source === "variable" ? "已清除，现在改用部署变量里的密钥" : "已清除，现在没有可用的密钥"} · ${operationShort(r.receipt.operationId)}`}
      onReceipt={onReceipt}
      onClose={onClose}
    />
  );
}
