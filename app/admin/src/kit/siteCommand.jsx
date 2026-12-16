import { useRef, useState } from "react";
import { Alert, Form, Input, Modal, Typography } from "antd";
import { ApiError, newOperationId, useApi } from "./api.js";
import { PROOF_WINDOW, proofBound } from "./copy.js";
import { proveFor, useSession } from "./session.js";

/**
 * How 模型与功能 and 供应商 send a command (docs/design/2026-12-16-admin-models-and-services.md §2, After review 4): straight away — the
 * service takes the session's last password and code within 15 minutes — and only when it says it needs one (`proof_required`: the 15
 * minutes are over; `proof_bound_required`: people's words would go to somebody new, which needs a proof for exactly this change) the
 * page asks for password and code once, binds that proof to the request as it will be sent, and sends the SAME request again (one
 * operation id: a retry never runs twice). The proof also opens the next 15 minutes.
 *
 * `run(name, input)` resolves with the receipt, or rejects with the service's refusal (an `ApiError`, its `line` the sentence to show).
 * Closing the password dialog rejects with `cancelled`. The page renders `prompt` once (the dialog).
 */
export function useSiteCommand() {
  const api = useApi();
  const session = useSession();
  const [asking, setAsking] = useState(null);
  const waiting = useRef(null);

  async function run(name, input) {
    const body = { operationId: newOperationId(), input, reasonCategory: "other" };
    try {
      return await api.command(name, body);
    } catch (err) {
      if (!(err instanceof ApiError) || (err.code !== "proof_required" && err.code !== "proof_bound_required")) throw err;
      await new Promise((resolve, reject) => {
        waiting.current = { resolve, reject };
        setAsking({ name, body, to: err.code === "proof_bound_required" ? (err.values?.to ?? "") : null, error: null });
      });
      return api.command(name, body);
    }
  }

  async function prove(values) {
    const email = session.email ?? String(values.email ?? "").trim();
    try {
      await proveFor(api, { email, password: values.password ?? "", code: String(values.code ?? "").trim(), proof: { command: asking.name, ...asking.body } });
    } catch (err) {
      setAsking((a) => ({ ...a, error: err?.line ?? String(err) }));
      return;
    }
    session.setEmail?.(email);
    setAsking(null);
    waiting.current?.resolve();
  }

  const cancel = () => {
    setAsking(null);
    waiting.current?.reject(new ApiError({ status: 0, code: "cancelled", line: "已取消" }));
  };

  const prompt = asking ? <ProofDialog asking={asking} needsEmail={!session.email} onProve={prove} onCancel={cancel} /> : null;
  return { run, prompt };
}

function ProofDialog({ asking, needsEmail, onProve, onCancel }) {
  const [form] = Form.useForm();
  const [busy, setBusy] = useState(false);
  const submit = async (values) => {
    setBusy(true);
    try {
      await onProve(values);
    } finally {
      setBusy(false);
      form.setFieldsValue({ code: "" });
    }
  };
  return (
    <Modal open title="确认是你本人" okText="确认" cancelText="取消" onOk={() => form.submit()} onCancel={onCancel} confirmLoading={busy} mask={{ closable: false }} width={420}>
      <Typography.Paragraph type="secondary" data-proof-line>
        {asking.to !== null ? proofBound(asking.to) : PROOF_WINDOW}
      </Typography.Paragraph>
      <Form form={form} layout="vertical" onFinish={submit} requiredMark={false}>
        {needsEmail ? (
          <Form.Item label="登录邮箱" name="email" rules={[{ required: true, message: "请输入登录邮箱" }]}>
            <Input autoComplete="username" />
          </Form.Item>
        ) : null}
        <Form.Item label="密码" name="password" rules={[{ required: true, message: "请输入密码" }]}>
          <Input.Password autoComplete="current-password" />
        </Form.Item>
        <Form.Item label="验证码" name="code" rules={[{ required: true, pattern: /^\s*[0-9]{6}\s*$/, message: "请输入验证器上的 6 位数字" }]}>
          <Input inputMode="numeric" autoComplete="one-time-code" maxLength={8} style={{ width: 160 }} />
        </Form.Item>
        {asking.error ? <Alert type="error" showIcon title={asking.error} /> : null}
        <button type="submit" hidden />
      </Form>
    </Modal>
  );
}
