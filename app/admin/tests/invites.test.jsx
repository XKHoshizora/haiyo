import { describe, expect, it } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { LOST, fakeServer, receipt, signedInRoutes } from "./fake-server.js";
import { click, renderApp, type } from "./render.jsx";
import { formatTime } from "../src/kit/format.js";

/** 邀请码 (§3 A): 生成 through `invite.create` (the code shown once), 作废 through `invite.revoke`; the list is the service's (`GET /api/admin/invites`). */

const CODE = "Abcdefghij0123456789";
const LINK = `https://site.test/register#${CODE}`;
const created = (body) => receipt(body, "invite.create", { hashPrefix: "3fa9c2e1", uses: 0, maxUses: body.input.uses, expiresAt: "2026-12-12T01:00:00.000Z" }, { once: { code: CODE, link: LINK } });

/** An invite as the service lists it. */
const invite = (hashPrefix, over = {}) => ({ hashPrefix, uses: 0, maxUses: 1, expiresAt: "2099-01-01T00:00:00.000Z", createdAt: "2026-12-09T01:00:00.000Z", revoked: false, by: "所有者", ...over });
/** The service with `held` invites: one made joins them, one voided stays, marked. */
function invitesServer(held = [], routes = {}) {
  return fakeServer({
    ...signedInRoutes(),
    "GET /api/admin/invites": () => ({ json: { invites: held } }),
    "POST /api/admin/commands/invite.create": ({ body }) => {
      held = [invite("3fa9c2e1", { maxUses: body.input.uses }), ...held];
      return created(body);
    },
    "POST /api/admin/commands/invite.revoke": ({ body }) => {
      held = held.map((i) => (i.hashPrefix.startsWith(body.input.prefix) ? { ...i, revoked: true } : i));
      return receipt(body, "invite.revoke", { hashPrefix: body.input.prefix, alreadyRevoked: false });
    },
    ...routes,
  });
}

describe("邀请码", () => {
  it("lists what the service holds, whoever made it and before this page was opened: how often used, its state, when and by whom made; only a usable one offers 作废", async () => {
    const server = invitesServer([
      invite("aaaa1111", { uses: 1, maxUses: 3 }),
      invite("bbbb2222", { uses: 1, by: "小林" }),
      invite("cccc3333", { expiresAt: "2026-01-01T00:00:00.000Z", by: null }),
      invite("dddd4444", { revoked: true, uses: 1 }),
    ]);
    renderApp(server, "/invites");
    const cells = async (prefix) => [...(await screen.findByText(prefix)).closest("tr").querySelectorAll("td")].map((td) => td.textContent);
    const made = formatTime("2026-12-09T01:00:00.000Z");
    const till = formatTime("2099-01-01T00:00:00.000Z");
    expect(await cells("aaaa1111")).toEqual(["aaaa1111", "可用", "1 / 3", till, made, "所有者", "作废"]);
    expect(await cells("bbbb2222")).toEqual(["bbbb2222", "已用完", "1 / 1", till, made, "小林", ""]);
    expect(await cells("cccc3333")).toEqual(["cccc3333", "已过期", "0 / 1", formatTime("2026-01-01T00:00:00.000Z"), made, "", ""]);
    expect(await cells("dddd4444")).toEqual(["dddd4444", "已作废", "1 / 1", till, made, "所有者", ""]);
    expect(document.body.textContent).toContain("这里是最近生成的 50 个邀请码。码只在生成时显示一次，这里只有它的编号。");
  });

  it("a site without any says so; a list that could not be read says that instead, with 重试", async () => {
    let down = true;
    const server = invitesServer([], { "GET /api/admin/invites": () => (down ? { status: 503, json: { error: "busy" } } : { json: { invites: [] } }) });
    renderApp(server, "/invites");
    const again = await screen.findByRole("button", { name: /重\s*试/ });
    expect(screen.queryByText("还没有邀请码")).toBeNull();
    down = false;
    fireEvent.click(again);
    expect(await screen.findByText("还没有邀请码")).toBeTruthy();
  });

  it("a code shown once is not lost to Escape, to a press outside or to a cross: only 完成 closes it", async () => {
    const server = invitesServer();
    renderApp(server, "/invites");
    fireEvent.click(await screen.findByRole("button", { name: "生成邀请码" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "生成邀请码" }));
    const code = await screen.findByTestId("invite-code");
    fireEvent.keyDown(code, { key: "Escape", code: "Escape", keyCode: 27 });
    fireEvent.keyDown(window, { key: "Escape", code: "Escape", keyCode: 27 });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByTestId("invite-code")).toBeTruthy();
    fireEvent.mouseDown(document.querySelector(".ant-modal-wrap"));
    fireEvent.click(document.querySelector(".ant-modal-wrap"));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByTestId("invite-code")).toBeTruthy();
    expect(within(screen.getByRole("dialog")).queryByRole("button", { name: "Close" })).toBeNull();
    click("完成");
    await waitFor(() => expect(screen.queryByTestId("invite-code")).toBeNull());
  });

  it("生成: the code is shown once beside the receipt; the invite joins the list; 作废 from its row", async () => {
    const server = invitesServer();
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
    const row = (await screen.findByText("3fa9c2e1")).closest("tr");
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

  it("at a phone's width the invite is a card — 编号, 状态, 已用次数, 有效期至, 生成时间, 生成人, then 作废 at the bottom — and 作废 opens its dialog", async () => {
    window.innerWidth = 390;
    renderApp(invitesServer([invite("3fa9c2e1")]), "/invites");
    expect(await screen.findByText("3fa9c2e1")).toBeTruthy();
    expect(document.querySelector(".ant-table")).toBeNull();
    const card = document.querySelector('.ant-card[data-row-key="3fa9c2e1"]');
    expect([...card.querySelectorAll(".ant-descriptions-item-label")].map((l) => l.textContent)).toEqual(["编号", "状态", "已用次数", "有效期至", "生成时间", "生成人"]);
    fireEvent.click(within(card.querySelector(".ant-card-actions")).getByRole("button", { name: "作废" }));
    expect(await screen.findByText("作废后这个码不能再用于注册，已注册的账号不受影响。")).toBeTruthy();
    expect(screen.getByLabelText("编号").value).toBe("3fa9c2e1");
  });

  it("按编号作废: a refusal (two codes share the prefix) shows the plain line and changes nothing", async () => {
    const server = invitesServer([], { "POST /api/admin/commands/invite.revoke": () => ({ status: 409, json: { error: "ambiguous" } }) });
    renderApp(server, "/invites");
    fireEvent.click(await screen.findByRole("button", { name: "按编号作废" }));
    await screen.findByRole("dialog");
    type("编号", "abcdef");
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "作废" }));
    expect(await screen.findByText("这个编号对应不止一个邀请码，请多输入几位")).toBeTruthy();
  });

  it("a code whose answer was lost: the check finds the invite made, offers 「作废并重新生成」, and never shows a code it did not get", async () => {
    let n = 0;
    const server = invitesServer([], {
      "POST /api/admin/commands/invite.create": ({ body }) => (++n === 1 ? LOST : { json: { receipt: created(body).json.receipt, replayed: true } }),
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
