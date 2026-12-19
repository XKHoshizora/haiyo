import { describe, expect, it } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import { Form, Input } from "antd";
import { CommandDialog } from "../src/kit/CommandDialog.jsx";
import { LOST, OWNER, fakeServer, receipt } from "./fake-server.js";
import { click, renderSignedIn, type } from "./render.jsx";

/**
 * The command dialog (docs/design/2026-12-07-admin-foundation.md §2d, §2g): form → pending →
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

describe("a normal command", () => {
  it("form → pending → receipt with 「操作号 …」; the request is the dispatcher's envelope", async () => {
    let release;
    const server = fakeServer({ "POST /api/admin/commands/invite.create": ({ body }) => new Promise((r) => (release = () => r(receipt(body, "invite.create", {})))) });
    renderSignedIn(server, <Create />);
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
  it("only the operator who sent the request can check it in this tab", async () => {
    const server = fakeServer({ "POST /api/admin/commands/invite.create": () => LOST });
    const first = renderSignedIn(server, <Create />);
    click("生成");
    expect(await screen.findByText("发出去了没有还不确定")).toBeTruthy();
    first.unmount();
    const second = renderSignedIn(server, <Create />, { operatorId: "other" });
    expect(screen.queryByText("发出去了没有还不确定")).toBeNull();
    second.unmount();
    renderSignedIn(server, <Create />);
    expect(screen.getByText("发出去了没有还不确定")).toBeTruthy();
    expect(server.to("POST", "/api/admin/commands/invite.create")).toHaveLength(1);
  });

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
    expect(JSON.parse(window.sessionStorage.getItem(`haiyo-admin.operation.${OWNER.operatorId}.invite.create.-`))).toEqual(first);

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
    window.sessionStorage.setItem(`haiyo-admin.operation.${OWNER.operatorId}.invite.create.-`, JSON.stringify(kept));
    const server = fakeServer({ "POST /api/admin/commands/invite.create": ({ body }) => receipt(body, "invite.create", {}) });
    renderSignedIn(server, <Create />);
    expect(screen.getByText("发出去了没有还不确定")).toBeTruthy();
    click("核对这次操作");
    expect(await screen.findByText("已完成 · 操作号 3333…")).toBeTruthy();
    expect(server.to("POST", "/api/admin/commands/invite.create")[0].body).toEqual(kept);
  });

  it("a money command's lost answer is checked with the same operation and amount", async () => {
    let n = 0;
    const server = fakeServer({ "POST /api/admin/commands/account.grant": ({ body }) => (++n === 1 ? LOST : receipt(body, "account.grant", { message: GRANTED })) });
    renderSignedIn(server, <Grant />);
    type("点数", "500");
    click("发放");
    expect(await screen.findByText("发出去了没有还不确定")).toBeTruthy();
    click("核对这次操作");
    expect(await screen.findByText(GRANTED)).toBeTruthy();
    const [a, b] = server.to("POST", "/api/admin/commands/account.grant");
    expect(b.body).toEqual(a.body);
  });
});

describe("a money command", () => {
  it("submits the amount and reason without a password or authenticator code", async () => {
    const server = fakeServer({ "POST /api/admin/commands/account.grant": ({ body }) => receipt(body, "account.grant", { message: GRANTED }) });
    renderSignedIn(server, <Grant />);
    type("点数", "500");
    type("工单号", "R-1");
    expect(screen.queryByLabelText("密码")).toBeNull();
    expect(screen.queryByLabelText("验证码")).toBeNull();
    click("发放");
    expect(await screen.findByText(GRANTED)).toBeTruthy();
    expect(server.calls.map((c) => c.path)).toEqual(["/api/admin/commands/account.grant"]);
    expect(server.calls[0].body).toMatchObject({ input: { principalId: PERSON, points: "500" }, caseRef: "R-1" });
  });
});

function fireReason(label) {
  screen.getByLabelText(label).click();
}
