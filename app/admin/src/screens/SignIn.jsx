import { useRef, useState } from "react";
import { Alert, Button, Card, Form, Input, Typography } from "antd";
import { useApi } from "../kit/api.js";
import { SETUP_EMAIL_HINT, signInAs } from "../kit/copy.js";
import { forgetEmail, rememberEmail, rememberedEmail, signInPassword, useRefreshSession, useSession, verifyBackupCode, verifyCode } from "../kit/session.js";

/**
 * 登录 (§2d): e-mail and password, then the authenticator's 6-digit code. An operator who has no authenticator yet gets an
 * enrolment-only session from the password alone (the next screen binds one). Lost phone: password + one backup code give an
 * enrolment-only session, and the operator binds a new authenticator (the old one and the other codes stop working then).
 *
 * The address starts filled in, and the password field has the focus, when it is known: straight after a setup link (`setup`: the
 * account's address as the service named it — 「用这个邮箱登录：…」 — or, from a service that does not name it, the line that it is the
 * one that received the mail), else the address remembered on this device (kit/session.js: the address alone, written once a password
 * step is accepted, kept at sign-out). 「换一个邮箱」 empties the field and forgets it.
 */
export function SignInScreen({ setup = null }) {
  const api = useApi();
  const session = useSession();
  const refresh = useRefreshSession();
  const [form] = Form.useForm();
  const emailField = useRef(null);
  const [step, setStep] = useState("password");
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  // The address the form starts with: the setup link's, else this device's; none once 「换一个邮箱」 was pressed.
  const [known] = useState(() => setup?.email ?? rememberedEmail());
  const [cleared, setCleared] = useState(false);
  const startEmail = cleared ? "" : (session.email ?? known ?? "");
  const prefilled = startEmail !== "";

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
    const address = email.trim();
    const r = await signInPassword(api, { email: address, password });
    // The address is the right one: remembered on this device (the address alone).
    rememberEmail(address);
    session.setEmail(address);
    setCleared(false);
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

  const anotherAddress = () => {
    forgetEmail();
    setCleared(true);
    form.setFieldsValue({ email: "" });
    emailField.current?.focus();
  };

  // After a setup link: the account's address (while it is the one filled in), or which address it is when the service did not say.
  const setupLine = setup === null ? null : setup.email ? (cleared ? null : signInAs(setup.email)) : SETUP_EMAIL_HINT;

  return (
    <div style={{ maxWidth: 400, margin: "10vh auto", padding: 16 }}>
      <Card title="Haiyo 运营后台 · 登录">
        {step === "password" ? (
          <Form form={form} layout="vertical" initialValues={{ email: startEmail }} onFinish={onPassword} disabled={busy} requiredMark={false}>
            {setupLine ? <Alert style={{ marginBottom: 16 }} type="info" showIcon title={setupLine} /> : null}
            <Form.Item
              label="邮箱"
              name="email"
              rules={[{ required: true, message: "请输入邮箱" }]}
              extra={
                prefilled ? (
                  <Button type="link" size="small" style={{ padding: 0 }} onClick={anotherAddress}>
                    换一个邮箱
                  </Button>
                ) : null
              }
            >
              <Input ref={emailField} autoComplete="username" />
            </Form.Item>
            <Form.Item label="密码" name="password" rules={[{ required: true, message: "请输入密码" }]}>
              <Input.Password autoComplete="current-password" autoFocus={prefilled} />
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
