import { useState } from "react";
import { Alert, Button, Card, Checkbox, Form, Input, QRCode, Space, Steps, Typography } from "antd";
import { useQueryClient } from "@tanstack/react-query";
import { useApi } from "../kit/api.js";
import { signOut, startEnrolment, useRefreshSession, verifyCode } from "../kit/session.js";

/** The secret of an `otpauth://` address, for typing into an authenticator by hand. */
function secretOf(uri) {
  try {
    return new URL(uri).searchParams.get("secret") ?? "";
  } catch {
    return "";
  }
}

/**
 * 绑定验证器 (§2d): an enrolment-only session (a first sign-in, or a backup code after a lost phone) may only do this. The password
 * again → the authenticator's address as a QR code drawn in this page (antd QRCode, as SVG, no picture loaded from anywhere: the address
 * never leaves the browser) and ten backup codes, shown ONCE → the first code from the authenticator, which replaces this session with a
 * full one. The codes are kept in this screen's memory only and are gone when it closes.
 */
export function EnrolScreen() {
  const api = useApi();
  const queryClient = useQueryClient();
  const refresh = useRefreshSession();
  const [enrolment, setEnrolment] = useState(null);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  const run = (fn) => async (values) => {
    setError(null);
    setBusy(true);
    try {
      await fn(values);
    } catch (err) {
      setError(err?.line ?? String(err));
    } finally {
      setBusy(false);
    }
  };
  const onPassword = run(async ({ password }) => setEnrolment(await startEnrolment(api, { password })));
  const onCode = run(async ({ code }) => {
    await verifyCode(api, { code: code.trim() });
    setEnrolment(null);
    await refresh();
  });

  return (
    <div style={{ maxWidth: 560, margin: "6vh auto", padding: 16 }}>
      <Card title="绑定验证器" extra={<Button type="link" onClick={() => signOut(api, queryClient)}>退出登录</Button>}>
        <Steps size="small" current={enrolment === null ? 0 : saved ? 2 : 1} items={[{ title: "确认密码" }, { title: "扫码并保存备用码" }, { title: "输入验证码" }]} style={{ marginBottom: 24 }} />
        {enrolment === null ? (
          <Form layout="vertical" onFinish={onPassword} disabled={busy} requiredMark={false}>
            <Typography.Paragraph>运营后台的每次登录和每个涉及点数的操作，都要用手机上的验证器（例如 Google Authenticator、Microsoft Authenticator）生成的 6 位验证码。请先输入密码。</Typography.Paragraph>
            <Form.Item label="密码" name="password" rules={[{ required: true, message: "请输入密码" }]}>
              <Input.Password autoComplete="current-password" />
            </Form.Item>
            <Button type="primary" htmlType="submit" loading={busy}>下一步</Button>
          </Form>
        ) : (
          <Space direction="vertical" size="large" style={{ width: "100%" }}>
            <div>
              <Typography.Paragraph>用验证器扫描这个二维码：</Typography.Paragraph>
              <QRCode value={enrolment.totpURI} type="svg" size={200} bordered={false} />
              <Typography.Paragraph type="secondary">
                扫不了的话，在验证器里手动输入密钥：<Typography.Text code copyable>{secretOf(enrolment.totpURI)}</Typography.Text>
              </Typography.Paragraph>
            </div>
            <div>
              <Alert type="warning" showIcon message="备用码只显示这一次" description="请抄下来或打印出来，离线保管，不要存在这台电脑或手机里。手机丢了时，用密码和一个备用码登录，再重新绑定验证器。每个备用码只能用一次。" />
              <ol data-testid="backup-codes" style={{ columns: 2, fontFamily: "monospace", marginTop: 12 }}>
                {enrolment.backupCodes.map((c) => (
                  <li key={c}>{c}</li>
                ))}
              </ol>
              <Checkbox checked={saved} onChange={(e) => setSaved(e.target.checked)}>我已经离线保存好备用码</Checkbox>
            </div>
            <Form layout="vertical" onFinish={onCode} disabled={busy || !saved} requiredMark={false}>
              <Form.Item label="验证器上的 6 位验证码" name="code" rules={[{ required: true, pattern: /^\s*[0-9]{6}\s*$/, message: "请输入验证器上的 6 位数字" }]}>
                <Input inputMode="numeric" autoComplete="one-time-code" maxLength={8} />
              </Form.Item>
              <Button type="primary" htmlType="submit" loading={busy}>完成绑定</Button>
            </Form>
          </Space>
        )}
        {error ? <Alert style={{ marginTop: 16 }} type="error" showIcon message={error} /> : null}
      </Card>
    </div>
  );
}
