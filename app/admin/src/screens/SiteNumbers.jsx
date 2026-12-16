import { useState } from "react";
import { Button, Form, Input, Result, Space, Spin, Tag, Typography } from "antd";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useApi } from "../kit/api.js";
import { CommandDialog } from "../kit/CommandDialog.jsx";
import { DataTable } from "../kit/DataTable.jsx";
import {
  MODEL_SOURCES,
  NUMBER_OFF,
  OVERSHOOT_LINE,
  PICTURES_UNPRICED,
  PRICE_WHEN,
  SITE_NUMBERS_LINE,
  TYPE_AGAIN,
  dailyWhen,
  numberHint,
  numberLabel,
  numberRange,
  operationShort,
  pictureInputLine,
  resetLine,
  searchesLine,
} from "../kit/copy.js";
import { formatTime } from "../kit/format.js";
import { formatPoints, toMicro } from "../kit/points.js";

/**
 * 每日额度 (docs/design/2026-12-16-free-allowance.md §4): one row per number the back office may change over the deployment's — the free
 * points a day, others' daily part, memory's daily amount, a search's and a picture's price — with today's value and where it comes from
 * (部署配置, or 后台改过 with the deployment's beside it), a change waiting for the next reset, and the last changes (who, when, before →
 * after). `GET /api/admin/site-numbers` answers each row as the service reads it today; the rows are the service's, in its order (a number
 * added there — the operators' warning amount of another lane — needs only its words in kit/copy.js).
 *
 * Every dialog sends what the page showed: the entry as the page opened it (`expected`) and the site day it was opened on (`day`) — if
 * someone changed it since, or a reset came meanwhile, the service refuses in plain words and the list is read again when the dialog
 * closes. 修改 (`siteNumber.set`) shows today's → the new value and when it takes effect (a daily amount at the next reset, a price from
 * the next reply), refuses what is out of range as the service does, and past threefold asks for the number again. 撤回 and 恢复
 * (`siteNumber.clear`, `action` `withdraw` / `restore`) are two buttons for two intentions: take back a change still waiting, or put the
 * deployment's value back — a daily amount from the next reset, asked twice past threefold as a change is. All are money commands: a fresh
 * password + code. The owner's alone (`site.numbers`). What an ordinary day would cost with the new number is not said: no measured day
 * exists to say it honestly from.
 */

const NUMBERS = ["site-numbers"];
const POINTS = /^[0-9]{1,12}(?:\.[0-9]{1,6})?$/;

/** A number typed for `row`: its micro-points when it is digits (whole points for a daily amount) within the row's range, else null. */
export function numberOf(text, row) {
  const t = String(text ?? "").trim();
  if (!POINTS.test(t) || (row.whole && t.includes("."))) return null;
  const micro = toMicro(t);
  if (micro === null || micro < toMicro(row.min) || micro > toMicro(row.max)) return null;
  return micro;
}

/** More than threefold either way, or from or to 0 (app/service/src/site-numbers.ts `typedTwice`): the number is typed again. */
export function typedTwice(before, after) {
  if (before === after) return false;
  if (before === 0n || after === 0n) return true;
  return after > before * 3n || before > after * 3n;
}

/** What `row` will be once the change waiting for the next reset (if any) has come: what a new value would replace. */
export const settledOf = (row) => toMicro(row.next?.value ?? row.value);

/**
 * The request of 修改 on the page of site day `day`, or null while the form is not one that may be sent (not a number, out of range, not
 * typed again, no change).
 */
export function setInput(row, values, day) {
  const after = numberOf(values.value, row);
  if (after === null || after === settledOf(row)) return null;
  const twice = typedTwice(toMicro(row.value), after);
  if (twice && numberOf(values.again, row) !== after) return null;
  return { name: row.name, expected: row.entry, day, value: Number(after), ...(twice ? { again: Number(after) } : {}) };
}

/**
 * The request of 撤回 (a change still waiting) or 恢复 (the deployment's value back) on the page of site day `day`, or null while 恢复
 * past threefold is not typed again.
 */
export function backInput(row, values, day) {
  if (row.next) return { name: row.name, expected: row.entry, day, action: "withdraw" };
  const deployed = toMicro(row.deployed);
  const twice = typedTwice(toMicro(row.value), deployed);
  if (twice && numberOf(values.again, { ...row, min: "0", max: row.deployed }) !== deployed) return null;
  return { name: row.name, expected: row.entry, day, action: "restore", ...(twice ? { again: Number(deployed) } : {}) };
}

const points = (micro) => `${formatPoints(micro)} 点`;
const when = (row, resetsAt) => (row.kind === "daily" ? dailyWhen(formatTime(resetsAt)) : PRICE_WHEN);

export function SiteNumbersScreen() {
  const api = useApi();
  const qc = useQueryClient();
  const list = useQuery({ queryKey: NUMBERS, queryFn: () => api.get("/api/admin/site-numbers") });
  // Which dialog is open: {kind: "edit" | "back", row, day}.
  const [dialog, setDialog] = useState(null);
  const reread = () => qc.invalidateQueries({ queryKey: NUMBERS });
  const close = () => {
    setDialog(null);
    void reread();
  };

  if (list.isPending) return <Spin style={{ display: "block", marginTop: 64 }} />;
  if (list.isError) return <Result status="warning" title={list.error?.line} extra={<Button onClick={() => list.refetch()}>重试</Button>} />;
  const { numbers, history, resetsAt, today, timeZone, pictureInputPoints, searchesPerReply } = list.data;

  const columns = [
    {
      title: "项目",
      key: "number",
      render: (_, row) => (
        <div style={{ maxWidth: 360 }}>
          <Typography.Text strong>{numberLabel(row.name)}</Typography.Text>
          <div>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {numberHint(row.name)}
              {row.name === "picturePrice" && row.available && pictureInputPoints ? pictureInputLine(pictureInputPoints) : ""}
              {row.name === "searchPrice" && searchesPerReply ? searchesLine(searchesPerReply) : ""}
              {!row.available ? PICTURES_UNPRICED : !row.on && NUMBER_OFF[row.name] ? NUMBER_OFF[row.name] : ""}
            </Typography.Text>
          </div>
        </div>
      ),
    },
    {
      title: "现在",
      key: "value",
      render: (_, row) =>
        row.value === null ? (
          <Typography.Text type="secondary">没有开启</Typography.Text>
        ) : (
          <div data-value={row.name}>
            <Typography.Text>{points(toMicro(row.value))}</Typography.Text>{" "}
            {row.source === "backOffice" ? (
              <>
                <Tag color="orange">{MODEL_SOURCES.backOffice}</Tag>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  部署配置是 {row.deployed} 点
                </Typography.Text>
              </>
            ) : (
              <Typography.Text type="secondary">{MODEL_SOURCES.deployment}</Typography.Text>
            )}
          </div>
        ),
    },
    {
      title: "什么时候生效",
      key: "next",
      render: (_, row) =>
        !row.available ? null : row.next ? (
          <Typography.Text type="warning" data-next={row.name}>
            {formatTime(row.next.at)} 起改为 {points(toMicro(row.next.value))}
            {row.next.source === "deployment" ? "（部署配置）" : ""}
          </Typography.Text>
        ) : (
          <Typography.Text type="secondary">{row.kind === "daily" ? "改了从下次恢复时起" : "改了从下一条回复起"}</Typography.Text>
        ),
    },
    {
      title: "",
      key: "act",
      render: (_, row) =>
        !row.available ? null : (
          <Space size={8}>
            <Button size="small" onClick={() => setDialog({ kind: "edit", row, day: today })}>修改</Button>
            {row.next ? (
              <Button size="small" onClick={() => setDialog({ kind: "back", row, day: today })}>撤回</Button>
            ) : row.source === "backOffice" ? (
              <Button size="small" onClick={() => setDialog({ kind: "back", row, day: today })}>恢复</Button>
            ) : null}
          </Space>
        ),
    },
  ];

  return (
    <div>
      <Space style={{ margin: "16px 0 8px" }} align="center" wrap>
        <Typography.Title level={4} style={{ margin: 0 }}>每日额度</Typography.Title>
      </Space>
      <Typography.Paragraph type="secondary" style={{ marginBottom: 4 }}>
        {SITE_NUMBERS_LINE}
      </Typography.Paragraph>
      <Typography.Paragraph type="secondary">
        {resetLine(timeZone, formatTime(resetsAt))}
        {OVERSHOOT_LINE}
      </Typography.Paragraph>
      <DataTable rowKey="name" columns={columns} dataSource={numbers} pagination={false} />

      <Typography.Title level={5} style={{ marginTop: 24 }}>改动记录</Typography.Title>
      {history.length === 0 ? (
        <Typography.Paragraph type="secondary">还没有改动</Typography.Paragraph>
      ) : (
        <ul data-testid="history" style={{ paddingInlineStart: 20, margin: 0 }}>
          {history.map((h) => (
            <li key={`${h.at}-${h.name}-${h.kind}`} style={{ marginBottom: 8 }}>
              <Typography.Text>{historyLine(h)}</Typography.Text>
              <div>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  {formatTime(h.at)} · {h.operator}
                </Typography.Text>
              </div>
            </li>
          ))}
        </ul>
      )}

      {/* (The row and the day as the page showed them when the dialog opened: a list read again meanwhile changes neither.) */}
      {dialog?.kind === "edit" ? <EditDialog row={dialog.row} day={dialog.day} resetsAt={resetsAt} onReceipt={reread} onClose={close} /> : null}
      {dialog?.kind === "back" ? <BackDialog row={dialog.row} day={dialog.day} resetsAt={resetsAt} onReceipt={reread} onClose={close} /> : null}
    </div>
  );
}

/** One change as the list says it: what, before → after, and from when (the next reset it waited for, in this browser's time; else at once). */
export function historyLine(h) {
  const label = numberLabel(h.name);
  if (h.kind === "withdraw") return `${label}：撤回了还没生效的改动（${h.before} 点），仍是 ${h.after} 点`;
  const what = h.kind === "restore" ? "恢复为部署配置，" : "";
  return `${label}：${what}${h.before} 点 → ${h.after} 点（${h.effectiveAt ? `${formatTime(h.effectiveAt)} 起` : "从下一条回复起"}）`;
}

/** 修改: the new value, typed twice past threefold; today's → new and when, before the proof. */
function EditDialog({ row, day, resetsAt, onReceipt, onClose }) {
  const today = toMicro(row.value);
  const range = numberRange(row);
  const rule = { validator: (_, v) => (String(v ?? "").trim() === "" || numberOf(v, row) !== null ? Promise.resolve() : Promise.reject(new Error(range))) };
  return (
    <CommandDialog
      command="siteNumber.set"
      danger="money"
      target={row.name}
      title={`修改：${numberLabel(row.name)}`}
      fixedReason="other"
      fields={
        <>
          <Typography.Paragraph>
            现在 {points(today)}
            {row.next ? `；已定好 ${formatTime(row.next.at)} 起改为 ${points(toMicro(row.next.value))}，保存后由新的数字代替` : ""}
          </Typography.Paragraph>
          <Form.Item label="新的数量（点）" name="value" extra={range} rules={[{ required: true, message: range }, rule]}>
            <Input inputMode={row.whole ? "numeric" : "decimal"} autoComplete="off" style={{ width: 180 }} />
          </Form.Item>
          <Form.Item noStyle shouldUpdate={(a, b) => a.value !== b.value}>
            {({ getFieldValue }) => {
              const after = numberOf(getFieldValue("value"), row);
              if (after === null || !typedTwice(today, after)) return null;
              return (
                <Form.Item
                  label="再输一遍新的数量"
                  name="again"
                  extra={TYPE_AGAIN}
                  dependencies={["value"]}
                  rules={[{ required: true, message: TYPE_AGAIN }, { validator: (_, v) => (String(v ?? "").trim() === "" || numberOf(v, row) === after ? Promise.resolve() : Promise.reject(new Error("两次输入的数字不一样"))) }]}
                >
                  <Input inputMode={row.whole ? "numeric" : "decimal"} autoComplete="off" style={{ width: 180 }} />
                </Form.Item>
              );
            }}
          </Form.Item>
        </>
      }
      toInput={(v) => setInput(row, v, day)}
      preview={(v) => {
        const after = numberOf(v.value, row);
        if (after === null) return null;
        if (after === settledOf(row)) return <Typography.Text type="secondary">还没有改动</Typography.Text>;
        return (
          <div data-testid="change">
            <div>
              <Typography.Text strong>
                {points(today)} → {points(after)}
              </Typography.Text>
            </div>
            <Typography.Text type="secondary">{after === today ? "和现在一样：还没生效的改动会撤回。" : when(row, resetsAt)}</Typography.Text>
          </div>
        );
      }}
      submitText={() => "保存"}
      receiptLine={(r) => `${r.receipt.result.at ? `已保存，${formatTime(r.receipt.result.at)} 起生效` : row.kind === "daily" ? "已保存" : "已保存，从下一条回复起生效"} · ${operationShort(r.receipt.operationId)}`}
      onReceipt={onReceipt}
      onClose={onClose}
    />
  );
}

/** 撤回 a change still waiting, or 恢复 the deployment's value (a daily amount from the next reset), typed again past threefold. */
function BackDialog({ row, day, resetsAt, onReceipt, onClose }) {
  const withdraw = row.next !== null;
  const deployed = row.deployed === null ? null : toMicro(row.deployed);
  const twice = !withdraw && deployed !== null && typedTwice(toMicro(row.value), deployed);
  return (
    <CommandDialog
      command="siteNumber.clear"
      danger="money"
      target={row.name}
      title={`${withdraw ? "撤回" : "恢复"}：${numberLabel(row.name)}`}
      fixedReason="other"
      toInput={(v) => backInput(row, v, day)}
      fields={
        twice ? (
          <Form.Item
            label="再输一遍恢复后的数量（点）"
            name="again"
            extra={TYPE_AGAIN}
            rules={[
              { required: true, message: TYPE_AGAIN },
              { validator: (_, v) => (String(v ?? "").trim() === "" || toMicro(String(v).trim()) === deployed ? Promise.resolve() : Promise.reject(new Error(`恢复后是 ${row.deployed} 点，请输入这个数`))) },
            ]}
          >
            <Input inputMode={row.whole ? "numeric" : "decimal"} autoComplete="off" style={{ width: 180 }} />
          </Form.Item>
        ) : null
      }
      preview={() => (
        <div data-testid="change">
          <div>
            <Typography.Text strong>
              {withdraw
                ? `${formatTime(row.next.at)} 起的 ${points(toMicro(row.next.value))} 不改了，仍是 ${points(toMicro(row.value))}`
                : `恢复为部署配置：${points(toMicro(row.value))} → ${points(toMicro(row.deployed))}`}
            </Typography.Text>
          </div>
          {withdraw ? null : <Typography.Text type="secondary">{when(row, resetsAt)}</Typography.Text>}
        </div>
      )}
      submitText={() => (withdraw ? "撤回" : "恢复")}
      receiptLine={(r) =>
        `${r.receipt.result.kind === "withdraw" ? "已撤回" : r.receipt.result.at ? `已恢复为部署配置，${formatTime(r.receipt.result.at)} 起生效` : "已恢复为部署配置，从下一条回复起生效"} · ${operationShort(r.receipt.operationId)}`
      }
      onReceipt={onReceipt}
      onClose={onClose}
    />
  );
}
