import { useState } from "react";
import { Alert, Button, Card, Form, Input, Typography } from "antd";
import { useApi } from "../kit/api.js";
import { SETUP_EMAIL_HINT } from "../kit/copy.js";
import { signInPassword, useRefreshSession, useSession, verifyBackupCode, verifyCode } from "../kit/session.js";

/**
 * 登录 (§2d): e-mail and password, then the authenticator's 6-digit code. An operator who has no authenticator yet gets an
 * enrolment-only session from the password alone (the next screen binds one). Lost phone: password + one backup code give an
 * enrolment-only session, and the operator binds a new authenticator (the old one and the other codes stop working then).
 * Straight after a setup link (`fromSetup`), it says which address the account has: the one that received the mail.
 */
export function SignInScreen({ fromSetup = false }) {
  const api = useApi();
  const session = useSession();
  const refresh = useRefreshSession();
  const [step, setStep] = useState("password");
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  const run = (fn) => async (values) => {
    setError(null);
    setBusy(true);
    try {
      await fn(values);
    } catch (err) {
      setError(err?.line ?? String(err));
      // The code's challenge is over (expired, or too many wrong codes): back to the password.
      if (["invalid_two_factor_cookie", "too_many_attempts_request_new_code"].includes(err?.code)) setStep("password");
    } finally {
      setBusy(false);
    }
  };

  const onPassword = run(async ({ email, password }) => {
    const r = await signInPassword(api, { email: email.trim(), password });
    session.setEmail(email.trim());
    if (r.twoFactor) setStep("code");
    else await refresh();
  });
  const onCode = run(async ({ code }) => {
    await verifyCode(api, { code: code.trim() });
    await refresh();
  });
  const onBackup = run(async ({ backupCode }) => {
    await verifyBackupCode(api, { code: backupCode.trim() });
    await refresh();
  });

  return (
    <div style={{ maxWidth: 400, margin: "10vh auto", padding: 16 }}>
      <Card title="Haiyo 运营后台 · 登录">
        {step === "password" ? (
          <Form layout="vertical" onFinish={onPassword} disabled={busy} requiredMark={false}>
            {fromSetup ? <Alert style={{ marginBottom: 16 }} type="info" showIcon title={SETUP_EMAIL_HINT} /> : null}
            <Form.Item label="邮箱" name="email" rules={[{ required: true, message: "请输入邮箱" }]}>
              <Input autoComplete="username" />
            </Form.Item>
            <Form.Item label="密码" name="password" rules={[{ required: true, message: "请输入密码" }]}>
              <Input.Password autoComplete="current-password" />
            </Form.Item>
            <Button type="primary" htmlType="submit" loading={busy} block>下一步</Button>
          </Form>
        ) : step === "code" ? (
          <Form layout="vertical" onFinish={onCode} disabled={busy} requiredMark={false}>
            <Typography.Paragraph>请打开验证器，输入上面显示的 6 位数字。</Typography.Paragraph>
            <Form.Item label="验证码" name="code" rules={[{ required: true, pattern: /^\s*[0-9]{6}\s*$/, message: "请输入验证器上的 6 位数字" }]}>
              <Input inputMode="numeric" autoComplete="one-time-code" maxLength={8} autoFocus />
            </Form.Item>
            <Button type="primary" htmlType="submit" loading={busy} block>登录</Button>
            <Button type="link" onClick={() => (setError(null), setStep("backup"))} block>手机丢了？用备用码登录</Button>
          </Form>
        ) : (
          <Form layout="vertical" onFinish={onBackup} disabled={busy} requiredMark={false}>
            <Typography.Paragraph>输入你离线保存的一个备用码。登录后需要重新绑定验证器，旧的验证器和其余备用码会在绑定时作废。</Typography.Paragraph>
            <Form.Item label="备用码" name="backupCode" rules={[{ required: true, message: "请输入一个备用码" }]}>
              <Input autoComplete="off" />
            </Form.Item>
            <Button type="primary" htmlType="submit" loading={busy} block>用备用码登录</Button>
            <Button type="link" onClick={() => (setError(null), setStep("code"))} block>改用验证码</Button>
          </Form>
        )}
        {error ? <Alert style={{ marginTop: 16 }} type="error" showIcon title={error} /> : null}
      </Card>
    </div>
  );
}
