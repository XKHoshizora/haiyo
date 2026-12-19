import { describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { ALL_PERMISSIONS, OWNER, fakeServer, signedInRoutes } from "./fake-server.js";
import { click, renderApp, type } from "./render.jsx";

/** The operator's session states (§2d): signed out → password → code → signed in; enrolment-only → bind an authenticator; a setup link. */

const SETUP_EMAIL_HINT = "登录邮箱是收到这封设置邮件的那个地址。";

const URI = "otpauth://totp/Haiyo%20%E8%BF%90%E8%90%A5%E5%90%8E%E5%8F%B0:owner%40example.test?secret=JBSWY3DPEHPK3PXP&issuer=Haiyo";
const BACKUP = Array.from({ length: 10 }, (_, i) => `bk${i}-AAAA${i}`);

/** A server whose session state moves as the steps succeed. */
function authServer(overrides = {}) {
  let state = "signedOut";
  const server = fakeServer({
    "GET /api/admin/session": () =>
      state === "signedOut" ? { status: 401, json: { error: "unauthenticated" } } : { json: { ...OWNER, enrolmentOnly: state === "enrolment", loginEndsAt: "x", idleEndsAt: "y" } },
    "GET /api/admin/me": () => (state === "signedIn" ? signedInRoutes()["GET /api/admin/me"]() : { status: 403, json: { error: "enrolment_required" } }),
    "POST /api/admin/auth/sign-in/email": ({ body }) => (body.password === "owner-password-0001" ? { json: { twoFactorRedirect: true } } : { status: 401, json: { error: "invalid_email_or_password" } }),
    "POST /api/admin/auth/two-factor/verify-totp": ({ body }) => {
      if (body.code !== "123456") return { status: 401, json: { error: "invalid_code" } };
      state = "signedIn";
      return { json: { user: {} } };
    },
    "POST /api/admin/auth/two-factor/verify-backup-code": () => {
      state = "enrolment";
      return { json: { user: {} } };
    },
    "POST /api/admin/auth/two-factor/enable": ({ body }) => (body.password === "owner-password-0001" ? { json: { totpURI: URI, backupCodes: BACKUP } } : { status: 400, json: { error: "invalid_password" } }),
    "POST /api/admin/auth/sign-out": () => {
      state = "signedOut";
      return { json: { success: true } };
    },
    ...overrides,
  });
  return { server, set: (s) => (state = s) };
}

describe("sign-in", () => {
  it("signed out → e-mail and password → the authenticator code → signed in, with the menu the role allows", async () => {
    const { server } = authServer();
    renderApp(server);
    expect(await screen.findByText("Haiyo 运营后台 · 登录")).toBeTruthy();
    type("邮箱", "owner@example.test");
    type("密码", "owner-password-0001");
    click("下一步");
    expect(await screen.findByLabelText("验证码")).toBeTruthy();
    // Nothing is shown above it: the code is the one the authenticator app shows.
    expect(screen.getByText("输入验证器 App 里显示的 6 位数字。")).toBeTruthy();
    type("验证码", "123456");
    click("登录");
    expect(await screen.findByRole("menuitem", { name: "邀请码" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "找人" })).toBeTruthy();
    expect(server.to("POST", "/api/admin/auth/two-factor/verify-totp")[0].body).toEqual({ code: "123456" });
    // The first screen the role allows.
    await waitFor(() => expect(window.location.pathname).toBe("/invites"));
  });

  it("a wrong password is refused with a plain line, and no code is asked", async () => {
    const { server } = authServer();
    renderApp(server);
    await screen.findByText("Haiyo 运营后台 · 登录");
    type("邮箱", "owner@example.test");
    type("密码", "wrong-password-0000");
    click("下一步");
    expect(await screen.findByText("邮箱或密码不对")).toBeTruthy();
    expect(screen.queryByLabelText("验证码")).toBeNull();
  });

  it("signing out leaves nothing of what was seen and returns to the sign-in screen", async () => {
    const { server, set } = authServer();
    set("signedIn");
    renderApp(server, "/invites");
    fireEvent.click(await screen.findByRole("button", { name: "退出登录" }));
    expect(await screen.findByText("Haiyo 运营后台 · 登录")).toBeTruthy();
    expect(server.to("POST", "/api/admin/auth/sign-out")).toHaveLength(1);
  });

  it("a role with no screen yet sees that plainly", async () => {
    const server = fakeServer(signedInRoutes([]));
    renderApp(server);
    expect(await screen.findByText("你的角色暂时没有可以使用的功能")).toBeTruthy();
    expect(ALL_PERMISSIONS.length).toBeGreaterThan(0);
  });
});

describe("the address remembered on this device", () => {
  const REMEMBERED = "haiyo-admin.email";

  /** Signs in with the password and the code, on the screen as it is. */
  async function signIn() {
    type("密码", "owner-password-0001");
    click("下一步");
    expect(await screen.findByLabelText("验证码")).toBeTruthy();
    type("验证码", "123456");
    click("登录");
    expect(await screen.findByRole("button", { name: "退出登录" })).toBeTruthy();
  }

  it("is the address alone: written once the password is accepted, kept at sign-out, filled in next time with the focus on the password; no password or code is written to any storage", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    try {
      const { server } = authServer();
      renderApp(server);
      await screen.findByText("Haiyo 运营后台 · 登录");
      expect(screen.queryByRole("button", { name: "换一个邮箱" })).toBeNull();
      type("邮箱", " owner@example.test ");
      await signIn();
      expect(window.localStorage.getItem(REMEMBERED)).toBe("owner@example.test");

      // Signing out keeps it; the sign-in screen starts with it.
      fireEvent.click(screen.getByRole("button", { name: "退出登录" }));
      expect(await screen.findByText("Haiyo 运营后台 · 登录")).toBeTruthy();
      expect(window.localStorage.getItem(REMEMBERED)).toBe("owner@example.test");
      expect(screen.getByLabelText("邮箱").value).toBe("owner@example.test");
      expect(document.activeElement).toBe(screen.getByLabelText("密码"));
      await signIn();

      // Nothing but the address was ever written, to either storage.
      const written = setItem.mock.calls.map(([key, value]) => `${key}=${value}`);
      expect(written.every((w) => w === `${REMEMBERED}=owner@example.test`)).toBe(true);
      expect(written.length).toBeGreaterThan(0);
      const everything = [window.sessionStorage, window.localStorage].flatMap((s) => Array.from({ length: s.length }, (_, i) => `${s.key(i)}=${s.getItem(s.key(i))}`)).join("\n");
      for (const secret of ["owner-password-0001", "123456"]) {
        expect(written.join("\n")).not.toContain(secret);
        expect(everything).not.toContain(secret);
      }
    } finally {
      setItem.mockRestore();
    }
  });

  it("the same tab can prefill the accepted address after sign-out when storage is unavailable", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage unavailable");
    });
    try {
      const { server } = authServer();
      renderApp(server);
      await screen.findByLabelText("邮箱");
      type("邮箱", "owner@example.test");
      await signIn();
      click("退出登录");
      expect(await screen.findByLabelText("邮箱")).toHaveProperty("value", "owner@example.test");
      expect(window.localStorage.getItem(REMEMBERED)).toBeNull();
    } finally {
      setItem.mockRestore();
    }
  });

  it("a fresh page starts with it; 「换一个邮箱」 empties the field and forgets it", async () => {
    window.localStorage.setItem(REMEMBERED, "owner@example.test");
    const { server } = authServer();
    renderApp(server);
    await screen.findByText("Haiyo 运营后台 · 登录");
    expect(screen.getByLabelText("邮箱").value).toBe("owner@example.test");
    expect(document.activeElement).toBe(screen.getByLabelText("密码"));
    click("换一个邮箱");
    expect(screen.getByLabelText("邮箱").value).toBe("");
    expect(document.activeElement).toBe(screen.getByLabelText("邮箱"));
    expect(window.localStorage.getItem(REMEMBERED)).toBeNull();
    expect(screen.queryByRole("button", { name: "换一个邮箱" })).toBeNull();
  });

  it("a refused password remembers nothing", async () => {
    const { server } = authServer();
    renderApp(server);
    await screen.findByText("Haiyo 运营后台 · 登录");
    type("邮箱", "someone@example.test");
    type("密码", "wrong-password-0000");
    click("下一步");
    expect(await screen.findByText("邮箱或密码不对")).toBeTruthy();
    expect(window.localStorage.getItem(REMEMBERED)).toBeNull();
  });
});

describe("the shell", () => {
  // These commands have a whole page to themselves (or share it with commands requiring the very same permission). Go in by the
  // address, as someone returning to a bookmark after a change of role might. Wait for the page the operator CAN still open, so
  // that the empty shell while the session is being read could never count as keeping the command out of sight.
  for (const [command, permission, path, item, label] of [
    ["invite.create", "invites.manage", "/invites", "邀请码", "生成邀请码"],
    ["invite.revoke", "invites.manage", "/invites", "邀请码", "按编号作废"],
    ["secret.set", "site.secrets", "/services", "外部服务", /填写|更换/],
    ["secret.clear", "site.secrets", "/services", "外部服务", "清除"],
    ["secret.test", "site.secrets", "/services", "外部服务", "测试"],
    ["site.publish", "site.models", "/models", "模型与功能", "设置"],
    ["connection.moveIn", "site.models", "/vendors", "供应商", "搬进后台"],
    ["siteNumber.set", "site.numbers", "/site-numbers", "每日额度", "修改"],
    ["siteNumber.clear", "site.numbers", "/site-numbers", "每日额度", /撤回|恢复/],
  ]) {
    it(`an operator without ${permission} cannot reach ${command} even by the page's address`, async () => {
      const permissions = ALL_PERMISSIONS.filter((p) => p !== permission);
      const server = fakeServer(signedInRoutes(permissions));
      renderApp(server, path);
      if (permission === "invites.manage") await screen.findByPlaceholderText("完整的邮箱、用户名或 ID");
      else await screen.findByRole("button", { name: "生成邀请码" });
      expect(screen.queryByRole("menuitem", { name: item })).toBeNull();
      expect(screen.queryAllByRole("button", { name: label })).toHaveLength(0);
      expect(server.to("POST", `/api/admin/commands/${command}`)).toHaveLength(0);
    });
  }

  // The offer on the person's page and both commands require points.grant: a role without it is offered no confirmation.
  it("an operator without points.grant sees no control for operator.confirmLink in the email's link", async () => {
    {
      const server = fakeServer({
        "GET /api/admin/session": () => ({ json: { ...signedInRoutes([])["GET /api/admin/session"]().json, role: "readonly" } }),
        "GET /api/admin/me": () => ({ json: { ...OWNER, role: "readonly", permissions: [] } }),
      });
      renderApp(server, `/link-account?token=${"x".repeat(43)}`);
      await screen.findByTestId("shell");
    }
    expect(await screen.findByText("这个运营账号的角色不能操作点数")).toBeTruthy();
    expect(screen.queryAllByRole("button", { name: "确认关联" }).length).toBe(0);
  });

  it("fills the window and does not scroll itself: the side menu and the top bar stay, only the page's area scrolls; another screen starts at its top", async () => {
    const { server, set } = authServer();
    set("signedIn");
    renderApp(server, "/invites");
    expect(await screen.findByRole("heading", { name: "邀请码" })).toBeTruthy();
    const shell = screen.getByTestId("shell");
    const page = screen.getByTestId("page");
    expect(shell.style.height).toBe("100dvh");
    expect(shell.style.overflow).toBe("hidden");
    expect(page.style.overflow).toBe("auto");
    // The menu and the top bar are outside the scrolling area; the screen is inside it.
    const sider = document.querySelector(".ant-layout-sider");
    expect(sider).toBeTruthy();
    expect(page.contains(sider)).toBe(false);
    expect(page.contains(screen.getByRole("button", { name: "退出登录" }))).toBe(false);
    expect(page.contains(screen.getByRole("heading", { name: "邀请码" }))).toBe(true);

    Object.defineProperty(page, "scrollTop", { value: 480, writable: true, configurable: true });
    fireEvent.click(screen.getByRole("menuitem", { name: "找人" }));
    expect(await screen.findByPlaceholderText("完整的邮箱、用户名或 ID")).toBeTruthy();
    expect(page.scrollTop).toBe(0);
  });
});

describe("on a phone's width", () => {
  it("the menu is behind a 「菜单」 button (a drawer), not a side column beside the page; choosing a screen closes it", async () => {
    window.innerWidth = 390;
    const { server, set } = authServer();
    set("signedIn");
    renderApp(server, "/invites");
    expect(await screen.findByRole("heading", { name: "邀请码" })).toBeTruthy();
    expect(document.querySelector(".ant-layout-sider")).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "找人" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "菜单" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "找人" }));
    expect(await screen.findByPlaceholderText("完整的邮箱、用户名或 ID")).toBeTruthy();
    expect(window.location.pathname).toBe("/people");
    expect(document.querySelector(".ant-drawer-open")).toBeNull();
  });
});

describe("first enrolment", () => {
  it("password → the authenticator's QR code and ten backup codes shown once → the first code → signed in", async () => {
    const { server, set } = authServer();
    set("enrolment");
    renderApp(server);
    expect(await screen.findByText("绑定验证器")).toBeTruthy();
    type("密码", "owner-password-0001");
    click("下一步");
    expect(await screen.findByText("备用码只显示这一次")).toBeTruthy();
    // The QR code is drawn in the page (SVG), from the address alone; the secret is offered for typing by hand.
    expect(document.querySelector(".ant-qrcode svg")).toBeTruthy();
    expect(screen.getByText("JBSWY3DPEHPK3PXP")).toBeTruthy();
    const codes = screen.getByTestId("backup-codes");
    expect([...codes.querySelectorAll("li")].map((li) => li.textContent)).toEqual(BACKUP);
    // The code can be entered only once the backup codes are said to be kept.
    expect(screen.getByLabelText("验证器上的 6 位验证码").disabled).toBe(true);
    fireEvent.click(screen.getByLabelText("我已经离线保存好备用码"));
    type("验证器上的 6 位验证码", "123456");
    click("完成绑定");
    expect(await screen.findByRole("menuitem", { name: "邀请码" })).toBeTruthy();
    expect(screen.queryByTestId("backup-codes")).toBeNull();
    expect(server.to("POST", "/api/admin/auth/two-factor/enable")[0].body).toEqual({ password: "owner-password-0001" });
  });

  it("a wrong password at enrolment is refused plainly and nothing is shown", async () => {
    const { server, set } = authServer();
    set("enrolment");
    renderApp(server);
    await screen.findByText("绑定验证器");
    type("密码", "nope-nope-nope");
    click("下一步");
    expect(await screen.findByText("密码不对")).toBeTruthy();
    expect(screen.queryByTestId("backup-codes")).toBeNull();
  });

  it("a lost phone: password + a backup code give an enrolment-only session, which binds a new authenticator", async () => {
    const { server } = authServer();
    renderApp(server);
    await screen.findByText("Haiyo 运营后台 · 登录");
    type("邮箱", "owner@example.test");
    type("密码", "owner-password-0001");
    click("下一步");
    fireEvent.click(await screen.findByRole("button", { name: "手机丢了？用备用码登录" }));
    type("备用码", "bk0-AAAA0");
    click("用备用码登录");
    expect(await screen.findByText("绑定验证器")).toBeTruthy();
    expect(server.to("POST", "/api/admin/auth/two-factor/verify-backup-code")[0].body).toEqual({ code: "bk0-AAAA0" });
  });
});

describe("a setup link", () => {
  it("takes the token out of the address bar at once, sets the password with it, and sends the operator to sign in", async () => {
    const server = fakeServer({
      "GET /api/admin/session": () => ({ status: 401, json: { error: "unauthenticated" } }),
      "POST /api/admin/auth/reset-password": () => ({ json: { status: true } }),
    });
    renderApp(server, "/setup-password?token=synthetic-token-123");
    expect(window.location.search).toBe("");
    type("新密码", "a-new-password-01");
    type("再输入一次", "a-new-password-01");
    click("设置密码");
    expect(await screen.findByText("密码已设置")).toBeTruthy();
    expect(server.to("POST", "/api/admin/auth/reset-password")[0].body).toEqual({ token: "synthetic-token-123", newPassword: "a-new-password-01" });
  });

  it("the service names the account's address: the sign-in screen that follows has it filled in, says 「用这个邮箱登录：…」, and the password field has the focus", async () => {
    const server = fakeServer({
      "GET /api/admin/session": () => ({ status: 401, json: { error: "unauthenticated" } }),
      "POST /api/admin/auth/reset-password": () => ({ json: { status: true, email: "owner@example.test" } }),
    });
    renderApp(server, "/setup-password?token=synthetic-token-123");
    type("新密码", "a-new-password-01");
    type("再输入一次", "a-new-password-01");
    click("设置密码");
    expect(await screen.findByText("密码已设置")).toBeTruthy();
    expect(screen.getByText("用这个邮箱登录：owner@example.test")).toBeTruthy();
    click("去登录");
    expect(await screen.findByText("Haiyo 运营后台 · 登录")).toBeTruthy();
    expect(window.location.pathname).toBe("/");
    expect(server.to("POST", "/api/admin/auth/sign-out")).toHaveLength(0);
    expect(screen.getByText("用这个邮箱登录：owner@example.test")).toBeTruthy();
    expect(screen.getByLabelText("邮箱").value).toBe("owner@example.test");
    expect(document.activeElement).toBe(screen.getByLabelText("密码"));
    expect(screen.queryByText(SETUP_EMAIL_HINT)).toBeNull();
  });

  it("from a service that does not name it yet: the line that it is the address that received the mail, there and on the sign-in screen", async () => {
    const server = fakeServer({
      "GET /api/admin/session": () => ({ status: 401, json: { error: "unauthenticated" } }),
      "POST /api/admin/auth/reset-password": () => ({ json: { status: true } }),
    });
    renderApp(server, "/setup-password?token=synthetic-token-123");
    type("新密码", "a-new-password-01");
    type("再输入一次", "a-new-password-01");
    click("设置密码");
    expect(await screen.findByText("密码已设置")).toBeTruthy();
    expect(screen.getByText(SETUP_EMAIL_HINT)).toBeTruthy();
    click("去登录");
    expect(await screen.findByText("Haiyo 运营后台 · 登录")).toBeTruthy();
    expect(window.location.pathname).toBe("/");
    expect(screen.getByText(SETUP_EMAIL_HINT)).toBeTruthy();
    expect(screen.getByLabelText("邮箱").value).toBe("");
  });

  it("an ordinary sign-in screen says neither", async () => {
    const { server } = authServer();
    renderApp(server);
    expect(await screen.findByText("Haiyo 运营后台 · 登录")).toBeTruthy();
    expect(screen.queryByText(SETUP_EMAIL_HINT)).toBeNull();
    expect(screen.queryByText(/^用这个邮箱登录/)).toBeNull();
  });

  it("an expired link is refused with what to do next", async () => {
    const server = fakeServer({ "POST /api/admin/auth/reset-password": () => ({ status: 400, json: { error: "invalid_token" } }) });
    renderApp(server, "/setup-password?token=old");
    type("新密码", "a-new-password-01");
    type("再输入一次", "a-new-password-01");
    click("设置密码");
    expect(await screen.findByText("这个链接无效或已过期，请联系站点所有者重新发送")).toBeTruthy();
  });
});
