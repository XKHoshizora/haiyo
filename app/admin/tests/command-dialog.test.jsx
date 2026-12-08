import { describe, expect, it } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import { Form, Input } from "antd";
import { CommandDialog } from "../src/kit/CommandDialog.jsx";
import { LOST, fakeServer, receipt } from "./fake-server.js";
import { EMAIL, click, renderSignedIn, type } from "./render.jsx";

/**
 * The command dialog (docs/design/2026-12-07-admin-foundation.md §2d, §2g): form → step-up proof bound to the request → pending →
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

  it("a money command's lost answer is checked without a second proof (the first one was made for this very request)", async () => {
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
  it("is a fresh password + code sign-in made for exactly the request that follows; asked again when the input changes, not when it does not", async () => {
    let n = 0;
    const server = fakeServer({
      ...stepUp(),
      "POST /api/admin/commands/account.grant": ({ body }) =>
        ++n <= 2 ? { status: 409, json: { error: "over_ceiling", left: "450", message: "这个数超过了今天还能发放的 450 点" } } : receipt(body, "account.grant", { message: GRANTED }),
    });
    renderSignedIn(server, <Grant />);
    expect(screen.getByTestId("proof")).toBeTruthy();
    expect(screen.getByText("为了安全，请再确认一次是你：")).toBeTruthy();
    type("点数", "500");
    prove();
    click("发放");
    expect(await screen.findByText("这个数超过了今天还能发放的 450 点")).toBeTruthy();

    const [signIn] = server.to("POST", "/api/admin/auth/sign-in/email");
    expect(signIn.body).toEqual({ email: EMAIL, password: "owner-password-0001" });
    const [verify] = server.to("POST", "/api/admin/auth/two-factor/verify-totp");
    const [sent] = server.to("POST", "/api/admin/commands/account.grant");
    expect(sent.body).toEqual({ operationId: expect.stringMatching(UUID), input: { principalId: PERSON, points: "500" }, reasonCategory: "trial" });
    expect(verify.body).toEqual({ code: "123456", proof: { command: "account.grant", ...sent.body } });

    // The same request again: the proof made for it still holds (a refusal spent nothing), so none is asked.
    expect(screen.queryByTestId("proof")).toBeNull();
    click("发放");
    await waitFor(() => expect(server.to("POST", "/api/admin/commands/account.grant")).toHaveLength(2));
    expect(server.to("POST", "/api/admin/auth/two-factor/verify-totp")).toHaveLength(1);

    // Another amount: another request, so another proof — the fields come back, and nothing is sent without them.
    type("点数", "400");
    expect(screen.getByTestId("proof")).toBeTruthy();
    click("发放");
    expect(await screen.findByText("请输入密码")).toBeTruthy();
    expect(server.to("POST", "/api/admin/auth/sign-in/email")).toHaveLength(1);
    prove();
    click("发放");
    expect(await screen.findByText(GRANTED)).toBeTruthy();
    const verifies = server.to("POST", "/api/admin/auth/two-factor/verify-totp");
    expect(verifies).toHaveLength(2);
    const last = server.to("POST", "/api/admin/commands/account.grant").at(-1);
    expect(last.body).toEqual({ ...sent.body, input: { principalId: PERSON, points: "400" } });
    expect(verifies[1].body.proof).toEqual({ command: "account.grant", ...last.body });
  });

  it("a changed reason or case reference is another request too", async () => {
    const server = fakeServer({ ...stepUp(), "POST /api/admin/commands/account.grant": () => ({ status: 409, json: { error: "over_ceiling", left: "0", message: "这个数超过了今天还能发放的 0 点" } }) });
    renderSignedIn(server, <Grant />);
    type("点数", "500");
    prove();
    click("发放");
    expect(await screen.findByText("这个数超过了今天还能发放的 0 点")).toBeTruthy();
    expect(screen.queryByTestId("proof")).toBeNull();
    type("工单号", "R-1");
    expect(screen.getByTestId("proof")).toBeTruthy();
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
    expect(await screen.findByText("验证码不对或已过期，请重新输入")).toBeTruthy();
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
