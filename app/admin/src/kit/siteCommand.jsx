import { useRef, useState } from "react";
import { Alert, Form, Input, Modal } from "antd";
import { ApiError, newOperationId, useApi } from "./api.js";
import { PROOF_LINE } from "./copy.js";
import { useConfirmIdentity, useSession } from "./session.js";

/**
 * 模型与功能 and 供应商 try the command first. Only proof_required opens the dialog. After confirmation,
 * sending the same operation id and body lets the service replay a receipt without repeating the change.
 *
 * `run(name, input)` resolves with the receipt, or rejects with the service's refusal (an `ApiError`, its `line` the sentence to show).
 * Closing the password dialog rejects with `cancelled`. The page renders `prompt` once (the dialog).
 */
export function useSiteCommand() {
  const api = useApi();
  const session = useSession();
  const [asking, setAsking] = useState(null);
  const confirmIdentity = useConfirmIdentity();
  // Everything refused while the dialog is open goes on, or stops, together.
  const waiting = useRef([]);
  const settle = (how, value) => waiting.current.splice(0).forEach((w) => w[how](value));

  async function run(name, input) {
    const body = { operationId: newOperationId(), input, reasonCategory: "other" };
    try {
      return await api.command(name, body);
    } catch (err) {
      if (!(err instanceof ApiError) || err.code !== "proof_required") throw err;
      await new Promise((resolve, reject) => {
        waiting.current.push({ resolve, reject });
        setAsking((a) => a ?? { error: null });
      });
      return api.command(name, body);
    }
  }

  async function prove(values) {
    try {
      await confirmIdentity(values);
    } catch (err) {
      setAsking((a) => ({ ...a, error: err?.line ?? String(err) }));
      return;
    }
    setAsking(null);
    settle("resolve");
  }

  const cancel = () => {
    setAsking(null);
    settle("reject", new ApiError({ status: 0, code: "cancelled", line: "已取消" }));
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
    <Modal open title={PROOF_LINE} okText="确认" cancelText="取消" onOk={() => form.submit()} onCancel={onCancel} confirmLoading={busy} mask={{ closable: false }} width={420}>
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
