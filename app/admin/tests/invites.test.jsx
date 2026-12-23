import { describe, expect, it } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { LOST, fakeServer, receipt, signedInRoutes } from "./fake-server.js";
import { click, renderApp, type } from "./render.jsx";

/** 邀请码 (§3 A): 生成 through `invite.create` (the code shown once), 作废 through `invite.revoke`. */

const CODE = "Abcdefghij0123456789";
const LINK = `https://site.test/register#${CODE}`;
const created = (body) => receipt(body, "invite.create", { hashPrefix: "3fa9c2e1", uses: 0, maxUses: body.input.uses, expiresAt: "2026-12-12T01:00:00.000Z" }, { once: { code: CODE, link: LINK } });

describe("邀请码", () => {
  it("生成: the code is shown once beside the receipt; the invite joins the list; 作废 from its row", async () => {
    const server = fakeServer({
      ...signedInRoutes(),
      "POST /api/admin/commands/invite.create": ({ body }) => created(body),
      "POST /api/admin/commands/invite.revoke": ({ body }) => receipt(body, "invite.revoke", { hashPrefix: body.input.prefix, alreadyRevoked: false }),
    });
    renderApp(server, "/invites");
    fireEvent.click(await screen.findByRole("button", { name: "生成邀请码" }));
    const dialog = await screen.findByRole("dialog");
    type("可以注册几次", "3");
    fireEvent.click(within(dialog).getByRole("button", { name: "生成邀请码" }));
    expect(await screen.findByTestId("invite-code")).toBeTruthy();
    expect(screen.getByTestId("invite-code").textContent).toContain(CODE);
    // The link is what one sends: it stands first, and each can be copied by itself.
    expect(screen.getByTestId("invite-link").textContent).toContain(LINK);
    expect(screen.getByTestId("invite-link").compareDocumentPosition(screen.getByTestId("invite-code")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    for (const id of ["invite-link", "invite-code"]) expect(screen.getByTestId(id).querySelector(".ant-typography-copy")).toBeTruthy();
    expect(screen.getByText("把链接发给对方，打开就能注册，不用再填邀请码。链接和邀请码只显示这一次，关闭后就看不到了。")).toBeTruthy();
    expect(screen.getByText(/已生成邀请码 3fa9c2e1 · 可以注册 3 次 · .* 前有效 · 操作号 /)).toBeTruthy();
    expect(server.to("POST", "/api/admin/commands/invite.create")[0].body).toMatchObject({ input: { uses: 3, ttlHours: 72 }, reasonCategory: "trial" });

    click("完成");
    await waitFor(() => expect(screen.queryByTestId("invite-code")).toBeNull());
    // The code is gone from the page; the invite stays listed by its 编号.
    expect(document.body.textContent).not.toContain(CODE);
    const row = screen.getByText("3fa9c2e1").closest("tr");
    expect(within(row).getByText("可用")).toBeTruthy();

    fireEvent.click(within(row).getByRole("button", { name: "作废" }));
    expect(await screen.findByText("作废后这个码不能再用于注册，已注册的账号不受影响。")).toBeTruthy();
    expect(screen.getByLabelText("编号").value).toBe("3fa9c2e1");
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "作废" }));
    expect(await screen.findByText(/^已作废邀请码 3fa9c2e1 · 操作号 /)).toBeTruthy();
    expect(server.to("POST", "/api/admin/commands/invite.revoke")[0].body).toMatchObject({ input: { prefix: "3fa9c2e1" } });
    click("完成");
    await waitFor(() => expect(within(screen.getByText("3fa9c2e1").closest("tr")).getByText("已作废")).toBeTruthy());
  });

  it("at a phone's width the invite is a card — 编号, 可用次数, 有效期至, 状态, then 作废 at the bottom — and 作废 opens its dialog", async () => {
    window.innerWidth = 390;
    const server = fakeServer({ ...signedInRoutes(), "POST /api/admin/commands/invite.create": ({ body }) => created(body) });
    renderApp(server, "/invites");
    fireEvent.click(await screen.findByRole("button", { name: "生成邀请码" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "生成邀请码" }));
    expect(await screen.findByTestId("invite-code")).toBeTruthy();
    click("完成");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.querySelector(".ant-table")).toBeNull();
    const card = document.querySelector('.ant-card[data-row-key="3fa9c2e1"]');
    expect([...card.querySelectorAll(".ant-descriptions-item-label")].map((l) => l.textContent)).toEqual(["编号", "可用次数", "有效期至", "状态"]);
    fireEvent.click(within(card.querySelector(".ant-card-actions")).getByRole("button", { name: "作废" }));
    expect(await screen.findByText("作废后这个码不能再用于注册，已注册的账号不受影响。")).toBeTruthy();
    expect(screen.getByLabelText("编号").value).toBe("3fa9c2e1");
  });

  it("按编号作废: a refusal (two codes share the prefix) shows the plain line and changes nothing", async () => {
    const server = fakeServer({ ...signedInRoutes(), "POST /api/admin/commands/invite.revoke": () => ({ status: 409, json: { error: "ambiguous" } }) });
    renderApp(server, "/invites");
    fireEvent.click(await screen.findByRole("button", { name: "按编号作废" }));
    await screen.findByRole("dialog");
    type("编号", "abcdef");
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "作废" }));
    expect(await screen.findByText("这个编号对应不止一个邀请码，请多输入几位")).toBeTruthy();
  });

  it("a code whose answer was lost: the check finds the invite made, offers 「作废并重新生成」, and never shows a code it did not get", async () => {
    let n = 0;
    const server = fakeServer({
      ...signedInRoutes(),
      "POST /api/admin/commands/invite.create": ({ body }) => (++n === 1 ? LOST : { json: { receipt: created(body).json.receipt, replayed: true } }),
      "POST /api/admin/commands/invite.revoke": ({ body }) => receipt(body, "invite.revoke", { hashPrefix: body.input.prefix, alreadyRevoked: false }),
    });
    renderApp(server, "/invites");
    fireEvent.click(await screen.findByRole("button", { name: "生成邀请码" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "生成邀请码" }));
    expect(await screen.findByText("发出去了没有还不确定")).toBeTruthy();
    click("核对这次操作");
    expect(await screen.findByText(/码只在第一次回答里出现，这次没能收到/)).toBeTruthy();
    expect(screen.queryByTestId("invite-code")).toBeNull();
    click("作废并重新生成");
    expect(await screen.findByLabelText("编号")).toBeTruthy();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "作废" }));
    expect(await screen.findByText(/^已作废邀请码 3fa9c2e1/)).toBeTruthy();
    click("重新生成");
    expect(await screen.findByLabelText("可以注册几次")).toBeTruthy();
    // A new dialog is a new operation.
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "生成邀请码" }));
    await waitFor(() => expect(server.to("POST", "/api/admin/commands/invite.create")).toHaveLength(3));
    const ids = server.to("POST", "/api/admin/commands/invite.create").map((c) => c.body.operationId);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });
});
