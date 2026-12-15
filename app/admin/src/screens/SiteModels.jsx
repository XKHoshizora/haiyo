import { useState } from "react";
import { Button, Form, Input, Radio, Result, Space, Spin, Tag, Typography } from "antd";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useApi } from "../kit/api.js";
import { CommandDialog } from "../kit/CommandDialog.jsx";
import { DataTable } from "../kit/DataTable.jsx";
import {
  DEBT_LINE,
  MODEL_SOURCES,
  OFF_SHELF_HINT,
  ORDINARY_REPLY,
  PRICE_TOO_LARGE,
  RESTORE_CONSEQUENCE,
  SITE_MODELS_LINE,
  modelFieldLabel,
  modelFieldValue,
  operationShort,
  replyCostLine,
  shelfLabel,
  siteSpendLine,
  tierLabel,
} from "../kit/copy.js";
import { formatPoints } from "../kit/points.js";

/**
 * 站点模型 (docs/design/2026-12-10-admin-site-models-and-prices.md, revision 2): one row per model of the deployment — its name (and id),
 * 免费/付费, the price in and out per million tokens, 上架/下架, and where its values come from (部署配置, or 后台改过 with which ones and
 * 恢复). `GET /api/admin/site-models` answers each model's values in effect, the deployment's own and the back office's entry (null: none).
 * Never a model's route: that stays in the deployment. Above them, what the site spent on them today and in the last 7 days (`spent`).
 *
 * 编辑 (`siteModel.set`) sends only the fields that change, with the entry as the page opened it (`expected`): if someone changed it since,
 * the service refuses with 「别人刚改过，请重新打开」 and the list is read again when the dialog closes. The dialog shows each changed field
 * old → new, what one ordinary reply (2000 tokens in, 500 out) costs before and after, and under a raised price of a paid model that
 * people whose balance runs short owe the rest after their reply. 恢复 (`siteModel.clear`) puts the deployment's values back from now on.
 * Both are money commands: a fresh password + code. The owner's alone (`site.models`).
 */

const MODELS = ["site-models"];
const FIELDS = ["label", "tier", "inputMicroPerToken", "outputMicroPerToken", "shelf"];
const PRICES = ["inputMicroPerToken", "outputMicroPerToken"];
/** PostgreSQL's bigint at its largest (app/service/src/site-models.ts `BIGINT_MAX`): what a hold is stored as. */
const BIGINT_MAX = 2n ** 63n - 1n;

/** A price as the service takes one (app/service/src/site-models.ts `isPrice`): a whole number, 0 or more, that a JS number holds exactly. */
const isPrice = (n) => Number.isSafeInteger(n) && n >= 0;

/** A price typed: its number when it is digits alone and a price (`isPrice`), else null. */
export function priceOf(text) {
  const t = String(text ?? "").trim();
  if (!/^[0-9]+$/.test(t)) return null;
  const n = Number(t);
  return isPrice(n) ? n : null;
}

/**
 * The service's check of a model's two prices, mirrored (app/service/src/site-models.ts `pricesFit`): each a price, and the largest hold
 * they produce for the model — `hold`, its numbers as the list gives them (`holdShapeOf`) — within PostgreSQL's bigint.
 */
export function pricesFit(hold, prices) {
  if (!isPrice(prices.inputMicroPerToken) || !isPrice(prices.outputMicroPerToken)) return false;
  const one = BigInt(hold.inputTokens) * BigInt(prices.inputMicroPerToken) + BigInt(hold.outputTokens) * BigInt(prices.outputMicroPerToken);
  return BigInt(hold.calls) * one <= BIGINT_MAX;
}
const TIERS = [
  { value: "free", label: "免费" },
  { value: "paid", label: "付费" },
];
const SHELVES = [
  { value: "on", label: "上架" },
  { value: "off", label: "下架" },
];

/** A model's values in effect (a row of the list, or the deployment's own). */
const valuesOf = (m) => Object.fromEntries(FIELDS.map((f) => [f, m[f]]));

/** What one ordinary reply costs at these prices, in points (micro-points per token × tokens). */
export const replyCost = (v) => formatPoints(BigInt(ORDINARY_REPLY.input) * BigInt(v.inputMicroPerToken) + BigInt(ORDINARY_REPLY.output) * BigInt(v.outputMicroPerToken));

/** The form's values as the service takes them, or null while one is not valid. */
export function formValues(v) {
  const label = String(v.label ?? "").trim();
  const input = priceOf(v.inputMicroPerToken);
  const output = priceOf(v.outputMicroPerToken);
  if (label === "" || label.length > 100 || input === null || output === null) return null;
  if (!TIERS.some((t) => t.value === v.tier) || !SHELVES.some((s) => s.value === v.shelf)) return null;
  return { label, tier: v.tier, inputMicroPerToken: input, outputMicroPerToken: output, shelf: v.shelf };
}

/** The fields whose value differs, before → after, in the page's order. */
export const changesOf = (before, after) => FIELDS.filter((f) => before[f] !== after[f]).map((field) => ({ field, before: before[field], after: after[field] }));

/** Whether `after` may be saved over `before` for a model whose largest hold is `hold`: a changed price must fit it (as the command checks). */
export const priceAllowed = (hold, before, after) => !PRICES.some((f) => before[f] !== after[f]) || pricesFit(hold, after);

/** A paid model's price raised: a paid reply is charged what it cost, so someone whose balance runs short owes the rest. */
export const raisesPaid = (before, after) => after.tier === "paid" && (after.inputMicroPerToken > before.inputMicroPerToken || after.outputMicroPerToken > before.outputMicroPerToken);

/** Each changed field old → new, one ordinary reply before → after, and the debt line where it is true. */
function ChangePreview({ before, after }) {
  if (after === null) return null;
  const changes = changesOf(before, after);
  if (changes.length === 0) return <Typography.Text type="secondary">还没有改动</Typography.Text>;
  return (
    <div data-testid="changes">
      {changes.map((c) => (
        <div key={c.field}>
          <Typography.Text>
            {modelFieldLabel(c.field)}：{modelFieldValue(c.field, c.before)} → {modelFieldValue(c.field, c.after)}
          </Typography.Text>
        </div>
      ))}
      <div>
        <Typography.Text>{replyCostLine(replyCost(before), replyCost(after))}</Typography.Text>
      </div>
      {raisesPaid(before, after) ? (
        <div>
          <Typography.Text type="warning">{DEBT_LINE}</Typography.Text>
        </div>
      ) : null}
    </div>
  );
}

export function SiteModelsScreen() {
  const api = useApi();
  const qc = useQueryClient();
  const list = useQuery({ queryKey: MODELS, queryFn: () => api.get("/api/admin/site-models") });
  // Which dialog is open: {kind: "edit" | "restore", row}.
  const [dialog, setDialog] = useState(null);
  const reread = () => qc.invalidateQueries({ queryKey: MODELS });
  // Whatever happened in the dialog — a change, or a refusal saying someone else changed it — the list is read again.
  const close = () => {
    setDialog(null);
    void reread();
  };

  if (list.isPending) return <Spin style={{ display: "block", marginTop: 64 }} />;
  if (list.isError) return <Result status="warning" title={list.error?.line} extra={<Button onClick={() => list.refetch()}>重试</Button>} />;

  const columns = [
    {
      title: "模型",
      key: "model",
      render: (_, row) => (
        <div>
          <Typography.Text strong>{row.label}</Typography.Text>
          <div>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {row.id}
            </Typography.Text>
          </div>
        </div>
      ),
    },
    { title: "免费/付费", key: "tier", render: (_, row) => <Tag color={row.tier === "free" ? "green" : "gold"}>{tierLabel(row.tier)}</Tag> },
    {
      title: "价格（每百万 token）",
      key: "price",
      render: (_, row) => (
        <Typography.Text>
          输入 {row.inputMicroPerToken} 点 · 输出 {row.outputMicroPerToken} 点
        </Typography.Text>
      ),
    },
    { title: "上架/下架", key: "shelf", render: (_, row) => <Tag color={row.shelf === "on" ? "blue" : "default"}>{shelfLabel(row.shelf)}</Tag> },
    {
      title: "来源",
      key: "source",
      render: (_, row) =>
        row.entry === null ? (
          <Typography.Text type="secondary">{MODEL_SOURCES.deployment}</Typography.Text>
        ) : (
          <div data-source>
            <Tag color="orange">{MODEL_SOURCES.backOffice}</Tag>
            <div>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {FIELDS.filter((f) => row.entry[f] !== undefined)
                  .map((f) => modelFieldLabel(f).replace(/（.*）$/, ""))
                  .join("、")}
              </Typography.Text>
            </div>
          </div>
        ),
    },
    {
      title: "",
      key: "act",
      render: (_, row) => (
        <Space size={8}>
          <Button size="small" onClick={() => setDialog({ kind: "edit", row })}>编辑</Button>
          {row.entry !== null ? (
            <Button size="small" onClick={() => setDialog({ kind: "restore", row })}>恢复</Button>
          ) : null}
        </Space>
      ),
    },
  ];

  return (
    <div>
      <Space style={{ margin: "16px 0 8px" }} align="center" wrap>
        <Typography.Title level={4} style={{ margin: 0 }}>站点模型</Typography.Title>
      </Space>
      <Typography.Paragraph type="secondary">{SITE_MODELS_LINE}</Typography.Paragraph>
      <Typography.Paragraph>{siteSpendLine(list.data.spent)}</Typography.Paragraph>
      <DataTable rowKey="id" columns={columns} dataSource={list.data.models} pagination={false} locale={{ emptyText: "本站的部署配置里还没有模型" }} />

      {dialog?.kind === "edit" ? <EditDialog row={dialog.row} onReceipt={reread} onClose={close} /> : null}
      {dialog?.kind === "restore" ? <RestoreDialog row={dialog.row} onReceipt={reread} onClose={close} /> : null}
    </div>
  );
}

/** 编辑: the five values; only those that change are sent, with the entry as the page opened it. */
function EditDialog({ row, onReceipt, onClose }) {
  const before = valuesOf(row);
  const initial = { ...before, inputMicroPerToken: String(before.inputMicroPerToken), outputMicroPerToken: String(before.outputMicroPerToken) };
  // Each price a price (`priceOf`); the two together, once one changed, within what the model can hold (`priceAllowed`: the command's
  // check) — said under the price that changed.
  const priceRules = (field) => [
    { required: true, message: "请填 0 或正整数" },
    ({ getFieldValue }) => ({
      validator(_, value) {
        if (String(value ?? "").trim() === "") return Promise.resolve();
        if (priceOf(value) === null) return Promise.reject(new Error("请填 0 或正整数"));
        const input = priceOf(getFieldValue("inputMicroPerToken"));
        const output = priceOf(getFieldValue("outputMicroPerToken"));
        if (input === null || output === null || priceOf(value) === before[field]) return Promise.resolve();
        return priceAllowed(row.hold, before, { inputMicroPerToken: input, outputMicroPerToken: output }) ? Promise.resolve() : Promise.reject(new Error(PRICE_TOO_LARGE));
      },
    }),
  ];
  return (
    <CommandDialog
      command="siteModel.set"
      danger="money"
      target={row.id}
      title={`编辑模型：${row.label}`}
      fixedReason="other"
      initialValues={initial}
      fields={
        <>
          <Form.Item label="名称" name="label" rules={[{ required: true, whitespace: true, message: "请填写名称" }]}>
            <Input maxLength={100} autoComplete="off" />
          </Form.Item>
          <Form.Item label="免费/付费" name="tier">
            <Radio.Group options={TIERS} />
          </Form.Item>
          <Space align="start" wrap>
            <Form.Item label="输入价格（每百万 token 多少点）" name="inputMicroPerToken" rules={priceRules("inputMicroPerToken")} dependencies={["outputMicroPerToken"]}>
              <Input inputMode="numeric" autoComplete="off" style={{ width: 180 }} />
            </Form.Item>
            <Form.Item label="输出价格（每百万 token 多少点）" name="outputMicroPerToken" rules={priceRules("outputMicroPerToken")} dependencies={["inputMicroPerToken"]}>
              <Input inputMode="numeric" autoComplete="off" style={{ width: 180 }} />
            </Form.Item>
          </Space>
          <Form.Item label="上架/下架" name="shelf" extra={OFF_SHELF_HINT}>
            <Radio.Group options={SHELVES} />
          </Form.Item>
        </>
      }
      toInput={(v) => {
        const after = formValues(v);
        if (after === null || !priceAllowed(row.hold, before, after)) return null;
        const changes = changesOf(before, after);
        if (changes.length === 0) return null;
        return { id: row.id, expected: row.entry, fields: Object.fromEntries(changes.map((c) => [c.field, c.after])) };
      }}
      preview={(v) => <ChangePreview before={before} after={formValues(v)} />}
      submitText={() => "保存"}
      receiptLine={(r) => `已保存，从下一条回复起生效 · ${operationShort(r.receipt.operationId)}`}
      onReceipt={onReceipt}
      onClose={onClose}
    />
  );
}

/** 恢复: the deployment's values back, from now on; what was charged stays charged. */
function RestoreDialog({ row, onReceipt, onClose }) {
  return (
    <CommandDialog
      command="siteModel.clear"
      danger="money"
      target={row.id}
      title={`恢复为部署配置：${row.label}`}
      fixedReason="other"
      toInput={() => ({ id: row.id, expected: row.entry })}
      preview={() => <ChangePreview before={valuesOf(row)} after={valuesOf(row.deployed)} />}
      consequence={RESTORE_CONSEQUENCE}
      submitText={() => "恢复"}
      receiptLine={(r) => `已恢复为部署配置 · ${operationShort(r.receipt.operationId)}`}
      onReceipt={onReceipt}
      onClose={onClose}
    />
  );
}
