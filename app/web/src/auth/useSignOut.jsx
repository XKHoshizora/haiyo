import React, { useState } from "react";
import { Btn, Modal } from "../ui/primitives.jsx";

/**
 * What signs the account out, asked about once wherever it is offered (设置, the page that asks for the terms): `ask()`, and the `dialog` to
 * draw. `signOut()` → {ok}. `unsent()`: whether something of mine is not sent and may go with it: said only then. (May: a draft is there again
 * when the same person signs in again in this tab; a message still on its way is not.)
 */
export function useSignOut({ signOut, unsent }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const close = () => !busy && setAsking(false);
  const leave = async () => {
    setBusy(true);
    setFailed(false);
    const result = await signOut();
    if (result.ok) return;
    setBusy(false);
    setFailed(true);
  };
  const dialog = asking && (
    <Modal
      title="退出登录？"
      onClose={close}
      locked={busy}
      footer={
        <>
          <Btn data-autofocus onClick={close} disabled={busy}>取消</Btn>
          <Btn variant="danger" onClick={leave} disabled={busy}>{busy ? "退出中…" : "退出登录"}</Btn>
        </>
      }
    >
      {unsent() && <p>还没发出的内容可能会丢失。</p>}
      {failed && <p className="field-msg" role="alert">退出登录失败，请检查网络后重试</p>}
    </Modal>
  );
  const ask = () => {
    setFailed(false);
    setAsking(true);
  };
  return { ask, dialog };
}
