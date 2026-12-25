import { useRef, useState } from "react";
import { Alert, Button, Form, Input, Modal, Radio, Result, Spin, Typography } from "antd";
import { newOperationId, useApi } from "./api.js";
import { useSession } from "./session.js";
import { CASE_REF, CASE_REF_HINT, CHECKING, REASONS, RETYPE_SECRET, UNCERTAIN, operationShort } from "./copy.js";

/**
 * One command, end to end (docs/design/2026-12-07-admin-foundation.md §2c, §2g, §3). The form submits once, waits,
 * then shows the receipt (「操作号 …」) or the refusal's line.
 *
 * - The operation id is made when the dialog first submits and kept until a receipt is shown: in memory, and in `sessionStorage`
 *   while an answer is awaited, so a reload during the wait still knows what was sent. A refusal keeps it (the service rolled the
 *   binding back with everything else); a new dialog is a new operation.
 * - A lost answer (the network, a gateway, a 5xx) shows 「发出去了没有还不确定」: the form is locked, and the operator's 「核对」 sends
 *   the SAME request again — the same operation id and body, which the service answers with the stored receipt if the first one
 *   committed and runs once if it never arrived (§2g "A retry after a lost answer never pays twice"). Nothing is ever re-sent by itself,
 *   and never under a new operation id.
 * - A receipt with something shown once beside it (`once`: an invite's code) closes by its button alone, never by Escape or a cross.
 * - A field the operator types that must never be kept (`secretFields`: a key typed into `secret.set`, docs/design/2026-12-09-admin-
 *   external-services.md revision 2 §1) stays in memory alone. A lost answer can be checked in this tab. After a reload the value
 *   is gone, so the dialog asks for it again and sends it under a NEW
 *   operation id — the service replays an operation by its id and the kept fields alone, so a value retyped under the old id would get
 *   the first request's receipt while the first value (if it arrived) stays in place; a new id stores what was typed now, whatever
 *   happened to the first. A receipt or a refusal clears the secret and its component fields (push's key id and .p8).
 */

const STORE_PREFIX = "haiyo-admin.operation.";

const storeKey = (operatorId, command, target) => `${STORE_PREFIX}${operatorId}.${command}.${target ?? "-"}`;
function readStored(key) {
  try {
    const raw = window.sessionStorage.getItem(key);
    return raw === null ? null : JSON.parse(raw);
  } catch {
    return null;
  }
}
function writeStored(key, body) {
  try {
    window.sessionStorage.setItem(key, JSON.stringify(body));
  } catch {
    // storage unavailable: the operation id is still kept in memory
  }
}
function clearStored(key) {
  try {
    window.sessionStorage.removeItem(key);
  } catch {
    // nothing kept
  }
}

/**
 * Forgets the request of `command` on `target` kept while its answer was awaited, when the screen knows that what it asked has been
 * done (an account found disabled already): a later dialog then starts afresh instead of offering to check — and replay — it.
 */
export const forgetKept = (operatorId, command, target) => clearStored(storeKey(operatorId, command, target));

/** Only nonsecret fields may survive a reload. */
function withoutSecrets(body, secretFields) {
  if (secretFields.length === 0) return body;
  return { ...body, input: Object.fromEntries(Object.entries(body.input).filter(([k]) => !secretFields.includes(k))) };
}

/** The command request a form makes: `{operationId, input, reasonCategory, caseRef?}`, or null while the input is not complete. */
function requestOf(values, operationId, toInput, fixedReason) {
  let input;
  try {
    input = toInput(values);
  } catch {
    return null;
  }
  if (input === null || input === undefined) return null;
  const caseRef = fixedReason ? "" : String(values.caseRef ?? "").trim();
  return { operationId, input, reasonCategory: fixedReason ?? values.reasonCategory, ...(caseRef === "" ? {} : { caseRef }) };
}

export function CommandDialog(props) {
  const { operatorId } = useSession();
  const key = storeKey(operatorId, props.command, props.target);
  // A change of operator in the same tab must also discard the previous form and any pending request in memory.
  return <CommandForm key={key} storageKey={key} {...props} />;
}

function CommandForm({
  storageKey: key,
  command,
  danger = "normal",
  reasons = REASONS,
  title,
  initialValues = {},
  fields = null,
  toInput,
  preview = null,
  consequence = null,
  submitText = () => "确定",
  receiptLine = (r) => `已完成 · ${operationShort(r.receipt.operationId)}`,
  receiptExtra = null,
  onReceipt = () => {},
  onClose,
  fixedReason = null,
  secretFields = [],
  clearFields = secretFields,
}) {
  const api = useApi();
  const [form] = Form.useForm();
  // The form's first values, fixed for the dialog's life (a new dialog is a new operation).
  const [start] = useState(() => ({ reasonCategory: "trial", caseRef: "", ...initialValues }));
  const [values, setValues] = useState(start);
  // A request still awaiting its answer when the page was left. Without its secret fields it cannot be checked: typed again, sent anew.
  const [kept] = useState(() => readStored(key));
  const [retyping, setRetyping] = useState(() => kept !== null && secretFields.length > 0);
  const [phase, setPhase] = useState(() => (kept !== null && !retyping ? "uncertain" : "form"));
  const [pending, setPending] = useState(() => (retyping ? null : kept));
  const [refusal, setRefusal] = useState(null);
  const [answer, setAnswer] = useState(null);
  const operationRef = useRef(retyping ? null : (kept?.operationId ?? null));

  async function send(body, checking = false) {
    // Kept for a reload: never a secret field (the whole request, secrets included, is in memory alone: `pending`).
    writeStored(key, withoutSecrets(body, secretFields));
    setRetyping(false);
    setPending(body);
    setRefusal(null);
    setPhase(checking ? "checking" : "pending");
    const blankTyped = () => {
      if (clearFields.length === 0) return;
      const blank = Object.fromEntries(clearFields.map((f) => [f, ""]));
      form.setFieldsValue(blank);
      setValues((v) => ({ ...v, ...blank }));
    };
    try {
      const r = await api.command(command, body);
      clearStored(key);
      setPending(null);
      blankTyped();
      setAnswer(r);
      setPhase("receipt");
      onReceipt(r);
    } catch (err) {
      if (err?.uncertain) {
        setPhase("uncertain");
        return;
      }
      // A definite answer: nothing of this request committed (the service rolled it back whole).
      clearStored(key);
      setPending(null);
      blankTyped();
      setRefusal(err?.line ?? String(err));
      setPhase("form");
    }
  }

  async function submit(all) {
    setRefusal(null);
    const operationId = (operationRef.current ??= newOperationId());
    const body = requestOf(all, operationId, toInput, fixedReason);
    if (body === null) return;
    await send(body);
  }

  const busy = phase === "pending" || phase === "checking";
  const locked = phase === "uncertain" || phase === "checking";

  /** Nothing but a button of the dialog closes it now: a request is on its way, or it shows what will not be shown again. */
  const held = busy || (phase === "receipt" && Boolean(answer.once));

  let footer;
  if (phase === "receipt") footer = [<Button key="close" type="primary" onClick={onClose}>完成</Button>];
  else if (locked) {
    footer = [
      <Button key="close" onClick={onClose} disabled={phase === "checking"}>关闭</Button>,
      <Button key="check" type="primary" loading={phase === "checking"} onClick={() => send(pending, true)}>核对这次操作</Button>,
    ];
  } else {
    footer = [
      <Button key="cancel" onClick={onClose} disabled={busy}>取消</Button>,
      <Button key="submit" type="primary" danger={danger !== "normal"} loading={busy} onClick={() => form.submit()}>{submitText(values)}</Button>,
    ];
  }

  return (
    <Modal open title={title} onCancel={held ? undefined : onClose} closable={!held} mask={{ closable: false }} footer={footer} width={560}>
      {phase === "receipt" ? (
        <Result
          status="success"
          title={receiptLine(answer)}
          subTitle={answer.replayed ? `这次操作之前已经完成，这是它的记录 · ${operationShort(answer.receipt.operationId)}` : undefined}
          extra={receiptExtra ? receiptExtra(answer) : null}
        />
      ) : null}
      {locked ? (
        <Alert type="warning" showIcon title={phase === "checking" ? CHECKING : UNCERTAIN} description={`请点「核对这次操作」：会用同一个操作号去查，已经完成的不会再做一次。${pending ? ` ${operationShort(pending.operationId)}` : ""}`} />
      ) : null}
      {/* The form stays mounted (hidden while locked or done), so what the operator typed is still there after a check's refusal. */}
      <div style={phase === "receipt" || locked ? { display: "none" } : undefined}>
        {retyping ? <Alert type="warning" showIcon title={RETYPE_SECRET} style={{ marginBottom: 16 }} /> : null}
        <Spin spinning={busy} description="正在提交……">
          <Form form={form} layout="vertical" initialValues={start} onValuesChange={(_, all) => setValues(all)} onFinish={submit} disabled={busy} requiredMark={false}>
            {fields}
            {fixedReason ? null : (
              <>
                <Form.Item label="原因" name="reasonCategory" rules={[{ required: true, message: "请选择原因" }]}>
                  <Radio.Group options={reasons} />
                </Form.Item>
                <Form.Item label="工单号" name="caseRef" extra={CASE_REF_HINT} rules={[{ pattern: CASE_REF, message: CASE_REF_HINT }]}>
                  <Input maxLength={32} autoComplete="off" />
                </Form.Item>
              </>
            )}
            {preview ? <div style={{ marginBottom: 12 }}>{preview(values)}</div> : null}
            {consequence ? (
              <Typography.Paragraph type="secondary">{typeof consequence === "function" ? consequence(values) : consequence}</Typography.Paragraph>
            ) : null}
            {refusal ? <Alert type="error" showIcon title={refusal} /> : null}
          </Form>
        </Spin>
      </div>
    </Modal>
  );
}
