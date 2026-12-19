import { expect, it } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { fakeServer, receipt, signedInRoutes } from "./fake-server.js";
import { click, renderApp, type } from "./render.jsx";

const operators = ["active", "active", "pending", "disabled"].map((state, i) => ({
  id: "id-" + i, name: "Operator " + i, email: i + "@example.test", state, addedAt: "2026-12-19T01:02:03Z", me: i === 0,
}));

function openPage(command) {
  const server = fakeServer({
    ...signedInRoutes(["operators.manage"]),
    "GET /api/admin/operators": () => ({ json: { operators } }),
    ["POST /api/admin/commands/" + command]: ({ body }) => receipt(body, command, { operatorId: body.input.operatorId ?? "new" }),
  });
  renderApp(server, "/operators");
  return server;
}

it("lists administrators and offers actions by state, with none for me", async () => {
  openPage();
  // (The first test of the file also loads the page's code: on a busy machine that takes longer than the default second.)
  await screen.findByText(operators[0].email, {}, { timeout: 5000 });
  expect(screen.getByRole("menuitem", { name: "管理员" })).toBeTruthy();
  expect(screen.getByText("目前只有所有者可以使用后台功能")).toBeTruthy();
  expect(screen.getByRole("columnheader", { name: "添加时间" })).toBeTruthy();
  const actions = [[], ["停用", "重置"], ["重新发送设置邮件", "停用"], ["恢复"]];
  operators.forEach((op, i) => {
    const row = within(screen.getByText(op.email).closest("tr"));
    expect(row.getByText(op.name)).toBeTruthy();
    expect(row.getByText(["正常", "正常", "还没设置密码", "已停用"][i])).toBeTruthy();
    if (op.me) expect(row.getByText("我")).toBeTruthy();
    expect(row.queryAllByRole("button").map(b => b.textContent)).toEqual(actions[i]);
  });
});

it("shows the power being granted and the exact normalized destination before adding", async () => {
  const server = openPage("operator.add");
  fireEvent.click(await screen.findByRole("button", { name: "添加管理员" }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByText("新管理员和你一样，可以发放点数、更换密钥、处理举报、添加和停用管理员。添加后会给这个邮箱发一封设置密码的邮件，每一步操作都会记录，并发邮件通知所有管理员。")).toBeTruthy();
  type("登录邮箱", "  New@EXAMPLE.TEST ");
  type("姓名", "  New  ");
  expect(dialog.getByText("new@example.test")).toBeTruthy();
  expect(dialog.queryByText("原因")).toBeNull();
  fireEvent.click(dialog.getByRole("button", { name: "添加管理员" }));
  await screen.findByRole("button", { name: "完成" });
  expect(server.to("POST", "/api/admin/commands/operator.add")[0].body).toMatchObject({ input: { email: "new@example.test", name: "New" }, reasonCategory: "other" });
  await waitFor(() => expect(server.to("GET", "/api/admin/operators")).toHaveLength(2));
});

it.each([
  [1, "停用", "operator.disable"],
  [1, "重置", "operator.reset"],
  [2, "重新发送设置邮件", "operator.reset"],
  [2, "停用", "operator.disable"],
  [3, "恢复", "operator.restore"],
])("row %i opens %s for the right operator", async (i, label, command) => {
  const server = openPage(command);
  const row = within((await screen.findByText(operators[i].email)).closest("tr"));
  fireEvent.click(row.getByRole("button", { name: label }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByText(operators[i].email)).toBeTruthy();
  expect(dialog.queryByText("原因")).toBeNull();
  fireEvent.click(dialog.getByRole("button", { name: label }));
  await screen.findByRole("button", { name: "完成" });
  const sent = server.to("POST", "/api/admin/commands/" + command)[0].body;
  expect(sent).toMatchObject({ input: { operatorId: operators[i].id }, reasonCategory: "other" });
  // Only 重新发送设置邮件 says the page saw an unfinished invitation: the service then refuses to reset a finished one.
  expect(sent.input.pending).toBe(label === "重新发送设置邮件" ? true : undefined);
});

it("hides the menu and never reads operators on direct navigation without permission", async () => {
  const server = fakeServer(signedInRoutes(["invites.manage"]));
  renderApp(server, "/operators");
  await screen.findByRole("button", { name: "生成邀请码" });
  expect(screen.queryByRole("menuitem", { name: "管理员" })).toBeNull();
  expect(server.to("GET", "/api/admin/operators")).toHaveLength(0);
});

it("retries a failed sign-out without submitting the setup link again", async () => {
  let failed = false;
  const server = fakeServer({
    ...signedInRoutes(),
    "POST /api/admin/auth/reset-password": () => ({ json: { status: true, email: operators[1].email } }),
    "POST /api/admin/auth/sign-out": () => {
      if (failed) return { json: { success: true } };
      failed = true;
      return { status: 503, json: { error: "unavailable" } };
    },
  });
  renderApp(server, "/setup-password?token=synthetic");
  type("新密码", "new-password-01");
  type("再输入一次", "new-password-01");
  click("设置密码");
  fireEvent.click(await screen.findByRole("button", { name: "重试退出登录" }));
  await screen.findByText("密码已设置");
  expect(server.to("POST", "/api/admin/auth/reset-password")).toHaveLength(1);
  expect(server.to("POST", "/api/admin/auth/sign-out")).toHaveLength(2);
});

it("signs the existing browser session out after setup and shows sign-in for the new operator", async () => {
  const server = fakeServer({
    ...signedInRoutes(),
    "POST /api/admin/auth/reset-password": () => ({ json: { status: true, email: operators[1].email } }),
    "POST /api/admin/auth/sign-out": () => ({ json: { success: true } }),
  });
  renderApp(server, "/setup-password?token=synthetic");
  type("新密码", "new-password-01");
  type("再输入一次", "new-password-01");
  click("设置密码");
  await screen.findByText("密码已设置");
  expect(server.calls.filter(c => c.method === "POST").map(c => c.path)).toEqual(["/api/admin/auth/reset-password", "/api/admin/auth/sign-out"]);
  click("去登录");
  await screen.findByText("Haiyo 运营后台 · 登录");
  expect(screen.getByLabelText("邮箱").value).toBe(operators[1].email);
});
