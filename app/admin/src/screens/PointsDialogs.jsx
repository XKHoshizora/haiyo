import { Form, Input, Typography } from "antd";
import { CommandDialog } from "../kit/CommandDialog.jsx";
import { INVALID_POINTS, reasonLabel } from "../kit/copy.js";
import { formatTime, ledgerLabel } from "../kit/format.js";
import { formatPoints, positiveMicro, signed, toMicro } from "../kit/points.js";

/**
 * The person page's three money commands (§2g, §3 B; app/service/src/admin/commands/accounts.ts), each a `money` CommandDialog: a fresh
 * password + code proof when the session window has expired. The strings are §3's (the dialog's wireframe, its receipt and its errors); the
 * receipt's sentence is the service's own (`result.message`), word for word the design's 「已发放 500 点 · @mika 现在有 1012 点 · 操作号 7f3a…」.
 */

const pointsInput = (v) => String(v.points ?? "").trim();
const receiptLine = (r) => r.receipt.result.message;

/** 发放点数: §3's dialog. */
export function GrantDialog({ person, onReceipt, onClose }) {
  const left = person.grantLeft === null ? null : toMicro(person.grantLeft);
  const balance = toMicro(person.balance) ?? 0n;
  return (
    <CommandDialog
      command="account.grant"
      danger="money"
      target={person.id}
      title={`给 @${person.handle} 发放点数`}
      initialValues={{ points: "" }}
      fields={
        <Form.Item
          label="点数"
          name="points"
          rules={[
            {
              validator: (_, v) => {
                const micro = positiveMicro(v);
                if (micro === null) return Promise.reject(new Error(INVALID_POINTS));
                if (left !== null && micro > left) return Promise.reject(new Error(`这个数超过了今天还能发放的 ${person.grantLeft} 点`));
                return Promise.resolve();
              },
            },
          ]}
        >
          <Input inputMode="decimal" autoComplete="off" style={{ width: 200 }} />
        </Form.Item>
      }
      toInput={(v) => (positiveMicro(pointsInput(v)) === null ? null : { principalId: person.id, points: pointsInput(v) })}
      preview={(v) => {
        const micro = positiveMicro(pointsInput(v));
        return (
          <Typography.Text>
            发放后余额：{person.balance} → {micro === null ? person.balance : formatPoints(balance + micro)} 点 · 今天还能发放 {person.grantLeft ?? "0"} 点
          </Typography.Text>
        );
      }}
      consequence={`点数会立刻到账，@${person.handle} 在「用量」页能看到余额变化。之后可以用「撤销这笔」整笔收回（已被用掉的部分不能收回），撤销也会记录。`}
      submitText={(v) => (positiveMicro(pointsInput(v)) === null ? "发放点数" : `发放 ${pointsInput(v)} 点`)}
      receiptLine={receiptLine}
      onReceipt={onReceipt}
      onClose={onClose}
    />
  );
}

/** 收回点数: bounded by what is not held by running replies (§2g "Debits are bounded"). */
export function TakeBackDialog({ person, onReceipt, onClose }) {
  const most = toMicro(person.unreserved) ?? 0n;
  const balance = toMicro(person.balance) ?? 0n;
  return (
    <CommandDialog
      command="account.takeBack"
      danger="money"
      target={person.id}
      title={`从 @${person.handle} 收回点数`}
      initialValues={{ points: "" }}
      fields={
        <Form.Item
          label="点数"
          name="points"
          rules={[
            {
              validator: (_, v) => {
                const micro = positiveMicro(v);
                if (micro === null) return Promise.reject(new Error(INVALID_POINTS));
                if (micro > most) return Promise.reject(new Error(`现在最多能收回 ${person.unreserved} 点，其余已被正在进行的回复占用`));
                return Promise.resolve();
              },
            },
          ]}
        >
          <Input inputMode="decimal" autoComplete="off" style={{ width: 200 }} />
        </Form.Item>
      }
      toInput={(v) => (positiveMicro(pointsInput(v)) === null ? null : { principalId: person.id, points: pointsInput(v) })}
      preview={(v) => {
        const micro = positiveMicro(pointsInput(v));
        return (
          <Typography.Text>
            收回后余额：{person.balance} → {micro === null ? person.balance : formatPoints(balance - micro)} 点 · 现在最多能收回 {person.unreserved} 点
          </Typography.Text>
        );
      }}
      consequence={`点数会立刻从 @${person.handle} 的余额里扣掉；正在进行的回复占用的部分不会被收回。之后可以用「撤销这笔」整笔退回，撤销也会记录。`}
      submitText={(v) => (positiveMicro(pointsInput(v)) === null ? "收回点数" : `收回 ${pointsInput(v)} 点`)}
      receiptLine={receiptLine}
      onReceipt={onReceipt}
      onClose={onClose}
    />
  );
}

/** 撤销这笔: once per manual entry of the back office (§2g "Exact reversal"). */
export function ReverseDialog({ person, entry, onReceipt, onClose }) {
  const isGrant = !String(entry.points).startsWith("-");
  return (
    <CommandDialog
      command="account.reverse"
      danger="money"
      target={`${person.id}.${entry.id}`}
      title="撤销这笔"
      fields={
        <Typography.Paragraph>
          {formatTime(entry.at)} · {signed(entry.points)} 点 · {ledgerLabel(entry.reason)}
          {entry.reasonCategory ? ` · ${reasonLabel(entry.reasonCategory)}` : ""}
          {entry.caseRef ? ` · ${entry.caseRef}` : ""}
          {entry.operator ? ` · ${entry.operator}` : ""}
        </Typography.Paragraph>
      }
      toInput={() => ({ principalId: person.id, entryId: entry.id })}
      consequence={
        isGrant
          ? `会从 @${person.handle} 收回这笔还剩下的点数；已被用掉或正被正在进行的回复占用的部分不能收回。每笔只能撤销一次，撤销也会记录。`
          : `会把这 ${String(entry.points).replace(/^-/, "")} 点整笔退回给 @${person.handle}。每笔只能撤销一次，撤销也会记录。`
      }
      submitText={() => "撤销这笔"}
      receiptLine={receiptLine}
      onReceipt={onReceipt}
      onClose={onClose}
    />
  );
}

/** 关联为我的个人账号 (§2d: money commands need the operator's own account confirmed by a mailed link). */
export function LinkAccountDialog({ person, onClose }) {
  return (
    <CommandDialog
      command="operator.linkAccount"
      target={person.id}
      title={`把 @${person.handle} 关联为我的个人账号`}
      fixedReason="other"
      toInput={() => ({ principalId: person.id })}
      consequence={`会发一封确认邮件到 @${person.handle} 的邮箱。请在 1 小时内，用现在登录了运营后台的这个浏览器打开邮件里的链接，关联才会生效。关联后不能自己更换，也不能给这个账号发放点数。`}
      submitText={() => "发送确认邮件"}
      receiptLine={receiptLine}
      onClose={onClose}
    />
  );
}
