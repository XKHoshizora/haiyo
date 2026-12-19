import { useState } from "react";
import { Alert, Button, Card, Form, Input, Result } from "antd";
import { useQueryClient } from "@tanstack/react-query";
import { useApi } from "../kit/api.js";
import { SETUP_EMAIL_HINT, signInAs } from "../kit/copy.js";
import { navigate } from "../kit/router.js";
import { SESSION_KEY, setPassword, signOut } from "../kit/session.js";

/**
 * 设置密码: where a setup link lands (`/setup-password?token=…`, app/service/src/admin/mail.ts SETUP_PATH) — the bootstrap's, a
 * recovery's or a reset's. The token was taken out of the address bar at start (kit/router.js) and lives in memory only. Setting a
 * password ends every session of the operator and voids the old authenticator; the next sign-in binds a new one.
 *
 * Which address to sign in with: the service's answer names the account's (`{status: true, email}`), and the sign-in screen that
 * follows has it filled in (`onDone(email)`); from a service that does not name it yet, the page says it is the one that received the mail.
 */
export function SetupPasswordScreen({ token, onDone = () => {} }) {
  const api = useApi();
  const client = useQueryClient();
  // Set: `{email}` (null when the service did not name it).
  const [done, setDone] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  // A setup link can be opened in a tab belonging to another operator. Their session survives the password change.
  async function leaveSession() {
    setBusy(true);
    try {
      await signOut(api, client);
      setError(null);
    } catch (err) {
      setError(err.status === 401 ? null : "密码已设置，但还没能退出之前的登录。请重试。");
    } finally {
      setBusy(false);
    }
  }

  if (!token) {
    return <Result status="warning" title="这个链接不完整" subTitle="请重新打开邮件里的链接；链接失效的话，请联系站点所有者重新发送。" />;
  }
  if (done && error) {
    return <Result status="warning" title={error} extra={<Button loading={busy} onClick={leaveSession}>重试退出登录</Button>} />;
  }
  if (done) {
    return (
      <Result
        status="success"
        title="密码已设置"
        subTitle={
          <>
            <div>请用新密码登录，然后绑定验证器。</div>
            <div>{done.email ? signInAs(done.email) : SETUP_EMAIL_HINT}</div>
          </>
        }
        extra={<Button type="primary" onClick={() => navigate("/", { replace: true })}>去登录</Button>}
      />
    );
  }

  const onFinish = async ({ password }) => {
    setError(null);
    setBusy(true);
    try {
      const { email } = await setPassword(api, { token, newPassword: password });
      await client.cancelQueries({ queryKey: SESSION_KEY });
      if (client.getQueryData(SESSION_KEY)?.state !== "signedOut") await leaveSession();
      setDone({ email });
      onDone(email);
    } catch (err) {
      setError(err?.line ?? String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ maxWidth: 400, margin: "10vh auto", padding: 16 }}>
      <Card title="设置运营后台密码">
        <Form layout="vertical" onFinish={onFinish} disabled={busy} requiredMark={false}>
          <Form.Item label="新密码" name="password" extra="至少 10 个字符" rules={[{ required: true, message: "请输入新密码" }, { min: 10, message: "密码至少要 10 个字符" }, { max: 128, message: "密码最多 128 个字符" }]}>
            <Input.Password autoComplete="new-password" />
          </Form.Item>
          <Form.Item
            label="再输入一次"
            name="again"
            dependencies={["password"]}
            rules={[{ required: true, message: "请再输入一次新密码" }, ({ getFieldValue }) => ({ validator: (_, v) => (v === getFieldValue("password") ? Promise.resolve() : Promise.reject(new Error("两次输入的密码不一样"))) })]}
          >
            <Input.Password autoComplete="new-password" />
          </Form.Item>
          <Button type="primary" htmlType="submit" loading={busy} block>设置密码</Button>
        </Form>
        {error ? <Alert style={{ marginTop: 16 }} type="error" showIcon title={error} /> : null}
      </Card>
    </div>
  );
}
