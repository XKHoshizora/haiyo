import { useState } from "react";
import { Button, Result } from "antd";
import { CommandDialog } from "../kit/CommandDialog.jsx";

/**
 * Where a personal-account link lands (`/link-account?token=…`, app/service/src/admin/mail.ts LINK_PATH): signed in as the operator
 * who asked and whose role may operate points (`points.grant`, what the command itself requires — a role without it is told so and
 * offered nothing), 「确认关联」 sends `operator.confirmLink` with the token (taken out of the address bar at start, kept in memory only).
 */
export function LinkAccountScreen({ token, allowed }) {
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState(null);
  if (!token) return <Result status="warning" title="链接里没有确认码" subTitle="请重新打开邮件里的链接。" />;
  if (!allowed) return <Result status="warning" title="这个运营账号的角色不能操作点数" subTitle="关联个人账号只对能操作点数的角色有用。需要的话，请站点负责人调整角色。" />;
  if (done) return <Result status="success" title={done} />;
  return (
    <>
      <Result
        status="info"
        title="确认关联你的个人账号"
        subTitle="确认后，这个运营账号就和邮件对应的个人账号关联起来，之后才能操作点数；关联后不能自己更换。"
        extra={<Button type="primary" onClick={() => setOpen(true)}>确认关联</Button>}
      />
      {open ? (
        <CommandDialog
          command="operator.confirmLink"
          title="确认关联个人账号"
          fixedReason="other"
          toInput={() => ({ token })}
          submitText={() => "确认关联"}
          receiptLine={(r) => r.receipt.result.message}
          onReceipt={(r) => setDone(r.receipt.result.message)}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}
