import { describe, expect, it, vi } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import { Form, Input } from "antd";
import { CommandDialog } from "../src/kit/CommandDialog.jsx";
import { LOST, fakeServer, receipt } from "./fake-server.js";
import { EMAIL, click, renderSignedIn, type } from "./render.jsx";

/**
 * The command dialog (docs/design/2026-12-07-admin-foundation.md §2d, §2g): form → step-up proof when the window has expired → pending →
 * receipt or the refusal's line; a lost answer is never re-sent by itself and is checked under the SAME operation id and body.
 */

const PERSON = "22222222-2222-4222-8222-222222222222";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const GRANTED = "已发放 500 点 · @mika 现在有 1012 点 · 操作号 7f3a…";

function Grant(props) {
  return (
    <CommandDialog
      command="account.grant"
      danger="money"
      target={PERSON}
      title="给 @mika 发放点数"
      initialValues={{ points: "" }}
      fields={
        <Form.Item label="点数" name="points">
          <Input />
        </Form.Item>
      }
      toInput={(v) => (v.points ? { principalId: PERSON, points: v.points } : null)}
      submitText={() => "发放"}
      receiptLine={(r) => r.receipt.result.message}
      onClose={() => {}}
      {...props}
    />
  );
}

function Create(props) {
  return <CommandDialog command="invite.create" title="生成邀请码" toInput={() => ({ uses: 1, ttlHours: 72 })} submitText={() => "生成"} onClose={() => {}} {...props} />;
}

const stepUp = () => ({
  "POST /api/admin/auth/sign-in/email": () => ({ json: { twoFactorRedirect: true, twoFactorMethods: ["totp"] } }),
  "POST /api/admin/auth/two-factor/verify-totp": () => ({ json: { user: { id: "login-1" } } }),
});

const prove = () => {
  type("密码", "owner-password-0001");
  type("验证码", "123456");
};

describe("a normal command", () => {
  it("form → pending → receipt with 「操作号 …」; the request is the dispatcher's envelope and no proof is asked", async () => {
    let release;
    const server = fakeServer({ "POST /api/admin/commands/invite.create": ({ body }) => new Promise((r) => (release = () => r(receipt(body, "invite.create", {})))) });
    renderSignedIn(server, <Create />);
    expect(screen.queryByTestId("proof")).toBeNull();
    fireReason("测试");
    type("工单号", "R-1205-3");
    click("生成");
    // Pending: sent once, the button busy, nothing else to press but to wait.
    await waitFor(() => expect(server.to("POST", "/api/admin/commands/invite.create")).toHaveLength(1));
    expect(screen.getByRole("button", { name: "取消" }).disabled).toBe(true);
    const [sent] = server.to("POST", "/api/admin/commands/invite.create");
    expect(sent.body).toEqual({ operationId: expect.stringMatching(UUID), input: { uses: 1, ttlHours: 72 }, reasonCategory: "test", caseRef: "R-1205-3" });
    expect(sent.init).toMatchObject({ credentials: "same-origin", redirect: "manual" });
    await act(async () => release());
    expect(await screen.findByText(`已完成 · 操作号 ${sent.body.operationId.slice(0, 4)}…`)).toBeTruthy();
    expect(server.to("POST", "/api/admin/auth/sign-in/email")).toHaveLength(0);
    expect(window.sessionStorage.length).toBe(0);
  });

  it("a refusal shows the service's line and leaves the form; trying again keeps the same operation id", async () => {
    const server = fakeServer({ "POST /api/admin/commands/invite.create": () => ({ status: 429, json: { error: "rate_limited" } }) });
    renderSignedIn(server, <Create />);
    click("生成");
    expect(await screen.findByText("操作太频繁了，请过一分钟再试")).toBeTruthy();
    click("生成");
    await waitFor(() => expect(server.to("POST", "/api/admin/commands/invite.create")).toHaveLength(2));
    const [a, b] = server.to("POST", "/api/admin/commands/invite.create");
    expect(b.body.operationId).toBe(a.body.operationId);
  });
});

describe("a lost answer", () => {
  it("shows 「发出去了没有还不确定」, sends nothing by itself, and 核对 sends the SAME request (same operation id and body)", async () => {
    let n = 0;
    const server = fakeServer({ "POST /api/admin/commands/invite.create": ({ body }) => (++n === 1 ? LOST : { json: { ...receipt(body, "invite.create", {}).json, replayed: true } }) });
    renderSignedIn(server, <Create />);
    click("生成");
    expect(await screen.findByText("发出去了没有还不确定")).toBeTruthy();
    // Nothing re-sent by itself, the form is gone (nothing to edit), and the request is kept across a reload.
    await new Promise((r) => setTimeout(r, 50));
    expect(server.to("POST", "/api/admin/commands/invite.create")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "生成" })).toBeNull();
    const first = server.to("POST", "/api/admin/commands/invite.create")[0].body;
    expect(JSON.parse(window.sessionStorage.getItem("haiyo-admin.operation.invite.create.-"))).toEqual(first);

    click("核对这次操作");
    expect(await screen.findByText(/这次操作之前已经完成/)).toBeTruthy();
    const calls = server.to("POST", "/api/admin/commands/invite.create");
    expect(calls).toHaveLength(2);
    expect(calls[1].body).toEqual(first);
    expect(window.sessionStorage.length).toBe(0);
  });

  it("a gateway's 502 page is a lost answer too, not a refusal", async () => {
    const server = fakeServer({ "POST /api/admin/commands/invite.create": () => ({ status: 502, json: undefined }) });
    renderSignedIn(server, <Create />);
    click("生成");
    expect(await screen.findByText("发出去了没有还不确定")).toBeTruthy();
  });

  it("after a reload during the wait, the dialog opens on 「发出去了没有还不确定」 and checks exactly what was sent", async () => {
    const kept = { operationId: "33333333-3333-4333-8333-333333333333", input: { uses: 2, ttlHours: 24 }, reasonCategory: "other" };
    window.sessionStorage.setItem("haiyo-admin.operation.invite.create.-", JSON.stringify(kept));
    const server = fakeServer({ "POST /api/admin/commands/invite.create": ({ body }) => receipt(body, "invite.create", {}) });
    renderSignedIn(server, <Create />);
    expect(screen.getByText("发出去了没有还不确定")).toBeTruthy();
    click("核对这次操作");
    expect(await screen.findByText("已完成 · 操作号 3333…")).toBeTruthy();
    expect(server.to("POST", "/api/admin/commands/invite.create")[0].body).toEqual(kept);
  });

  it("a money command's lost answer is checked without a second proof", async () => {
    let n = 0;
    const server = fakeServer({ ...stepUp(), "POST /api/admin/commands/account.grant": ({ body }) => (++n === 1 ? LOST : receipt(body, "account.grant", { message: GRANTED })) });
    renderSignedIn(server, <Grant />);
    type("点数", "500");
    prove();
    click("发放");
    expect(await screen.findByText("发出去了没有还不确定")).toBeTruthy();
    click("核对这次操作");
    expect(await screen.findByText(GRANTED)).toBeTruthy();
    expect(server.to("POST", "/api/admin/auth/two-factor/verify-totp")).toHaveLength(1);
    const [a, b] = server.to("POST", "/api/admin/commands/account.grant");
    expect(b.body).toEqual(a.body);
  });
});

describe("the step-up proof (money)", () => {
  it("brings back the fields at expiry while the dialog stays open", () => {
    vi.useFakeTimers();
    try {
      renderSignedIn(fakeServer(), <Grant />, { proofUntil: new Date(Date.now() + 60_000).toISOString() });
      type("点数", "500");
      act(() => vi.advanceTimersByTime(59_999));
      expect(screen.queryByTestId("proof")).toBeNull();
      act(() => vi.advanceTimersByTime(1));
      expect(screen.getByTestId("proof")).toBeTruthy();
      expect(screen.getByLabelText("点数").value).toBe("500");
    } finally {
      vi.useRealTimers();
    }
  });

  it("hides the fields while the session proof is current, even when the input changes", async () => {
    const server = fakeServer({ "POST /api/admin/commands/account.grant": ({ body }) => receipt(body, "account.grant", { message: GRANTED }) });
    renderSignedIn(server, <Grant />, { proofUntil: new Date(Date.now() + 60_000).toISOString() });
    expect(screen.queryByTestId("proof")).toBeNull();
    type("点数", "400");
    type("点数", "500");
    type("工单号", "R-1");
    expect(screen.queryByLabelText("密码")).toBeNull();
    expect(screen.queryByLabelText("验证码")).toBeNull();
    click("发放");
    expect(await screen.findByText(GRANTED)).toBeTruthy();
    expect(server.to("POST", "/api/admin/auth/sign-in/email")).toHaveLength(0);
  });

  it("shows the same prompt after expiry and sends only the code to verify-totp", async () => {
    const server = fakeServer({ ...stepUp(), "POST /api/admin/commands/account.grant": ({ body }) => receipt(body, "account.grant", { message: GRANTED }) });
    renderSignedIn(server, <Grant />, { proofUntil: new Date(Date.now() - 1000).toISOString() });
    expect(screen.getByText("确认是你本人。接下来 6 小时内不再问。")).toBeTruthy();
    type("点数", "500");
    prove();
    click("发放");
    expect(await screen.findByText(GRANTED)).toBeTruthy();
    expect(server.to("POST", "/api/admin/auth/sign-in/email")[0].body.email).toBe(EMAIL);
    expect(server.to("POST", "/api/admin/auth/two-factor/verify-totp")[0].body).toEqual({ code: "123456" });
  });

  it("proof_required overrides the browser clock and keeps the key in the form alone for the same operation", async () => {
    let n = 0;
    const server = fakeServer({
      ...stepUp(),
      "POST /api/admin/commands/secret.set": ({ body }) => ++n === 1 ? { status: 403, json: { error: "proof_required", message: "验证码不对或已过期，请重新输入" } } : receipt(body, "secret.set", {}),
    });
    renderSignedIn(server, <CommandDialog command="secret.set" danger="site-key" title="更换" secretFields={["value"]}
      fields={<Form.Item label="密钥" name="value"><Input.Password /></Form.Item>}
      toInput={({ value }) => ({ value, slot: "test" })} submitText={() => "保存"} onClose={() => {}} />,
      { proofUntil: new Date(Date.now() + 60_000).toISOString() });
    type("密钥", "typed-test-value");
    type("工单号", "R-1");
    expect(screen.queryByTestId("proof")).toBeNull();
    click("保存");
    await screen.findByTestId("proof");
    expect(screen.queryByText("验证码不对或已过期，请重新输入")).toBeNull();
    expect(screen.getByLabelText("密钥").value === "typed-test-value").toBe(true);
    expect(screen.getByLabelText("工单号").value).toBe("R-1");
    expect(window.sessionStorage.length).toBe(0);
    prove();
    click("保存");
    await screen.findByText(/已完成 · 操作号/);
    const [first, retry] = server.to("POST", "/api/admin/commands/secret.set");
    expect(retry.body.operationId).toBe(first.body.operationId);
    expect(retry.body.input.value === "typed-test-value").toBe(true);
    expect(screen.getByLabelText("密钥").value).toBe("");
  });

  it("a wrong code is the sign-in's refusal: the command is not sent", async () => {
    const server = fakeServer({ ...stepUp(), "POST /api/admin/auth/two-factor/verify-totp": () => ({ status: 401, json: { error: "invalid_code" } }) });
    renderSignedIn(server, <Grant />);
    type("点数", "500");
    prove();
    click("发放");
    expect(await screen.findByText("验证码不对或已过期，请重新输入")).toBeTruthy();
    expect(server.to("POST", "/api/admin/commands/account.grant")).toHaveLength(0);
    expect(screen.getByTestId("proof")).toBeTruthy();
  });

  it("the service's 「proof_required」 asks for the proof again even for the same request", async () => {
    const server = fakeServer({ ...stepUp(), "POST /api/admin/commands/account.grant": () => ({ status: 403, json: { error: "proof_required", message: "验证码不对或已过期，请重新输入" } }) });
    renderSignedIn(server, <Grant />);
    type("点数", "500");
    prove();
    click("发放");
    await waitFor(() => expect(server.to("POST", "/api/admin/commands/account.grant")).toHaveLength(1));
    await waitFor(() => expect(screen.getByRole("button", { name: "取消" }).disabled).toBe(false));
    expect(screen.getByTestId("proof")).toBeTruthy();
  });

  it("asks for the sign-in address too when the page does not know it (after a reload)", async () => {
    const server = fakeServer({ ...stepUp(), "POST /api/admin/commands/account.grant": ({ body }) => receipt(body, "account.grant", { message: GRANTED }) });
    renderSignedIn(server, <Grant />, { email: null });
    type("点数", "500");
    type("登录邮箱", "owner@example.test");
    prove();
    click("发放");
    expect(await screen.findByText(GRANTED)).toBeTruthy();
    expect(server.to("POST", "/api/admin/auth/sign-in/email")[0].body.email).toBe("owner@example.test");
  });
});

function fireReason(label) {
  screen.getByLabelText(label).click();
}
